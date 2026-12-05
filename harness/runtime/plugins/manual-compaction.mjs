import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export const name = 'project-manual-compaction';
export const inject = ['agents', 'commands', 'sessions'];

const definition = '@deepseek-ai/dsh-command-compact';

export async function waitForCompactionFile(path, signal) {
  for (;;) {
    signal.throwIfAborted();
    try {
      return JSON.parse(await readFile(path, 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      await delay(30, undefined, { signal });
    }
  }
}

function receipt(events, execution) {
  const { commandId, result } = execution;
  const [run, ...extraRuns] = events.filter(event => event.type === 'command/run');
  const [done, ...extraDone] = events.filter(event => event.type === 'command/done');
  const mutations = events.filter(event => event.type.startsWith('compaction/') || event.type === 'user/message');
  if (extraRuns.length || extraDone.length || run?.data.commandId !== commandId ||
      run.data.name !== 'compact' || done?.data.commandId !== commandId ||
      done.data.kind !== 'success' || result.kind !== 'success' || run.seq >= done.seq ||
      done.data.sourceEventSeq !== result.sourceEventSeq || events.some(event => event.type === 'turn/start'))
    throw Error('Manual SDK command result is unconfirmed.');

  const command = { sdkCommandId: commandId, commandSeq: run.seq, doneSeq: done.seq };
  if (result.sourceEventSeq === undefined && mutations.length === 0) return { ...command, outcome: 'noop' };
  const [start, summary, replacement, end] = mutations;
  const compactionId = start?.data.compactionId;
  if (mutations.length !== 4 || typeof compactionId !== 'string' ||
      start.type !== 'compaction/start' || summary.type !== 'compaction/summary' ||
      replacement.type !== 'user/message' || end.type !== 'compaction/end' ||
      run.seq >= start.seq || end.seq >= done.seq || start.data.turn !== null || end.data.turn !== null ||
      [start, summary, end].some(event => event.data.compactionId !== compactionId ||
        event.data.sourceCommandId !== commandId) ||
      end.data.error !== undefined || result.sourceEventSeq !== summary.seq ||
      replacement.data.source?.kind !== 'compact-checkpoint' ||
      replacement.data.source.compactionId !== compactionId ||
      replacement.data.source.sourceCommandId !== commandId ||
      replacement.surfaceOp?.op !== 'replace' ||
      replacement.surfaceOp.startSeq !== summary.data.shadowedRange?.start ||
      replacement.surfaceOp.endSeq !== summary.data.shadowedRange?.end ||
      !replacement.sourceEventSeqs?.includes(summary.seq))
    throw Error('Manual SDK compaction result is unconfirmed.');
  return { ...command, outcome: 'applied', compactionId, summarySeq: summary.seq, replacementSeq: replacement.seq, endSeq: end.seq };
}

export function apply(ctx, { directory, sessionId, commandId, launchNonce }) {
  let target;
  const events = [];
  ctx.on('session/event', (session, event) => {
    if (session === target && (event.type.startsWith('command/') || event.type.startsWith('compaction/') ||
        event.type === 'user/message' || event.type === 'turn/start')) events.push(event);
  });
  ctx.effect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const work = (async () => {
      const trigger = await waitForCompactionFile(join(directory, 'dispatch.json'), signal);
      if (trigger.launchNonce !== launchNonce) throw Error('Manual SDK launch changed.');
      const agent = ctx.agents.get(sessionId);
      if (!agent || agent.session.id !== sessionId || agent.status !== 'idle' ||
          ctx.commands.find(agent, 'compact')?.definitionId !== definition)
        throw Error('The original idle SDK session and compact command are required.');
      target = agent.session;
      const execution = await ctx.commands.execute(agent, '/compact', [], signal);
      if (!execution || ctx.agents.get(sessionId) !== agent) throw Error('Manual SDK command result is unconfirmed.');
      const result = receipt(events, execution);
      if (!await ctx.sessions.flush(target)) throw Error('Manual SDK compaction was not flushed.');
      return result;
    })().catch(() => ({ outcome: 'unknown' })).then(async result => {
      if (signal.aborted) return;
      const path = join(directory, 'result.json');
      await writeFile(path + '.tmp', JSON.stringify({ ...result, commandId, sessionId, launchNonce }), { mode: 0o600, flag: 'wx' });
      await rename(path + '.tmp', path);
    }).catch(() => {});
    return async () => {
      controller.abort();
      await work;
    };
  }, name);
}
