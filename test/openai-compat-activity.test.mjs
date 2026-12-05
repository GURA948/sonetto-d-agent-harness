import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { ConversationService } from '../dist/conversation.js';
import { createLogger } from '../dist/logger.js';
import { startServer } from '../dist/server.js';
import { fixture, syntheticDshRun, until } from './helpers.mjs';

function event(sessionId, type, seq, data) {
  return { method: 'session.event', params: { sessionId, event: { type, seq, data } } };
}

test('real tool calls and results emit stream activity, a resumed attach does not replay it', { timeout: 20000 }, async (t) => {
  const { config, store, cleanup } = await fixture(t, { MUSE_PORT: '0' });
  const paired = { ...config, pairingToken: 'synthetic-tool-activity-token-for-validation' };
  let observe, preview, finish, streamed = '';
  const host = {
    async run(id, _message, _resume, observer, _runtimeId, livePreview) {
      observe = observer;
      preview = { turnId: livePreview.turnId, update: (text) => { streamed = text; livePreview.update(text); } };
      return new Promise((resolve) => {
        finish = () => resolve(syntheticDshRun(id, `${streamed}工具后的最终回复`));
      });
    },
    async close() { finish?.(); },
  };
  const chat = new ConversationService(store, host, createLogger([], () => {}));
  cleanup(() => chat.close());
  const server = await startServer(paired, chat);
  cleanup(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const auth = { Authorization: `Bearer ${paired.pairingToken}`, 'Content-Type': 'application/json' };
  const session = chat.createSession({ kind: 'side', title: 'tool activity synthetic' });
  const requestId = randomUUID();
  const request = {
    stream: true,
    sonetto_session_id: session.id,
    request_id: requestId,
    messages: [{ role: 'user', content: [{ type: 'text', text: '跑一个合成工具' }] }],
  };
  const post = (body, signal) => fetch(base + '/v1/chat/completions',
    { method: 'POST', headers: auth, body: JSON.stringify(body), signal });
  const read = (response) => {
    let text = '';
    const done = (async () => {
      try {
        for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) text += chunk;
      } catch { /* aborted on purpose */ }
    })();
    return { get text() { return text; }, done };
  };

  const abort = new AbortController();
  const first = await post(request, abort.signal);
  assert.equal(first.status, 200);
  const firstRead = read(first);
  await until(() => observe);
  const turnId = chat.messageReceipt(session.id, requestId).turn.id;
  observe(event(session.id, 'turn/start', 0, { turn: 1 }));
  preview.update('先写一段');
  await until(() => firstRead.text.includes('先写一段'));
  assert.doesNotMatch(firstRead.text, /sonetto_activity/);
  // A tool call and its result are real work, not a heartbeat.
  observe(event(session.id, 'tool/call', 1, { turn: 1, name: 'muse_read', callId: 'call-1', arguments: '{}' }));
  observe(event(session.id, 'tool/result', 2, { turn: 1, callId: 'call-1' }));
  await until(() => firstRead.text.includes('sonetto_activity'));
  assert.equal(chat.toolActivitySeq(turnId), 2);
  observe(event(randomUUID(), 'tool/call', 3, { turn: 1, name: 'muse_read', callId: 'wrong', arguments: '{}' }));
  observe(event(session.id, 'tool/call', 3, { turn: 99, name: 'muse_read', callId: 'wrong-turn', arguments: '{}' }));
  assert.equal(chat.toolActivitySeq(turnId), 2);
  observe(event(session.id, 'tool/call', 4, { turn: 1, name: 'muse_command', callId: 'command', arguments: '{}' }));
  assert.equal(chat.toolActivitySeq(turnId), 3);
  abort.abort();
  await firstRead.done;
  await delay(200);
  assert.equal(store.turn(turnId).status, 'running');

  // Attaching again after the tool work already happened reports no activity:
  // the counter baseline is taken when the stream starts.
  const second = await post(request);
  assert.equal(second.status, 200);
  const secondRead = read(second);
  await until(() => secondRead.text.includes('先写一段'));
  await delay(250);
  assert.doesNotMatch(secondRead.text, /sonetto_activity/);
  finish();
  await secondRead.done;
  assert.match(secondRead.text, /data: \[DONE\]/);
  assert.equal(chat.toolActivitySeq(turnId), 0);
  assert.equal(chat.session(session.id).turns.length, 1);
});

test('two authorized streams can read one accepted turn without disconnecting each other', async t => {
  const {config,store,cleanup}=await fixture(t,{MUSE_PORT:'0'});
  const owner='o'.repeat(43);
  const finish=Promise.withResolvers();
  const host={
    async run(id,_input,_resume,_observe,runtimeId) {
      await finish.promise;
      return syntheticDshRun(runtimeId ?? id,'Aggregate result');
    },
    async close() { finish.resolve(); },
  };
  const chat=new ConversationService(store,host,createLogger([],()=>{}));
  cleanup(()=>chat.close());
  const server=await startServer({...config,pairingToken:owner},chat);
  cleanup(async()=>{
    finish.resolve();
    server.closeAllConnections();
    await new Promise(resolve=>server.close(resolve));
  });
  const session=chat.createSession({kind:'side',title:'Shared stream'});
  const requestId=randomUUID();
  const send=()=>fetch(`http://127.0.0.1:${server.address().port}/v1/chat/completions`,{
    method:'POST',headers:{Authorization:'Bearer '+owner,'Content-Type':'application/json'},
    body:JSON.stringify({stream:true,sonetto_session_id:session.id,request_id:requestId,
      messages:[{role:'user',content:'Read the same turn'}]}),
  });
  const first=await send(), second=await send();
  assert.equal(first.status,200);
  assert.equal(second.status,200);
  finish.resolve();
  for (const result of await Promise.all([first.text(),second.text()])) {
    assert.match(result,/Aggregate result/);
    assert.match(result,/data: \[DONE\]/);
  }
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM turns WHERE sessionId=?').get(session.id).n,1);
});
