import assert from 'node:assert/strict';
import test from 'node:test';
import { ConversationService } from '../dist/conversation.js';
import { dshChatOutcome } from '../dist/dsh-chat-events.js';
import { callKey } from '../dist/command-service.js';
import { createLogger } from '../dist/logger.js';
import { apiHandler } from '../dist/server.js';
import { runBackgroundTurn } from '../harness/runtime/background-turn.mjs';
import { fixture, request, syntheticDshRun } from './helpers.mjs';

const event = (type, seq, data, rest) => ({ type, seq, data, ...rest });
const start = (seq, turn) => event('turn/start', seq, { turn });
const end = (seq, turn, kind) => event('turn/end', seq, { turn, reason: { kind } });
const text = (part) => ({ type: 'text', text: part });
function assistant(seq, turn, content, options = {}) {
  return event('assistant/message', seq, { turn, step: 1, message: { role: 'assistant', content },
    ...(options.interrupted ? { interrupted: true } : {}) }, { surfaceOp: options.surfaceOp ?? 'append' });
}

test('final text uses the owned turn append and ignores shadow, duplicates and late events', () => {
  const result = syntheticDshRun('fixture', 'untrusted SDK extracted summary');
  result.events = [
    null, [], end(0, 99, 'completed'), start(1, 2),
    assistant(2, 8, [text('Other turn')]),
    assistant(2, 2, [{ type: 'reasoning', text: 'hidden' }, text('A'), text(''), text(42), text('B')]),
    assistant(2, 2, [text('duplicate')]),
    assistant(3, 2, [text('rewritten history')], { surfaceOp: { op: 'replace' } }),
    end(4, 8, 'error'), end(5, 2, 'completed'), assistant(6, 2, [text('too late')]),
    start(7, 8), end(8, 8, 'error'),
  ];
  assert.deepEqual(dshChatOutcome(result), { status: 'completed', reason: 'completed', text: 'A\n\nB' });
  result.events.splice(8, 0, assistant(4, 2, [{ type: 'tool-call', id: 'call' }]));
  assert.equal(dshChatOutcome(result).status, 'failed', 'an untextual final assistant step cannot become an earlier planning answer');
});

test('terminal reasons distinguish cancellation, interruption, truncation and failure', () => {
  for (const [reason, status, interrupted, expected] of [
    ['completed', 'completed', false, 'A'], ['error', 'failed', false, ''], ['blocked', 'failed', false, ''],
    ['unknown', 'failed', false, ''], ['max-tokens', 'failed', false, 'A'],
    ['aborted', 'cancelled', true, 'A'], ['aborted', 'cancelled', false, ''],
    ['interrupted', 'interrupted', true, 'A'], ['completed', 'interrupted', true, 'A'],
  ]) {
    const result = syntheticDshRun('fixture', 'never source of truth');
    result.events = [start(0, 1), assistant(1, 1, [text('A')], { interrupted }), end(2, 1, reason)];
    assert.deepEqual(dshChatOutcome(result), { status, reason, text: expected });
  }
  const noEnd = syntheticDshRun('fixture', 'A');
  noEnd.events.pop();
  assert.deepEqual(dshChatOutcome(noEnd), { status: 'failed', text: '' });
  assert.equal(dshChatOutcome(syntheticDshRun('fixture', ' \n')).status, 'failed');
});

