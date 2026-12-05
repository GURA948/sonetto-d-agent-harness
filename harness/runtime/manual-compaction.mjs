import { ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HarnessClient } from '@deepseek-ai/dsh-sdk-client';
import { waitForCompactionFile } from './plugins/manual-compaction.mjs';
import { sdkPackage } from './sdk-packages.mjs';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const version = /^[0-9a-f]{64}$/;
const isId = value => typeof value === 'string' && uuid.test(value);
const alternateContexts = [
  'MUSE_HARNESS_APPROVED_PLAN', 'MUSE_HARNESS_ASSISTANT_NOTE', 'MUSE_HARNESS_ASSISTANT_WORKER',
  'MUSE_HARNESS_DELIVERY_FOLLOWUP', 'MUSE_HARNESS_GUIDE_BINDING', 'MUSE_HARNESS_HANDOFF',
  'MUSE_HARNESS_JOB_IMAGES', 'MUSE_HARNESS_MAINTENANCE_JOB', 'MUSE_HARNESS_MANAGED_PEER',
  'MUSE_HARNESS_PAUSE_REQUEST', 'MUSE_HARNESS_PLAN', 'MUSE_HARNESS_PROJECT_MANAGER',
  'MUSE_HARNESS_QUEUE_STOP_NONCE', 'MUSE_HARNESS_SECRETARY', 'MUSE_HARNESS_WINDOWS_DESKTOP',
];
const readJson = async path => JSON.parse(await readFile(path, 'utf8').catch(error => {
  if (error.code === 'ENOENT') return 'null';
  throw error;
}));
const writeOnce = (path, record) => writeFile(path, JSON.stringify(record), { mode: 0o600, flag: 'wx', flush: true });

export function manualCompactionClaim(assistant, source, extra) {
  const claim = JSON.parse(process.env.MUSE_HARNESS_SESSION_CLAIM ?? 'null');
  if (assistant !== 'Vertin' || !source || extra.length || !process.connected ||
      alternateContexts.some(key => process.env[key]) || !claim ||
      !isId(claim.session) || !isId(claim.job) || !isId(claim.previousJob) ||
      claim.job === claim.previousJob || typeof claim.version !== 'string' ||
      !version.test(claim.version) || claim.requirePrevious !== true ||
      claim.checkpoint != null || !Array.isArray(claim.peerHistory) || claim.peerHistory.length)
    throw Error('Manual compaction requires an original Vertin session claim.');
  return claim;
}

function confirmed(result, commandId, sessionId) {
  if (!result || result.commandId !== commandId || result.sessionId !== sessionId ||
      typeof result.sdkCommandId !== 'string' || !result.sdkCommandId ||
      ![result.commandSeq, result.doneSeq].every(value => Number.isSafeInteger(value) && value >= 0) ||
      result.commandSeq >= result.doneSeq) return false;
  if (result.outcome === 'noop') return true;
  return result.outcome === 'applied' && isId(result.compactionId) &&
    [result.summarySeq, result.replacementSeq, result.endSeq].every(Number.isSafeInteger) &&
    result.commandSeq < result.summarySeq && result.summarySeq < result.replacementSeq &&
    result.replacementSeq < result.endSeq && result.endSeq < result.doneSeq;
}

export async function runManualCompaction({ claim, native, launch, patch, directory, layers, route, profile, isolation }) {
  if (!native?.resume || native.continuing) throw Error('The original Vertin SDK session is unavailable.');
  const commandId = claim.job, sessionId = native.sessionId;
  const actionDirectory = join(dirname(native.dshHome), 'compact-' + commandId);
  const intentPath = join(actionDirectory, 'intent.json');
  const receiptPath = join(actionDirectory, 'receipt.json');
  const intent = createHash('sha256').update(JSON.stringify(
    [claim.session, claim.previousJob, claim.version, sessionId, route, profile],
  )).digest('hex');
  try {
    await mkdir(actionDirectory, { mode: 0o700 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const previous = await readJson(intentPath);
    if (previous && previous.intent !== intent) throw Error('Manual compaction claim does not match the original action.');
    const existing = previous && await readJson(receiptPath);
    if (existing?.version === 1 && confirmed(existing, commandId, sessionId)) return existing;
    throw Error('The original manual compaction outcome is unknown.');
  }
  await writeOnce(intentPath + '.tmp', { intent });
  await rename(intentPath + '.tmp', intentPath);
  const launchNonce = randomUUID();
  await writeOnce(patch, [...layers, { insert: [
    { id: 'commands', name: sdkPackage('dsh-commands') },
    { id: 'command-compact', name: sdkPackage('dsh-command-compact') },
    { id: 'project-manual-compaction', name: fileURLToPath(new URL('./plugins/manual-compaction.mjs', import.meta.url)),
      config: { directory, commandId, sessionId, launchNonce } },
  ] }]);

  const client = new HarnessClient(launch);
  const controller = new AbortController();
  const stop = () => {
    if (controller.signal.aborted) return;
    controller.abort();
    void client.close().catch(() => {});
  };
  const receiveStop=message=>{
    if (message?.manualCompactionStop===process.env.MUSE_HARNESS_COMPACTION_NONCE) stop();
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  process.once('disconnect', stop);
  process.on('message',receiveStop);
  let exit;
  try {
    if (isolation) isolation.proven=false;
    client.start();
    const sdk = client.child;
    if (!(sdk instanceof ChildProcess)) throw Error('The original manual compaction SDK process is unavailable.');
    exit = once(sdk, 'close').catch(() => [null, 'error']);
    const gone = new AbortController();
    void exit.then(() => gone.abort());
    const signal = AbortSignal.any([controller.signal, gone.signal, AbortSignal.timeout(launch.requestTimeoutMs)]);
    await client.initialize(route);
    await client.request('session/resume', { sessionId });
    const dispatchPath = join(directory, 'dispatch.json');
    await writeOnce(dispatchPath + '.tmp', { launchNonce });
    signal.throwIfAborted();
    await rename(dispatchPath + '.tmp', dispatchPath);
    const result = await waitForCompactionFile(join(directory, 'result.json'), signal);
    if (result.launchNonce !== launchNonce || !confirmed(result, commandId, sessionId))
      throw Error('The original manual compaction outcome is unknown.');
    await client.request('shutdown', undefined, 5000);
    await client.close();
    const [code, killedBy] = await exit;
    if (code !== 0 || killedBy !== null || sdk.killed || controller.signal.aborted)
      throw Error('The original manual compaction outcome is unknown.');
    const { launchNonce: _, ...proof } = result;
    const receipt = { version: 1, ...proof };
    await writeOnce(receiptPath + '.tmp', receipt);
    controller.signal.throwIfAborted();
    await rename(receiptPath + '.tmp', receiptPath);
    return receipt;
  } finally {
    try {
      await client.close();
      if (isolation && exit) {
        const [code, signal]=await exit;
        isolation.proven=code!==null || (signal!==null && signal!=='error');
      }
    } finally {
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
      process.off('disconnect', stop);
      process.off('message',receiveStop);
    }
  }
}

export async function sendManualCompactionIsolation() {
  const nonce=process.env.MUSE_HARNESS_COMPACTION_NONCE;
  if (process.connected && isId(nonce)) {
    await new Promise(resolve=>process.send({manualCompactionIsolated:nonce},resolve));
  }
}
