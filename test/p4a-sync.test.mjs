import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { StateStore } from '../dist/state.js';
import { ConversationService } from '../dist/conversation.js';
import { createLogger } from '../dist/logger.js';
import { apiHandler } from '../dist/server.js';
import { HOUYUTING } from '../dist/fixtures/houyuting.js';
import { portabilityFixture } from './p4a-helpers.mjs';
import { loadTrialClient } from './p1d-helpers.mjs';
import { rawRequest, request, until } from './helpers.mjs';

function complete(store, session, message) {
  const turn = store.createTurn(session.id, message);
  store.setTurn(turn.id, 'completed', '虚构回复');
  return turn;
}

function deferred() {
  return Promise.withResolvers();
}

test('sync only reduces an explicitly negotiated current snapshot', async (t) => {
  const { api, store, advance, now } = await portabilityFixture(t);
  const main = store.createSession(), side = store.createSession({ kind: 'side' });
  const old = complete(store, main, '虚构旧消息');
  for (let i = 0; i < 100; i++) complete(store, main, '虚构材料'.repeat(400) + i);
  const firstPath = '/v1/sync?sessionId=' + main.id;
  const read = (path, key) => rawRequest(api, 'GET', path, undefined, key === undefined ? {} : { 'x-sonetto-sync': key });
  const legacy = await read(firstPath);
  const negotiated = await read(firstPath, '1');
  const { snapshotToken, ...initial } = JSON.parse(negotiated.text);
  assert.equal(negotiated.status, 200);
  assert.equal(negotiated.headers['cache-control'], 'no-store');
  assert.match(snapshotToken, /^v1\.[a-f0-9]{64}$/);
  assert.deepEqual(Buffer.from(JSON.stringify(initial)), legacy.bytes);
  assert.equal(initial.reset, true);

  advance();
  const exactPath = firstPath + '&cursor=' + encodeURIComponent(initial.cursor);
  for (const path of [firstPath, exactPath]) {
    const idle = await read(path, snapshotToken);
    assert.equal(idle.status, 200);
    assert.equal(idle.headers['cache-control'], 'no-store');
    assert.deepEqual(JSON.parse(idle.text), { unchanged: true, snapshotToken, cursor: initial.cursor, syncedAt: now() });
    assert.ok(idle.bytes.length < 200 && legacy.bytes.length > 300_000);
  }
  const legacyCurrent = await read(exactPath);
  for (const header of ['2', 'v1.' + 'A'.repeat(64), '1, 1', ['1', '1']]) {
    assert.deepEqual((await read(exactPath, header)).bytes, legacyCurrent.bytes);
  }
  const [epoch, seq] = initial.cursor.split(':');
  for (const cursor of ['', 'invalid', epoch + ':' + (Number(seq) + 1), '00000000-0000-0000-0000-000000000000:0']) {
    const snapshot = JSON.parse((await read(firstPath + '&cursor=' + encodeURIComponent(cursor), snapshotToken)).text);
    assert.equal(snapshot.reset, true);
    assert.equal(snapshot.snapshotToken, snapshotToken);
    assert.equal(snapshot.session.id, main.id);
  }
  const other = JSON.parse((await read('/v1/sync?sessionId=' + side.id, snapshotToken)).text);
  assert.equal(other.session.id, side.id);
  assert.notEqual(other.snapshotToken, snapshotToken);

  store.touchTurn(old.id);
  const latest = JSON.parse((await read(firstPath, '1')).text);
  const delta = JSON.parse((await read(exactPath, latest.snapshotToken)).text);
  assert.equal(delta.reset, false);
  assert.equal(delta.cursor, latest.cursor);
  assert.deepEqual(delta.changedTurns.map(({ id }) => id), [old.id]);
  assert.ok(!delta.session.turns.some(({ id }) => id === old.id));
  store.atomic(() => {
    const insert = store.db.prepare("INSERT INTO sync_changes(entity,entityId,sessionId,action) VALUES('turns',?,?,'upsert')");
    for (let i = 0; i < 1001; i++) insert.run(old.id, main.id);
  });
  const overflowToken = JSON.parse((await read(firstPath, '1')).text).snapshotToken;
  const overflow = JSON.parse((await read(firstPath + '&cursor=' + encodeURIComponent(latest.cursor), overflowToken)).text);
  assert.equal(overflow.reset, true);
  assert.equal(overflow.snapshotToken, overflowToken);
  assert.deepEqual(overflow.changes, []);
  assert.deepEqual(overflow.changedTurns, []);
});

