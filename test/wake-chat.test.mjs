import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile, link } from 'node:fs/promises';
import { join } from 'node:path';
import { fixture, stdioAllowed } from './helpers.mjs';
import { StateStore } from '../dist/state.js';
import { DshHost } from '../dist/dsh-host.js';
import { ConversationService } from '../dist/conversation.js';
import { createLogger } from '../dist/logger.js';
import { SyncService } from '../dist/sync.js';
import { WakeBook } from '../dist/wake.js';
import { WakeSourceWorker } from '../dist/wake-source.js';
import { loadConfig } from '../dist/config.js';
import { PortabilityService } from '../dist/portability.js';
import { makeArchive, verifyArchive } from '../dist/safe-archive.js';

const weather = { kind: 'daily-weather', time: '08:00', timeZone: 'Asia/Shanghai', cutoff: '12:00', location: '示例城市' };
const source = { kind: 'file-change', sourceId: 'local-revision' };
const history = (store, id) => store.db.prepare('SELECT * FROM wake_occurrences WHERE ruleId=? ORDER BY rowid').all(id);

function supply(store, session, text, operation) {
  const turn = store.createTurn(session.id, text);
  store.setTurn(turn.id, 'running');
  try {
    const result = operation(turn);
    store.setTurn(turn.id, 'completed', '合成测试回合');
    return result;
  } catch (error) {
    store.setTurn(turn.id, 'failed');
    throw error;
  }
}

function authorize(book, store, config, session, plan) {
  const draft = supply(store, session, '合成测试提议', (turn) => book.proposeChat(session.id, turn.id, plan, config));
  return supply(store, session, `/wake confirm ${draft.id} ${draft.version}`, (turn) => book.confirmChat(session.id, turn.id, draft.id, draft.version, config));
}

test('real DSH Host chats propose, confirm and pause conversation rules; the configured file worker admits one changed version', { timeout: 90000 }, async (t) => {
  if (!await stdioAllowed(t)) return;
  const { config, store, cleanup } = await fixture(t, { MUSE_WAKE_FILE: 'safe-revision.json' });
  const host = new DshHost(config), chat = new ConversationService(store, host, createLogger([], () => {}));
  cleanup(() => chat.close());
  const session = chat.createSession({ kind: 'side', title: '虚构天气和文件' });
  const other = chat.createSession({ kind: 'side', title: '另一个对话' });
  const book = new WakeBook(store, Date.now);
  const worker = new WakeSourceWorker(store, config);
  cleanup(() => worker.close());
  const send = async (text, id = session.id) => {
    const turn = chat.send(id, text);
    await chat.settled();
    const result = chat.turn(turn.id);
    assert.equal(result.status, 'completed', result.reply);
    return result;
  };
  assert.match((await send('/wake daily 08:00 Asia/Shanghai 示例城市 12:00')).reply, /尚未启用/);
  const [daily] = book.chatDetail(session.id);
  assert.equal(daily.status, 'proposed');
  assert.match((await send(`/wake confirm ${daily.id} ${daily.version}`, other.id)).reply, /没有启用/);
  assert.match((await send(`/wake confirm ${daily.id} ${daily.version}`)).reply, /已启用/);
  const [active] = book.chatDetail(session.id);
  assert.notEqual(active.version, daily.version);
  assert.match((await send('/wake list')).reply, /每天 08:00/);
  assert.match((await send(`/wake pause ${active.id} ${active.version}`)).reply, /已暂停/);
  assert.equal(book.chatDetail(session.id)[0].status, 'paused');
  assert.match((await send('/wake file')).reply, /尚未启用/);
  const file = book.chatDetail(session.id)[1];
  await send(`/wake confirm ${file.id} ${file.version}`);
  const before = store.turns(session.id).length;
  const dir = join(config.dataDir, 'wake-sources'), path = join(dir, config.wake.fileName);
  await mkdir(dir, { recursive: true });
  await writeFile(path, JSON.stringify({ revision: 1, value: 'baseline-file' }));
  worker.tick();
  await writeFile(path, JSON.stringify({ revision: 2, value: 'baseline-file' }));
  worker.tick();
  assert.equal(history(store, file.id).length, 0);
  await writeFile(path, JSON.stringify({ revision: 3, value: 'secret-like-fixture-text-that-must-not-be-stored' }));
  worker.tick();
  worker.tick();
  const [hit] = history(store, file.id);
  assert.equal(hit.status, 'pending');
  assert.equal(hit.sessionId, session.id);
  assert.equal(hit.taskId, null);
  assert.equal(hit.key, 'event:local-revision:3');
  assert.deepEqual(book.chatEligibility(hit.id, config).plan, source);
  assert.equal(store.turns(session.id).length, before, 'the production source worker creates no conversation/model turn');
  assert.ok(!JSON.stringify(store.db.prepare('SELECT * FROM wake_source').all()).includes('secret-like-fixture-text'));
});