test('a native child report wakes the same project while settlement still owns final completion',async()=>{
  const root='root',child='child';
  const rootEvent=value=>({method:'session.event',params:{sessionId:root,event:value}});
  const idle={method:'session.status',params:{sessionId:root,status:'idle'}};
  const childEvent=method=>({method,params:{parentSessionId:root,childSessionId:child}});
  const notice=(seq,kind)=>rootEvent(event('user/message',seq,{source:{kind,senderSessionId:child}}));
  const round=(seq,turn,reply)=>[rootEvent(start(seq,turn)),rootEvent(assistant(seq+1,turn,[text(reply)])),rootEvent(end(seq+2,turn,'completed')),idle];
  const notifications=[rootEvent(event('agent/inbox/spliced',1,{inserted:[{id:'accepted'}]})),childEvent('subagent.started'),
    ...round(2,1,'Dispatched'),notice(5,'agent-message'),...round(6,2,'Intermediate result'),
    childEvent('subagent.finished'),notice(9,'subagent-settled'),...round(10,3,'Final result')];
  const seen=[];
  let closed=false;
  const client={async prompt(){return 'accepted';},subscribeSessionTree(){return {
    async next(){assert.ok(notifications.length);return notifications.shift();},close(){closed=true;},
  };}};
  const result=await runBackgroundTurn(client,root,'Test the worker',note=>seen.push(note));
  assert.equal(result.text,'Final result');
  assert.equal(seen.filter(note=>note.method==='project.backgroundIdle').length,2);
  assert.deepEqual(seen.filter(note=>note.method==='project.backgroundMessage').map(note=>note.params.childId),[child]);
  assert.ok(closed);
});

test('HTTP projects only owned notifications and preserves a checked aborted prefix without late overwrite', async (t) => {
  const { config, store, cleanup } = await fixture(t);
  const entered = Promise.withResolvers(), done = Promise.withResolvers();
  const host = { async run(_sessionId, _message, _resume, notify) { entered.resolve(notify); return done.promise; },
    async close() { done.resolve(syntheticDshRun('never', '')); } };
  const chat = new ConversationService(store, host, createLogger([], () => {}), ['synthetic-private-token']);
  cleanup(() => chat.close());
  const session = store.createSession(), other = store.createSession({ kind: 'side' });
  const api = apiHandler(config, chat);
  const turn = chat.send(session.id, 'Synthetic stream');
  const notify = await entered.promise;
  const tell = (payload, id = session.id) => notify({ method: 'session.event', params: { sessionId: id, event: payload } });
  const read = () => request(api, 'GET', `/v1/turns/${turn.id}`).then(({ body }) => body);
  tell(start(0, 1), other.id);
  tell({ type: 'turn/start', data: { turn: 1 } });
  tell(assistant(1, 1, [text('before start')]));
  assert.equal(store.session(session.id).hasHistory, 0);
  assert.equal((await read()).streamingReply, undefined);

  tell(start(0, 1));
  const first = assistant(1, 1, [text('One'), { type: 'reasoning', text: 'hidden' }, text('Two')]);
  tell(first);
  tell(assistant(1, 1, [text('duplicate')]));
  tell(assistant(2, 9, [text('wrong turn')]));
  assert.equal((await read()).streamingReply, 'One\n\nTwo');
  assert.equal(store.session(session.id).hasHistory, 1);

  const call = (seq, turnNumber, argumentsValue) => event('tool/call', seq, {
    turn: turnNumber, step: 1, callId: 'synthetic-command', name: 'muse_command', arguments: argumentsValue,
  });
  tell(call(2, 1, 123));
  tell(call(3, 1, JSON.stringify({ command: 'synthetic command' })), other.id);
  const operation = store.createOperation(session.id, callKey('synthetic-command'), 'restricted');
  store.ask(operation.id, 60_000);
  assert.equal((await read()).approvals[0].canApprove, false);
  tell(call(4, 1, JSON.stringify({ command: 'synthetic command' })));
  tell(call(5, 1, JSON.stringify({ command: 'wrong replacement' })));
  assert.equal((await read()).approvals[0].command, 'synthetic command');

  const stopped = assistant(6, 1, [text('Checked prefix synthetic-private-to')], { interrupted: true });
  const closed = end(7, 1, 'aborted');
  tell(stopped);
  tell(closed);
  tell(assistant(8, 1, [text('late preview')]));
  assert.equal((await read()).streamingReply, undefined);
  done.resolve({ ...syntheticDshRun(session.id, ''), events: [start(0, 1), first, stopped, closed] });
  await chat.settled();
  tell(assistant(9, 1, [text('late callback')]));
  const final = await read();
  assert.equal(final.status, 'cancelled');
  assert.match(final.reply, /Checked prefix/);
  assert.doesNotMatch(final.reply, /synthetic-private-to|late|hidden/);
  assert.equal(final.streamingReply, undefined);
  assert.equal(final.approvals.length, 0);
});