test('sync refreshes proposal, permission, memory and approval changes at the same cursor', async (t) => {
  const { api, store, chat } = await portabilityFixture(t);
  const main = chat.createSession({ kind: 'main' });
  const source = complete(store, main, '虚构原话');
  const side = chat.createSession({ kind: 'side', sourceSessionId: main.id, sourceTurnId: source.id, carriedContent: '虚构回复' });
  const path = '/v1/sync?sessionId=' + main.id;
  const read = async (key, cursor) => {
    const url = cursor ? path + '&cursor=' + encodeURIComponent(cursor) : path;
    const { status, body } = await request(api, 'GET', url, undefined, { 'x-sonetto-sync': key });
    assert.equal(status, 200);
    return body;
  };
  const refresh = async (before) => {
    const after = await read(before.snapshotToken, before.cursor);
    assert.equal(after.cursor, before.cursor);
    assert.equal(after.reset, false);
    assert.notEqual(after.snapshotToken, before.snapshotToken);
    assert.deepEqual(after.changes, []);
    return after;
  };
  let snapshot = await read('1');
  const proposal = store.life.propose({ sessionId: main.id, title: '虚构提议', sourceKey: 'proposal:sync' });
  snapshot = await refresh(snapshot);
  assert.equal(snapshot.proposals[0].id, proposal.id);
  const permission = store.permissions.get('site:fixture-price');
  store.permissions.change(permission.scope, { version: permission.version, decision: 'revoke' });
  const oldPermission = snapshot.permissionRevision;
  snapshot = await refresh(snapshot);
  assert.equal(snapshot.permissionRevision, oldPermission + 1);
  const memory = store.life.writeMemory({ sessionId: main.id, key: '虚构同步记忆', value: '原记忆', expectedVersion: null });
  snapshot = await refresh(snapshot);
  assert.equal(snapshot.memoryRevision, memory.revision);
  assert.equal(snapshot.sessions.find(({ id }) => id === side.id).carriedContent, '虚构回复');
  const edited = store.life.writeMemory({ sessionId: main.id, key: memory.key, value: '改后记忆', expectedVersion: memory.version });
  snapshot = await refresh(snapshot);
  assert.equal(snapshot.memoryRevision, edited.revision);
  assert.equal(snapshot.sessions.find(({ id }) => id === side.id).carriedContent, null);

  const turn = store.createTurn(main.id, '虚构命令');
  store.setTurn(turn.id, 'running');
  store.ask(store.createOperation(main.id, 'fixture:sync-preview', 'restricted').id, 60_000);
  snapshot = await read('1');
  assert.equal(snapshot.session.turns.at(-1).approvals[0].canApprove, false);
  chat.previews.set(main.id + ':fixture:sync-preview', { command: 'fixture only', workdir: '.' });
  snapshot = await refresh(snapshot);
  assert.equal(snapshot.session.turns.at(-1).approvals[0].command, 'fixture only');
  assert.equal(snapshot.session.turns.at(-1).approvals[0].canApprove, true);
});