test('daily slot follows its zone, no time jump replays old slots and only the active day before cutoff is eligible', async (t) => {
  let time = Date.parse('2026-11-11T23:00:00.000Z');
  const now = () => time;
  const { config, store, cleanup } = await fixture(t, {}, now);
  const book = new WakeBook(store, now), side = store.createSession({ kind: 'side' });
  const daily = authorize(book, store, config, side, weather);
  assert.equal(daily.nextDueAt, '2026-11-12T00:00:00.000Z');
  const before = new WakeSourceWorker(store, config, now);
  before.tick();
  assert.equal(history(store, daily.id).length, 0);
  time = Date.parse('2026-11-15T01:00:00.000Z');
  const reopened = new StateStore(config.dataDir, now);
  cleanup(() => reopened.close());
  const worker = new WakeSourceWorker(reopened, config, now), read = new WakeBook(reopened, now);
  worker.tick();
  const [result] = history(reopened, daily.id);
  assert.equal(result.key, 'daily:2026-11-15T00:00:00.000Z');
  assert.equal(read.chatEligibility(result.id, config).date, '2026-11-15');
  worker.tick();
  time = Date.parse('2026-11-14T23:00:00.000Z');
  worker.tick();
  assert.equal(read.chatEligibility(result.id, config), undefined);
  time = Date.parse('2026-11-15T04:00:00.000Z');
  worker.tick();
  assert.equal(history(store, daily.id)[0].reason, 'wake_window_closed');
  const old = store.permissions.get('weather:configured');
  const revoked = store.permissions.change(old.scope, { version: old.version, decision: 'revoke' });
  store.permissions.change(old.scope, { version: revoked.version, decision: 'grant' });
  time = Date.parse('2026-11-18T01:00:00.000Z');
  worker.tick();
  assert.equal(read.chatDetail(side.id)[0].pauseReason, 'authorization_changed');
  assert.equal(history(store, daily.id).length, 1);
  const next = authorize(book, store, config, side, weather);
  assert.equal(next.nextDueAt, '2026-11-19T00:00:00.000Z');
});

test('a clock rollback over the daily cutoff does not reopen the first cutoff during a DST overlap', async (t) => {
  let time = Date.parse('2026-11-01T04:00:00Z');
  const now = () => time;
  const { config, store } = await fixture(t, {}, now);
  const book = new WakeBook(store, now), session = store.createSession();
  const rule = authorize(book, store, config, session, { ...weather, timeZone: 'America/New_York', time: '01:15', cutoff: '01:45' });
  time = Date.parse('2026-11-01T05:30:00Z');
  book.tickChat(config);
  const [hit] = history(store, rule.id);
  assert.ok(book.chatEligibility(hit.id, config));
  time = Date.parse('2026-11-01T06:30:00Z');
  assert.equal(book.chatEligibility(hit.id, config), undefined);
  book.tickChat(config);
  assert.equal(history(store, rule.id)[0].reason, 'wake_window_closed');
});

