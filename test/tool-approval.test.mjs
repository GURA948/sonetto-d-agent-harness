import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { classifyApprovalPresentation, projectOperation } from '../dist/approval-presentation.js';
import { CommandService } from '../dist/command-service.js';
import { ConversationService } from '../dist/conversation.js';
import { createLogger } from '../dist/logger.js';
import { apiHandler } from '../dist/server.js';
import { activeTurn, fakeExecutor, fixture, request, syntheticDshRun, until } from './helpers.mjs';

test('approval presentation follows origin, attention and the exact trimmed thread independently', () => {
  for (const [threadId, selected, same] of [[' a ', 'a', true], ['a', 'A', false], ['a', 'b', false],
    ['', 'a', true], ['a', ' ', true], [null, null, true], ['a', null, true]]) {
    for (const origin of ['local_hitl', 'server']) {
      for (const attentionMode of ['foreground', 'background']) {
        const blocks = origin === 'local_hitl' || (attentionMode === 'foreground' && same);
        assert.equal(classifyApprovalPresentation({ origin, attentionMode, threadId, isExclusive: true }, selected),
          blocks ? 'blocking' : 'nonblocking');
      }
    }
  }
  for (const [risk, status, granted, mode, phase, success] of [
    ['read', 'checking', true, 'allow', 'requested', null],
    ['local_create', 'succeeded', true, 'allow', 'finished', true],
    ['delete', 'waiting_approval', true, 'ask', 'requested', null],
    ['overwrite', 'running', true, 'ask', 'running', null],
    ['external_send', 'succeeded', true, 'ask', 'finished', true],
    ['opaque', 'unknown', true, 'ask', 'finished', null],
    ['read', 'blocked', true, 'deny', 'finished', false],
    ['forbidden', 'blocked', true, 'deny', 'finished', false],
    ['read', 'checking', false, 'deny', 'requested', null],
  ]) {
    const projection = projectOperation({ risk, status }, granted);
    assert.deepEqual([projection.permissionMode, projection.phase, projection.success], [mode, phase, success]);
  }
});

test('repeated tool call identity in a single turn cannot create or dispatch another operation', async (t) => {
  const { config, store } = await fixture(t);
  const { session, turn } = activeTurn(store);
  const executor = fakeExecutor(), service = new CommandService(config, store, executor);
  const run = () => service.execute({ command: 'pwd' }, session.id, 'same-call', new AbortController().signal,
    () => assert.fail('an allowed read goes directly to the executor'));
  const settled = await Promise.allSettled([run(), run()]);
  assert.equal(settled.filter((outcome) => outcome.status === 'fulfilled').length, 1);
  assert.equal(settled.find((outcome) => outcome.status === 'rejected').reason.code, 'operation_replayed');
  await assert.rejects(run(), { code: 'operation_replayed' });
  assert.equal(executor.calls.length, 1);
  assert.equal(store.operations(turn.id).length, 1);
  assert.equal(store.operations(turn.id)[0].status, 'succeeded');
});

