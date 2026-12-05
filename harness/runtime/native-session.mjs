import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

export async function openProjectSession(assistant, workspace) {
  const root = process.env.MUSE_HARNESS_SESSION_ROOT;
  const claim = process.env.MUSE_HARNESS_SESSION_CLAIM;
  if (!root || !claim) return;
  const context = JSON.parse(claim);
  if (!isAbsolute(root) || !uuid.test(context.session) || !uuid.test(context.job) ||
      !/^[0-9a-f]{64}$/.test(context.version) || (context.previousJob !== null && !uuid.test(context.previousJob)) ||
      (context.checkpoint != null && !uuid.test(context.checkpoint)) ||
      (context.expectedNativeSessionId!==undefined && (!uuid.test(context.expectedNativeSessionId) || !context.requirePrevious)) ||
      !Array.isArray(context.peerHistory)) throw Error('Invalid settings for project session recovery.');
  const key = createHash('sha256').update(JSON.stringify([assistant,workspace,context.session])).digest('hex');
  await mkdir(root, { recursive:true,mode:0o700 });
  const scope = join(root,key);
  await mkdir(scope, { recursive:true,mode:0o700 });
  const receiptPath = job => join(scope,job+'.json');
  const checkpointPath = id => join(scope,context.job+'-'+id+'.json');
  let prior;
  if (context.checkpoint) {
    prior = JSON.parse(await readFile(checkpointPath(context.checkpoint),'utf8'));
    if (prior?.version !== context.version) throw Error('The paused task context changed since the checkpoint.');
  } else if (context.previousJob) {
    try { prior = JSON.parse(await readFile(receiptPath(context.previousJob),'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  const resume = prior?.version === context.version;
  if (context.requirePrevious && !resume) throw Error('The original project session is no longer available for automatic continuation.');
  if (resume && !uuid.test(prior.sessionId)) throw Error('Invalid saved DSH session receipt.');
  if (context.expectedNativeSessionId && prior?.sessionId!==context.expectedNativeSessionId)
    throw Error('The saved SDK session differs from the original maintenance lineage.');
  const sessionId = resume ? prior.sessionId : randomUUID();
  const save = target => writeFile(target,JSON.stringify({sessionId,version:context.version}),{flag:'wx',mode:0o600});
  return { sessionId, resume, continuing:!!context.checkpoint, dshHome:join(scope,'dsh'),
    lineage:{sessionId,version:context.version,previousJob:context.previousJob},
    peerHistory:JSON.stringify(context.peerHistory), save:() => save(receiptPath(context.job)),
    saveCheckpoint:id => save(checkpointPath(id)) };
}