test('file cursor and occurrence commit together; unsafe files, replay and edited confirmation cannot trigger', async (t) => {
  const { config, store } = await fixture(t, { MUSE_WAKE_FILE: 'version.json' });
  assert.throws(() => loadConfig({ MUSE_WAKE_FILE: '../version.json' }), /MUSE_WAKE_FILE/);
  const book = new WakeBook(store, Date.now), worker = new WakeSourceWorker(store, config);
  const side = store.createSession({ kind: 'side' }), rule = authorize(book, store, config, side, source);
  const dir = join(config.dataDir, 'wake-sources'), file = join(dir, config.wake.fileName);
  await mkdir(dir, { recursive: true });
  const put = (revision, value) => writeFile(file, JSON.stringify({ revision, value }));
  await put(1, 'baseline');
  worker.tick();
  await put(2, 'change');
  store.db.exec("CREATE TEMP TRIGGER wake_fail BEFORE INSERT ON wake_occurrences BEGIN SELECT RAISE(ABORT,'wake commit failed'); END");
  assert.throws(() => worker.tick(), /wake commit failed/);
  store.db.exec('DROP TRIGGER wake_fail');
  const additionalLink = join(dir, 'secondary.json');
  await link(file, additionalLink);
  worker.tick();
  assert.equal(history(store, rule.id).length, 0);
  const { unlink } = await import('node:fs/promises');
  await unlink(additionalLink);
  store.archiveSession(side.id, true, side.version);
  worker.tick();
  worker.tick();
  assert.equal(history(store, rule.id).length, 1);
  await put(1, 'out-of-order');
  worker.tick();
  assert.equal(history(store, rule.id).length, 1);
  const sync = new SyncService(store, { turn: (id) => ({ ...store.turn(id), messageVersion: 'known', deletedAt: null }) });
  sync.editTurn(rule.confirmedTurnId, { version: 'known', message: '修改已确认原话' });
  await put(3, 'new-value');
  worker.tick();
  assert.equal(history(store, rule.id)[0].reason, 'consent_changed');
  assert.equal(book.chatDetail(side.id)[0].status, 'paused');
});

test('restored rules pause and pre-chat-scope backup never grants new permissions', async (t) => {
  const { config, store } = await fixture(t), book = new WakeBook(store, Date.now);
  const session = store.createSession({ kind: 'side' }), rule = authorize(book, store, config, session, weather);
  const portability = new PortabilityService(store, config);
  const archive = portability.backup(), packed = portability.download(archive.id, archive.version).bytes;
  const reopen = (bytes) => {
    const receipt = portability.restore({ archiveBase64: bytes.toString('base64'), decision: 'restore_isolated' });
    return new StateStore(join(config.dataDir, receipt.directory));
  };
  const restored = reopen(packed);
  try {
    assert.equal(new WakeBook(restored, Date.now).chatDetail(session.id)[0].status, 'paused');
    assert.equal(restored.permissions.get('weather:configured').granted, 0);
    assert.equal(history(restored, rule.id).length, 0);
  } finally { restored.close(); }
  const { 'manifest.json': _manifest, ...files } = verifyArchive(packed, 'backup').files;
  const snapshot = JSON.parse(files['data/state.json'].toString());
  snapshot.tables.permissions = snapshot.tables.permissions.filter(({ scope }) => scope !== 'weather:configured' && scope !== 'source:local-revision');
  snapshot.tables.wake_rules = [];
  files['data/state.json'] = Buffer.from(JSON.stringify(snapshot));
  const legacy = reopen(makeArchive('backup', files, {}, Date.now()));
  try {
    assert.equal(legacy.permissions.get('weather:configured').granted, 0);
    assert.equal(legacy.permissions.get('source:local-revision').granted, 0);
  } finally { legacy.close(); }
});
