import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { ConversationService } from '../dist/conversation.js';
import { createLogger } from '../dist/logger.js';
import { apiHandler } from '../dist/server.js';
import { callKey } from '../dist/command-service.js';
import { fixture, until, request, syntheticDshRun } from './helpers.mjs';

function success(sessionId, text = '合成测试回复') {
  return syntheticDshRun(sessionId, text);
}

test('HTTP contract creates a resumable conversation, queues messages and returns sanitized replies', async (t) => {
  const { config, store } = await fixture(t);
  const logs = [], calls = [];
  const host = { close: async () => {}, async run(id, text, resume) { calls.push({ id, text, resume }); return success(id, 'synthetic-api-key Authorization: Bearer test-token'); } };
  const logger = createLogger(['synthetic-api-key'], (line) => logs.push(line));
  let chat = new ConversationService(store, host, logger, ['synthetic-api-key']);
  let api = apiHandler(config, chat);
  const created = await request(api, 'POST', '/v1/sessions', {});
  assert.equal(created.status, 201);
  const id = created.body.id;
  const sent = await request(api, 'POST', `/v1/sessions/${id}/messages`, { message: 'synthetic-private-message synthetic-api-key' });
  assert.equal(sent.status, 202);
  await chat.settled();
  const polled = await request(api, 'GET', `/v1/turns/${sent.body.id}`);
  assert.equal(polled.body.status, 'completed');
  assert.equal(polled.body.reply.includes('synthetic-'), false);
  assert.equal(calls[0].text.includes('synthetic-api-key'), false);
  assert.equal(calls[0].resume, false);
  await chat.close();
  chat = new ConversationService(store, host, logger);
  api = apiHandler(config, chat);
  const resumed = await request(api, 'POST', `/v1/sessions/${id}/messages`, { message: '接着聊' });
  assert.equal(resumed.status, 202);
  await chat.settled();
  assert.equal(calls[1].resume, true);
  assert.equal(calls[1].id, id);
  assert.equal((await request(api, 'GET', `/v1/sessions/${id}`)).body.turns.length, 2);
  assert.equal((await request(api, 'GET', '/v1/sessions')).body.sessions.length, 1);
  for (const privateText of ['synthetic-private-message', 'synthetic-api-key', 'synthetic-header']) assert.equal(logs.join('').includes(privateText), false);
  await chat.close();
});

test('approval HTTP route uses the live exact preview, version, session and an explicit decision', async (t) => {
  const { config, store } = await fixture(t);
  let settleHost;
  const callId = randomUUID();
  const host = { close: async () => { settleHost?.(); }, run: async (id, text, resume, observe) => {
    observe({ method: 'session.event', params: { sessionId: id, event: { type: 'turn/start', seq: 0, data: { turn: 1 } } } });
    observe({ method: 'session.event', params: { sessionId: id, event: { type: 'tool/call', seq: 1, data: { turn: 1, name: 'muse_command', callId, arguments: JSON.stringify({ command: 'rm -- synthetic-private-file.txt' }) } } } });
    const op = store.createOperation(id, callKey(callId), 'delete');
    store.ask(op.id, 60000);
    await new Promise((resolve) => { settleHost = resolve; });
    return success(id);
  } };
  const chat = new ConversationService(store, host, createLogger([], () => {}));
  const api = apiHandler(config, chat);
  const session = store.createSession();
  const other = store.createSession();
  const sent = await request(api, 'POST', `/v1/sessions/${session.id}/messages`, { message: '合成删除请求' });
  const rows = await until(async () => {
    const value = await request(api, 'GET', '/v1/approvals');
    return value.body.approvals.length && value.body.approvals;
  });
  const row = rows[0];
  assert.equal(row.command, 'rm -- synthetic-private-file.txt');
  assert.equal(row.canApprove, true);
  assert.equal((await request(api, 'GET', `/v1/turns/${sent.body.id}`)).body.status, 'waiting_approval');
  const path = `/v1/approvals/${row.id}`;
  const decide = (body) => request(api, 'POST', path, body);
  assert.equal((await decide({ sessionId: session.id, version: row.version, decision: 'yes' })).status, 400);
  assert.equal((await decide({ sessionId: other.id, version: row.version, decision: 'approve' })).status, 404);
  assert.equal((await decide({ sessionId: session.id, version: 'stale', decision: 'approve' })).status, 409);
  assert.equal((await decide({ sessionId: session.id, version: row.version, decision: 'deny' })).body.status, 'denied');
  assert.equal((await decide({ sessionId: session.id, version: row.version, decision: 'approve' })).status, 409);
  const audit = await request(api, 'GET', `/v1/sessions/${session.id}/audit`);
  assert.equal(JSON.stringify(audit.body).includes('synthetic-private-file'), false);
  settleHost();
  await chat.settled();
  await chat.close();
});

test('invalid HTTP inputs, browser origins and rebinding hosts fail without exposing content', async (t) => {
  const { config, store } = await fixture(t);
  const chat = new ConversationService(store, { close: async () => {}, run: async (id) => success(id) }, createLogger([], () => {}));
  const api = apiHandler(config, chat);
  assert.equal((await request(api, 'POST', '/v1/sessions', '{synthetic-invalid')).body.error, 'invalid_json');
  assert.equal((await request(api, 'POST', '/v1/sessions', 'x'.repeat(40000))).status, 413);
  assert.equal((await request(api, 'POST', '/v1/sessions', {}, { 'content-type': 'text/plain' })).status, 415);
  assert.equal((await request(api, 'POST', '/v1/sessions', {}, { origin: 'https://example.invalid' })).status, 403);
  assert.equal((await request(api, 'GET', '/v1/sessions', undefined, { host: 'example.invalid' })).status, 403);
  assert.equal((await request(api, 'GET', 'http://localhost/v1/sessions', undefined, { host: 'example.invalid' })).status, 403);
  assert.equal((await request(api, 'GET', `/v1/sessions/${randomUUID()}`)).status, 404);
  assert.equal((await request(api, 'GET', '/config')).status, 404);
  await chat.close();
});

test('same-session overlap is rejected and host failure stays interrupted without automatic replay', async (t) => {
  const { config, store } = await fixture(t);
  let release, runs = 0;
  const host = { close: async () => { release?.(); }, async run() { runs++; await new Promise((resolve) => { release = resolve; }); throw new Error('synthetic-private-failure'); } };
  const logs = [];
  const chat = new ConversationService(store, host, createLogger([], (line) => logs.push(line)));
  const session = store.createSession();
  const turn = chat.send(session.id, '合成消息');
  assert.throws(() => chat.send(session.id, '第二条合成消息'), /session_busy/);
  await until(() => release);
  release();
  await chat.settled();
  assert.equal(chat.turn(turn.id).status, 'interrupted');
  assert.equal(runs, 1);
  assert.equal(logs.join('').includes('synthetic-private-failure'), false);
  await chat.close();
});