test('lists, sync and archive project the same live side-chat excerpt as the detail', async (t) => {
  const { api, config, store, chat, now, cleanup } = await portabilityFixture(t);
  const source = chat.createSession({ kind: 'main' });
  const other = chat.createSession({ kind: 'side', title: '虚构独立会话' });
  const copied = complete(store, source, '虚构旧稿 Excerpt-FX-120');
  const retained = complete(store, other, '虚构独立摘录 Excerpt-FX-212');
  const fork = async (turn, carriedContent) => {
    const result = await request(api, 'POST', '/v1/sessions', {
      kind: 'side', title: '虚构分支', sourceSessionId: turn.sessionId, sourceTurnId: turn.id, carriedContent,
    });
    assert.equal(result.status, 201);
    return result.body;
  };
  const side = await fork(copied, 'Excerpt-FX-120');
  const control = await fork(retained, 'Excerpt-FX-212');
  assert.equal(side.carriedContent, 'Excerpt-FX-120');
  const sideTurn = complete(store, side, '虚构分支自己的内容');
  const read = async (handler, path) => {
    const result = await request(handler, 'GET', path);
    assert.equal(result.status, 200);
    return result.body;
  };
  const syncPath = (session, cursor = '') => `/v1/sync?sessionId=${session.id}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
  const { cursor: sideCursor } = await read(api, syncPath(side));
  const { cursor: otherCursor } = await read(api, syncPath(other));
  const firstEdit = await request(api, 'POST', `/v1/turns/${copied.id}/edit`, { version: chat.turn(copied.id).messageVersion, message: '虚构改稿 Excerpt-FX-120' });
  assert.equal(firstEdit.status, 200);
  const stillVisible = await read(api, syncPath(side, sideCursor));
  assert.equal(stillVisible.session.carriedContent, 'Excerpt-FX-120');
  assert.equal(stillVisible.sessions.find(({ id }) => id === side.id).carriedContent, 'Excerpt-FX-120');
  const nextEdit = await request(api, 'POST', `/v1/turns/${copied.id}/edit`, { version: firstEdit.body.version, message: '虚构已替换稿件' });
  assert.equal(nextEdit.status, 200);
  const replyFork = await fork(retained, '虚构回复');
  assert.equal(replyFork.carriedContent, null, 'create also hides a now-stale legacy reply');

  const reopened = new StateStore(config.dataDir, now);
  const nextChat = new ConversationService(reopened, { async close() {} }, createLogger([], () => {}));
  cleanup(() => reopened.close());
  cleanup(() => nextChat.close());
  const next = apiHandler(config, nextChat);
  const same = await read(next, syncPath(side, sideCursor));
  const cross = await read(next, syncPath(other, otherCursor));
  const list = await read(next, '/v1/sessions');
  const detail = await read(next, `/v1/sessions/${side.id}`);
  assert.equal(same.reset, false);
  assert.equal(cross.reset, false);
  assert.equal(reopened.session(side.id).carriedContent, 'Excerpt-FX-120', 'stored legacy excerpt is untouched');
  for (const record of [same.session, detail, ...[same, cross, list].map(({ sessions }) => sessions.find(({ id }) => id === side.id))]) {
    assert.equal(record.carriedContent, null);
    assert.equal(record.sourceTurnId, copied.id);
    assert.equal(record.sourceSessionId, source.id);
    assert.equal(record.title, side.title);
    assert.equal(record.version, side.version);
  }
  assert.deepEqual(detail.turns.map(({ id }) => id), [sideTurn.id]);
  assert.equal(list.sessions.find(({ id }) => id === control.id).carriedContent, 'Excerpt-FX-212');
  const archived = await request(next, 'POST', `/v1/sessions/${side.id}/archive`, { archived: true, version: detail.version });
  assert.equal(archived.status, 200);
  assert.equal(archived.body.archived, 1);
  assert.equal(archived.body.carriedContent, null);
});

test('sync deduplicates changed and recent turns and keeps ordinary and replacement approvals distinct', async (t) => {
  const { store, chat, sync, development, advance, now } = await portabilityFixture(t);
  const main = store.createSession(), side = store.createSession({ kind: 'side' });
  const old = complete(store, main, '虚构旧回合');
  const foreign = complete(store, side, '虚构其他回合');
  for (let i = 0; i < 100; i++) complete(store, main, '虚构历史');
  const origin = store.createTurn(main.id, '/dev start houyuting');
  store.setTurn(origin.id, 'running');
  development.createHouyuting(main.id, origin.id);
  store.setTurn(origin.id, 'completed', HOUYUTING.conversation.acknowledgement);
  await development.tick();
  advance();
  await development.tick();
  const ordinary = store.createTurn(main.id, '虚构命令');
  store.setTurn(ordinary.id, 'running');
  const first = store.createOperation(main.id, 'fixture:first', 'restricted');
  const second = store.createOperation(main.id, 'fixture:second', 'restricted');
  const secondApproval = store.ask(second.id, 86_400_000);
  const firstApproval = store.ask(first.id, 86_400_000);
  chat.previews.set(`${main.id}:fixture:first`, { command: 'fixture command', workdir: 'fixture directory' });
  const mainTodo = store.life.addTodo({ sessionId: main.id, title: '虚构主待办', requestKey: 'main' });
  const sideTodo = store.life.addTodo({ sessionId: side.id, title: '虚构侧待办', requestKey: 'side' });
  store.life.setTodo(sideTodo.id, 'completed', sideTodo.version);
  const initial = sync.read(main.id, null);
  const savedApproval = initial.session.turns.find(({ id }) => id === origin.id).sample.approval;
  assert.equal(savedApproval.canApprove, true);
  for (const turn of [old, origin, ordinary]) store.touchTurn(turn.id);
  store.touchTurn(ordinary.id);
  const insert = store.db.prepare("INSERT INTO sync_changes(entity,entityId,sessionId,action) VALUES('turns',?,?,'upsert')");
  insert.run(foreign.id, main.id);
  insert.run('missing-fixture-turn', main.id);
  advance(savedApproval.expiresAt - now());
  const expire = store.expire.bind(store);
  let expirySweeps = 0;
  store.expire = () => { expirySweeps++; expire(); };
  const delta = sync.read(main.id, initial.cursor);
  assert.equal(expirySweeps, 1);
  assert.equal(delta.reset, false);
  assert.equal(delta.cursor.split(':')[1], String(delta.changes.at(-1).seq));
  assert.ok(!delta.session.turns.some(({ id }) => id === old.id));
  assert.deepEqual(delta.changedTurns.map(({ id, deleted }) => [id, deleted]), [
    [old.id, false], [origin.id, false], [ordinary.id, false], [foreign.id, true], ['missing-fixture-turn', true],
  ]);
  const replacement = delta.changedTurns[1].turn;
  assert.deepEqual(replacement.approvals, []);
  assert.equal(replacement.sample.approval.version, savedApproval.version);
  assert.equal(replacement.sample.approval.status, 'expired');
  assert.equal(replacement.sample.approval.canApprove, false);
  assert.equal(replacement.sample.operation.status, 'expired');
  const command = delta.changedTurns[2].turn;
  assert.equal(command, delta.session.turns.at(-1));
  assert.equal(command.status, 'waiting_approval');
  assert.equal(JSON.stringify(command), JSON.stringify(chat.turn(ordinary.id)));
  assert.deepEqual(command.operations.map(({ id }) => id), [first.id, second.id]);
  assert.deepEqual(command.approvals.map(({ id, canApprove, command }) => [id, canApprove, command]), [
    [secondApproval.id, false, null], [firstApproval.id, true, 'fixture command'],
  ]);
  assert.deepEqual(delta.todos.map(({ id }) => id), [mainTodo.id, sideTodo.id]);
  assert.deepEqual(delta.sessions.map(({ openTodoCount, activeTurnId }) => [openTodoCount, activeTurnId]), [[1, ordinary.id], [0, null]]);
});

test('sync resumes the same history window after service restart, applying edits, deletes and the current todo list once', async (t) => {
  const { api, chat, store, config, now, cleanup } = await portabilityFixture(t);
  const main = store.createSession(), side = chat.createSession({ kind: 'side', title: '虚构另一个话题' });
  const turns = Array.from({ length: 104 }, (_, i) => complete(store, main, `虚构交流 ${i}`));
  const other = complete(store, side, '虚构另一个话题的消息');
  const todo = store.life.addTodo({ sessionId: main.id, title: '虚构旧待办', requestKey: 'old' });
  const removedTodo = store.life.addTodo({ sessionId: side.id, title: '虚构待删除待办', requestKey: 'removed' });
  let endpoint = api, offline = false;
  const paths = [];
  const TrialClient = await loadTrialClient();
  const client = new TrialClient(async (path, init = {}) => {
    paths.push({ path, method: init.method });
    if (offline) throw new Error('fixture offline');
    const result = await request(endpoint, init.method, path, init.body);
    return { ok: result.status < 400, status: result.status, json: async () => result.body };
  });
  await client.refresh();
  assert.equal(client.getSnapshot().session.turns.length, 100);
  await client.loadOlder();
  assert.equal(client.getSnapshot().session.turns.length, 104);
  assert.equal(client.getSnapshot().session.historyBefore, null);
  const lastSync = client.getSnapshot().syncedAt;
  offline = true;
  await client.refresh();
  assert.equal(client.getSnapshot().syncStatus, 'offline');
  assert.equal(client.getSnapshot().syncedAt, lastSync);
  assert.equal(client.getSnapshot().session.turns.length, 104);

  const edit = await request(api, 'POST', `/v1/turns/${turns[0].id}/edit`, { message: '虚构已更正的旧交流', version: chat.turn(turns[0].id).messageVersion });
  assert.equal(edit.status, 200);
  assert.equal((await request(api, 'POST', `/v1/turns/${turns[1].id}/delete`, { decision: 'delete_message', version: chat.turn(turns[1].id).messageVersion })).status, 200);
  assert.equal((await request(api, 'POST', `/v1/todos/${todo.id}/edit`, { version: todo.version, title: '虚构已更正待办', dueDate: null })).status, 200);
  assert.equal((await request(api, 'POST', `/v1/todos/${removedTodo.id}/delete`, { version: removedTodo.version, decision: 'delete_todo' })).status, 200);
  const added = complete(store, main, '断线期间新增的虚构交流');

  const next = new StateStore(config.dataDir, now);
  const nextChat = new ConversationService(next, { async close() {} }, createLogger([], () => {}));
  cleanup(() => next.close());
  cleanup(() => nextChat.close());
  endpoint = apiHandler(config, nextChat);
  offline = false;
  await client.refresh();
  await client.refresh();
  const state = client.getSnapshot();
  assert.equal(state.syncStatus, 'current');
  assert.equal(state.session.id, main.id);
  assert.equal(state.session.turns.find((turn) => turn.id === turns[0].id).message, '虚构已更正的旧交流');
  assert.ok(!state.session.turns.some((turn) => turn.id === turns[1].id || turn.id === other.id));
  assert.equal(state.session.turns.filter((turn) => turn.id === added.id).length, 1);
  assert.deepEqual(state.todos.map((row) => row.title), ['虚构已更正待办']);
  assert.equal(paths.some((call) => call.method === 'POST'), false);
  await client.openSession(side.id);
  await client.openSession(main.id);
  assert.equal(client.getSnapshot().session.turns.length, 104);
  assert.equal(client.getSnapshot().session.historyBefore, null);
});

test('late history and sync responses cannot overwrite a newer selection or reintroduce a deleted message', async (t) => {
  const { api, chat, store } = await portabilityFixture(t);
  const main = store.createSession(), side = chat.createSession({ kind: 'side', title: '虚构侧聊' });
  const old = complete(store, main, '虚构即将删除的旧交流');
  for (let index = 0; index < 101; index++) complete(store, main, `虚构历史 ${index}`);
  complete(store, side, '虚构侧聊唯一消息');
  const TrialClient = await loadTrialClient();
  const snapshot = deferred(), release = deferred(), lateSync = deferred(), resumeSync = deferred();
  let holdHistory = true, holdSync = false;
  const client = new TrialClient(async (path, init = {}) => {
    const result = await request(api, init.method, path, init.body);
    if (holdHistory && path.includes('/history?')) {
      holdHistory = false; snapshot.resolve(result.body); await release.promise;
    }
    if (holdSync && path.startsWith(`/v1/sync?sessionId=${main.id}`)) {
      holdSync = false; lateSync.resolve(); await resumeSync.promise;
    }
    return { ok: result.status < 400, status: result.status, json: async () => result.body };
  });
  await client.refresh();
  const older = client.loadOlder();
  assert.ok((await snapshot.promise).turns.some((turn) => turn.id === old.id));
  assert.equal((await request(api, 'POST', `/v1/turns/${old.id}/delete`, { version: chat.turn(old.id).messageVersion, decision: 'delete_message' })).status, 200);
  await client.refresh();
  release.resolve();
  await older;
  assert.equal(client.getSnapshot().session.turns.length, 100);
  await client.loadOlder();
  assert.equal(client.getSnapshot().session.turns.length, 101);
  assert.equal(client.getSnapshot().session.historyBefore, null);
  assert.ok(!client.getSnapshot().session.turns.some((turn) => turn.id === old.id));

  holdSync = true;
  const refreshing = client.refresh();
  await lateSync.promise;
  const switching = client.openSession(side.id);
  resumeSync.resolve();
  await Promise.all([refreshing, switching]);
  assert.equal(client.getSnapshot().session.id, side.id);
  assert.deepEqual(client.getSnapshot().session.turns.map((turn) => turn.message), ['虚构侧聊唯一消息']);
});

test('same-clock edits advance versions, stale deletes fail, and a reset discards loaded history', async (t) => {
  const { api, chat, store } = await portabilityFixture(t);
  const session = store.createSession();
  const turn = complete(store, session, '虚构原句');
  const editPath = `/v1/turns/${turn.id}/edit`;
  const initial = await request(api, 'GET', `/v1/sync?sessionId=${session.id}`);
  const first = await request(api, 'POST', editPath, { version: chat.turn(turn.id).messageVersion, message: '虚构同一内容' });
  const second = await request(api, 'POST', editPath, { version: first.body.version, message: '虚构同一内容' });
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.notEqual(first.body.version, second.body.version);
  assert.equal((await request(api, 'POST', `/v1/turns/${turn.id}/delete`, { version: first.body.version, decision: 'delete_message' })).status, 409);
  const read = await request(api, 'GET', `/v1/sync?sessionId=${session.id}&cursor=${initial.body.cursor}`);
  assert.equal(read.body.reset, false);
  assert.equal(read.body.changedTurns[0].turn.messageVersion, second.body.version);
  assert.equal((await request(api, 'GET', `/v1/sync?sessionId=${session.id}&cursor=bad`)).body.reset, true);
  for (let index = 0; index < 101; index++) complete(store, session, `虚构新历史 ${index}`);
  const TrialClient = await loadTrialClient();
  const client = new TrialClient(async (path, init) => {
    const result = await request(api, init.method, path, init.body);
    return { ok: result.status < 400, status: result.status, json: async () => result.body };
  });
  await client.refresh();
  await client.loadOlder();
  assert.equal(client.getSnapshot().session.turns.length, 102);
  store.db.prepare("UPDATE sync_meta SET epoch='00000000-0000-0000-0000-000000000001'").run();
  await client.refresh();
  assert.equal(client.getSnapshot().session.turns.length, 100);
  assert.ok(client.getSnapshot().session.historyBefore);
});

test('browser online event resumes reads without replaying writes', async (t) => {
  const { api, store } = await portabilityFixture(t);
  const session = store.createSession();
  complete(store, session, '虚构离线前消息');
  const TrialClient = await loadTrialClient();
  const listeners = new EventTarget();
  const saved = [globalThis.addEventListener, globalThis.removeEventListener];
  globalThis.addEventListener = listeners.addEventListener.bind(listeners);
  globalThis.removeEventListener = listeners.removeEventListener.bind(listeners);
  t.after(() => { [globalThis.addEventListener, globalThis.removeEventListener] = saved; });
  const calls = [];
  const client = new TrialClient(async (path, init) => {
    calls.push(init.method);
    const result = await request(api, init.method, path, init.body);
    return { ok: result.status < 400, status: result.status, json: async () => result.body };
  });
  t.after(() => client.stop());
  client.start();
  await client.refresh();
  listeners.dispatchEvent(new Event('offline'));
  assert.equal(client.getSnapshot().syncStatus, 'offline');
  complete(store, session, '虚构恢复后补收消息');
  listeners.dispatchEvent(new Event('online'));
  await until(() => client.getSnapshot().session.turns.length === 2);
  assert.equal(client.getSnapshot().syncStatus, 'current');
  assert.ok(calls.every((method) => method === 'GET'));
  await setImmediate();
});

test('source navigation pages to an older message, stops on an expired source and leaves a newer selection alone', async (t) => {
  const f = await portabilityFixture(t);
  const main = f.chat.createSession({ kind: 'main' });
  const oldest = complete(f.store, main, '虚构分支原文');
  for (let index = 0; index < 150; index++) complete(f.store, main, `虚构历史 ${index}`);
  const side = f.chat.createSession({ kind: 'side', title: '虚构分支', sourceSessionId: main.id, sourceTurnId: oldest.id, carriedContent: '虚构分支原文' });
  const paths = [];
  const TrialClient = await loadTrialClient();
  const client = new TrialClient(async (path, init = {}) => {
    paths.push(path);
    const result = await request(f.api, init.method, path, init.body);
    return { ok: result.status < 400, status: result.status, json: async () => result.body };
  });
  await client.refresh();
  assert.equal(await client.openSession(side.id), true);
  assert.equal(await client.openSession(main.id), true);
  assert.equal(await client.locateTurn(main.id, oldest.id, () => true), 'found');
  assert.equal(paths.filter((path) => path.includes('/history?before=')).length, 2);
  assert.equal(client.getSnapshot().session.turns[0].id, oldest.id);
  await client.openSession(side.id);
  assert.equal(await client.locateTurn(main.id, oldest.id, () => true), 'aborted');
  assert.equal(client.getSnapshot().session.id, side.id);
  await request(f.api, 'POST', `/v1/turns/${oldest.id}/delete`, { decision: 'delete_message', version: f.chat.turn(oldest.id).messageVersion });
  assert.equal(await client.openSession(main.id), true);
  assert.equal(await client.locateTurn(main.id, oldest.id, () => true), 'missing');
  assert.ok(!client.getSnapshot().session.turns.some((turn) => turn.id === oldest.id));
});
