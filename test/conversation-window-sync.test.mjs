import assert from 'node:assert/strict';
import test from 'node:test';
import { ConversationService } from '../dist/conversation.js';
import { createLogger } from '../dist/logger.js';
import { apiHandler } from '../dist/server.js';
import { StateStore } from '../dist/state.js';
import { request } from './helpers.mjs';
import { portabilityFixture } from './p4a-helpers.mjs';

function complete(store, sessionId, text) {
  const turn = store.createTurn(sessionId, text);
  store.setTurn(turn.id, 'completed', '虚构回复');
  return turn;
}

async function read(api, sessionId, { limit, cursor, token } = {}) {
  const params = new URLSearchParams({ sessionId });
  if (limit !== undefined) params.set('limit', String(limit));
  if (cursor !== undefined) params.set('cursor', cursor);
  const result = await request(api, 'GET', `/v1/sync?${params}`, undefined,
    token === undefined ? {} : { 'x-sonetto-sync': token });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  return result.body;
}

test('scoped replay rejects another conversation and legacy cursors, while a same-session cursor survives reopen and resizing', async (t) => {
  const { api, chat, store, config, now, cleanup } = await portabilityFixture(t);
  const main = store.createSession();
  const side = store.createSession({ kind: 'side' });
  const turns = Array.from({ length: 22 }, (_, i) => complete(store, side.id, `对话消息 ${i}`));
  const before = await read(api, side.id, { limit: 10, token: '1' });
  assert.deepEqual(before.session.turns.map(({ id }) => id), turns.slice(-10).map(({ id }) => id));
  const edited = await request(api, 'POST', `/v1/turns/${turns[0].id}/edit`, {
    version: chat.turn(turns[0].id).messageVersion, message: '重连前已经更正',
  });
  assert.equal(edited.status, 200);
  const removed = await request(api, 'POST', `/v1/turns/${turns[1].id}/delete`, {
    version: chat.turn(turns[1].id).messageVersion, decision: 'delete_message',
  });
  assert.equal(removed.status, 200);

  const fromMain = await read(api, main.id, { limit: 10 });
  const legacy = await read(api, main.id);
  for (const cursor of [fromMain.cursor, legacy.cursor]) {
    const reset = await read(api, side.id, { cursor, limit: 10, token: before.snapshotToken });
    assert.equal(reset.reset, true);
    assert.deepEqual(reset.changedTurns, []);
    assert.equal(reset.session.id, side.id);
  }
  assert.equal((await read(api, side.id, { cursor: legacy.cursor })).reset, false);

  const reopened = new StateStore(config.dataDir, now);
  const resumedChat = new ConversationService(reopened, { async close() {} }, createLogger([], () => {}));
  cleanup(() => reopened.close());
  cleanup(() => resumedChat.close());
  const next = apiHandler(config, resumedChat);
  const recovered = await read(next, side.id, { cursor: before.cursor, limit: 20, token: before.snapshotToken });
  assert.equal(recovered.reset, false);
  assert.equal(recovered.session.turns.length, 20);
  assert.notEqual(recovered.session.historyBefore, before.session.historyBefore);
  assert.equal(recovered.changes.length, 4);
  assert.deepEqual(recovered.changedTurns.map(({ id }) => id), turns.slice(0, 2).map(({ id }) => id));
  assert.equal(recovered.changedTurns[0].turn.message, '重连前已经更正');
  assert.ok(recovered.changedTurns[1].deleted || recovered.changedTurns[1].turn.deletedAt !== null);
  const repeat = await read(next, side.id, { cursor: recovered.cursor, limit: 20, token: recovered.snapshotToken });
  assert.equal(repeat.unchanged, true);
  assert.equal(repeat.cursor, recovered.cursor);
  reopened.db.prepare('UPDATE sync_meta SET epoch=?').run('00000000-0000-0000-0000-000000000001');
  const afterEpochChange = await read(next, side.id, { cursor: recovered.cursor, limit: 20, token: recovered.snapshotToken });
  assert.equal(afterEpochChange.reset, true);
  assert.notEqual(afterEpochChange.cursor, recovered.cursor);
});

test('scoped replay contains 500 ordered changes at most and unrelated writes leave its watermark alone', async (t) => {
  const { api, store } = await portabilityFixture(t);
  const main = store.createSession();
  const side = store.createSession({ kind: 'side' });
  const first = complete(store, main.id, '第一条');
  const second = complete(store, main.id, '第二条');
  const initial = await read(api, main.id, { limit: 10, token: '1' });
  const legacy = await read(api, main.id);
  const resized = await read(api, main.id, { limit: 20, cursor: initial.cursor, token: initial.snapshotToken });
  assert.equal(resized.reset, false);
  assert.equal(resized.cursor, initial.cursor);
  assert.notEqual(resized.snapshotToken, initial.snapshotToken);
  const write = (sessionId, count) => store.atomic(() => {
    const insert = store.db.prepare("INSERT INTO sync_changes(entity,entityId,sessionId,action) VALUES('turns',?,?,'upsert')");
    for (let i = 0; i < count; i++) insert.run(i % 2 === 0 ? first.id : second.id, sessionId);
  });

  write(side.id, 10_001);
  assert.equal((await read(api, main.id, { limit: 10, cursor: initial.cursor, token: initial.snapshotToken })).unchanged, true);
  assert.equal((await read(api, main.id, { cursor: legacy.cursor })).reset, true);

  write(main.id, 500);
  const replay = await read(api, main.id, { limit: 10, cursor: initial.cursor });
  assert.equal(replay.reset, false);
  assert.equal(replay.changes.length, 500);
  assert.ok(replay.changes.every(({ seq }, i) => i === 0 || seq > replay.changes[i - 1].seq));
  assert.deepEqual(replay.changedTurns.map(({ id }) => id), [first.id, second.id]);
  write(main.id, 1);
  const overflow = await read(api, main.id, { limit: 10, cursor: initial.cursor });
  assert.equal(overflow.reset, true);
  assert.deepEqual(overflow.changes, []);
  assert.deepEqual(overflow.changedTurns, []);
  assert.notEqual(overflow.cursor, replay.cursor);
  assert.deepEqual(overflow.session.turns.map(({ id }) => id), [first.id, second.id]);
});

test('SQLite replay decimals remain distinct past the JavaScript safe integer boundary', async (t) => {
  const { api, store } = await portabilityFixture(t);
  const session = store.createSession();
  const turn = complete(store, session.id, '精确游标');
  const first = await read(api, session.id, { limit: 10 });
  store.db.prepare("UPDATE sqlite_sequence SET seq=? WHERE name='sync_changes'").run(9_007_199_254_740_991n);
  store.touchTurn(turn.id);
  const second = await read(api, session.id, { limit: 10, cursor: first.cursor });
  assert.equal(second.reset, false);
  assert.equal(second.changes[0].seq, '9007199254740992');
  assert.equal(second.cursor.split(':')[1], '9007199254740992');

  store.touchTurn(turn.id);
  const third = await read(api, session.id, { limit: 10, cursor: second.cursor });
  assert.equal(third.reset, false);
  assert.equal(third.changes.length, 1);
  assert.equal(third.changes[0].seq, '9007199254740993');
  assert.equal(third.cursor.split(':')[1], '9007199254740993');
});