test('HTTP blocking, scoped sync, exact detail and requested/running/finished use one operation', async (t) => {
  const { config, store, cleanup } = await fixture(t);
  const executing = Promise.withResolvers(), finished = Promise.withResolvers();
  const executor = fakeExecutor();
  executor.execute = async () => { executing.resolve(); return finished.promise; };
  const command = new CommandService(config, store, executor);
  const controller = new AbortController();
  cleanup(() => { controller.abort(); finished.resolve({ status: 'cancelled', stdout: '', stderr: '', exitCode: null, truncated: false }); });
  const host = { async close() { controller.abort(); }, async run(id, message, _resume, observe) {
    if (message !== 'synthetic approval') return syntheticDshRun(id, 'synthetic separate reply');
    const args = { command: 'rm -- synthetic-target.txt' }, callId = 'approval-call';
    const notify = (event) => observe({ method: 'session.event', params: { sessionId: id, event } });
    notify({ type: 'turn/start', seq: 0, data: { turn: 1 } });
    notify({ type: 'tool/call', seq: 1, data: { turn: 1, name: 'muse_command', callId, arguments: JSON.stringify(args) } });
    const result = await command.execute(args, id, callId, controller.signal, (row) => command.waitForDecision(row.id, controller.signal));
    return syntheticDshRun(id, result.message);
  } };
  const chat = new ConversationService(store, host, createLogger([], () => {}));
  cleanup(async () => { finished.resolve({ status: 'cancelled', stdout: '', stderr: '', exitCode: null, truncated: false }); await chat.close(); });
  const main = store.createSession(), side = store.createSession({ kind: 'side' });
  const api = apiHandler(config, chat), send = (id, data) => request(api, 'POST', `/v1/sessions/${id}/messages`, data);
  const data = { message: 'synthetic approval', requestId: randomUUID() };
  const { body: turn } = await send(main.id, data);
  const approval = await until(() => chat.approvals(main.id)[0]);
  const path = `/v1/approvals/${approval.id}`, scope = `?sessionId=${main.id}&turnId=${turn.id}`;
  const read = () => request(api, 'GET', path + scope).then((response) => response.body);
  const decide = (version, decision) => request(api, 'POST', path, { sessionId: main.id, version, decision });
  const status = async () => (await read()).operation;
  assert.equal((await read()).approval.presentation, 'blocking');
  assert.equal((await status()).phase, 'requested');
  assert.equal((await status()).permissionMode, 'ask');
  assert.equal((await request(api, 'GET', path + `?sessionId=${side.id}&turnId=${turn.id}`)).status, 404);
  const base = `/v1/sync?sessionId=${side.id}&limit=10`;
  const synced = await request(api, 'GET', base, undefined, { 'x-sonetto-sync': '1' });
  assert.equal(synced.body.pendingApprovals[0].id, approval.id);
  assert.equal(synced.body.pendingApprovals[0].threadId, main.id);
  assert.equal((await send(main.id, data)).body.id, turn.id);
  assert.equal((await send(main.id, { message: 'other chat message' })).body.error, 'approval_blocking');
  assert.equal((await send(side.id, { message: 'separate session' })).status, 202);
  assert.equal((await decide(approval.version, ['approve'])).status, 400);
  assert.equal((await decide('stale-version', 'approve')).status, 409);
  assert.equal((await decide(approval.version, 'approve')).body.status, 'approved');
  await executing.promise;
  assert.equal((await status()).phase, 'running');
  assert.equal((await status()).success, null);
  const update = await request(api, 'GET', base + '&cursor=' + encodeURIComponent(synced.body.cursor), undefined, { 'x-sonetto-sync': synced.body.snapshotToken });
  assert.deepEqual(update.body.pendingApprovals, []);
  assert.notEqual(update.body.snapshotToken, synced.body.snapshotToken);
  assert.equal((await decide(approval.version, 'approve')).status, 409);
  finished.resolve({ status: 'succeeded', stdout: 'fixture', stderr: '', exitCode: 0, truncated: false });
  await chat.settled();
  assert.equal((await status()).phase, 'finished');
  assert.equal((await status()).success, true);
  assert.equal((await read()).approval.status, 'consumed');
});

test('approval freshness gates both decision and consumption, and expiry closes the parent at the exact deadline', async (t) => {
  let now = Date.now();
  const { config, store, cleanup } = await fixture(t, {}, () => now);
  const { session, turn } = activeTurn(store);
  const chat = new ConversationService(store, { async close() {} }, createLogger([], () => {}));
  cleanup(() => chat.close());
  const api = apiHandler(config, chat);
  const add = (key) => {
    const operation = store.createOperation(session.id, key, 'delete');
    const row = store.ask(operation.id, 60_000);
    chat.previews.set(`${session.id}:${key}`, { command: 'synthetic preview' });
    return { operation, row };
  };
  const { row: old } = add('old');
  const detail = (id) => request(api, 'GET', `/v1/approvals/${id}?sessionId=${session.id}&turnId=${turn.id}`);
  assert.equal((await detail(old.id)).body.approval.canApprove, true);
  store.life.writeMemory({ sessionId: session.id, key: 'synthetic freshness', value: 'updated', expectedVersion: null });
  assert.equal((await detail(old.id)).body.approval.canApprove, false);
  assert.equal((await request(api, 'POST', `/v1/approvals/${old.id}`, { sessionId: session.id, version: old.version, decision: 'approve' })).status, 409);
  assert.equal(chat.approvals(session.id).length, 0);
  store.life.rememberRead(turn.id);
  const accepted = add('approved');
  store.decide(accepted.row.id, session.id, accepted.row.version, 'approve');
  store.setOperation(accepted.operation.id, 'invalidated');
  assert.equal(store.consume(accepted.row.id), false);
  const expiry = add('expires');
  now = expiry.row.expiresAt;
  const result = (await detail(expiry.row.id)).body;
  assert.equal(result.approval.status, 'expired');
  assert.equal(result.operation.status, 'expired');
  assert.equal(result.operation.phase, 'finished');
  assert.equal(result.operation.success, false);
});
