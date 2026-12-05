import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fixture, stdioAllowed, until } from './helpers.mjs';
import { WakeBook, CHAT_WAKE_FILE } from '../dist/wake.js';
import { WakeSourceWorker } from '../dist/wake-source.js';
import { DshHost } from '../dist/dsh-host.js';
import { ConversationService } from '../dist/conversation.js';
import { createLogger } from '../dist/logger.js';
import { startServer } from '../dist/server.js';
import { localCalendar } from '../dist/calendar.js';

async function wakeJournal(config, occurrenceId) {
  const root = join(config.dshHome, 'sessions');
  for (const project of await readdir(root, { withFileTypes: true })) {
    if (!project.isDirectory()) continue;
    const path = join(root, project.name, `auto-wake-${occurrenceId}`);
    let files;
    try { files = await readdir(path); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    const journal = files.find((name) => name.endsWith('.jsonl'));
    if (journal) return readFile(join(path, journal), 'utf8');
  }
  assert.fail('expected the Host journal for the approved occurrence');
}

async function journey(t, automation = true) {
  const { config, store, cleanup } = await fixture(t, { MUSE_PORT: '0', MUSE_WAKE_FILE: 'registered.json' });
  const host = new DshHost(config, undefined, automation), chat = new ConversationService(store, host, createLogger([], () => {}));
  const worker = new WakeSourceWorker(store, config, Date.now, host);
  const book = new WakeBook(store, Date.now);
  cleanup(() => chat.close());
  cleanup(() => worker.close());
  const server = await startServer(config, chat);
  cleanup(async () => { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); });
  const request = async (path, body) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {});
    return { status: response.status, data: await response.json() };
  };
  const primary = chat.createSession({ kind: 'side', title: '已登记对话' }), other = chat.createSession({ kind: 'side', title: '另一个对话' });
  const send = async (session, text) => {
    const created = await request(`/v1/sessions/${session.id}/messages`, { message: text });
    assert.equal(created.status, 202, JSON.stringify(created.data));
    await chat.settled();
    return chat.turn(created.data.id);
  };
  const approve = async (session, text) => {
    assert.match((await send(session, text)).reply, /尚未启用/);
    const rule = book.chatDetail(session.id).at(-1);
    const consent = await send(session, `/wake confirm ${rule.id} ${rule.version}`);
    assert.match(consent.reply, /已启用/);
    return { ...book.chatDetail(session.id).at(-1), consentId: consent.id };
  };
  const dir = join(config.dataDir, 'wake-sources'), file = join(dir, config.wake.fileName);
  await mkdir(dir, { recursive: true });
  const put = async (revision, value) => { await writeFile(file, JSON.stringify({ revision, value })); worker.tick(); };
  const hitFor = (ruleId) => store.db.prepare('SELECT * FROM wake_occurrences WHERE ruleId=? ORDER BY rowid DESC LIMIT 1').get(ruleId);
  const receipt = (ruleId) => until(() => store.delivery.records(primary.id).find((item) => item.message.wake?.ruleId === ruleId), 15000);
  return { config, store, host, chat, worker, book, primary, other, request, send, approve, put, hitFor, receipt, cleanup };
}

test('actual DSH Host finishes approved weather and a registered file change in the original chat with isolated input', { timeout: 90000 }, async (t) => {
  if (!await stdioAllowed(t)) return;
  const f = await journey(t);
  await f.send(f.primary, '本会话私有标记-A1092');
  await f.send(f.other, '/remember 其他会话标记：秘密-OTHER-9982');
  const timezone = 'UTC', local = localCalendar(Date.now(), timezone);
  const currentMinutes = Number(local.time.slice(0, 2)) * 60 + Number(local.time.slice(3, 5));
  // Pick an already passed daily slot in a zone where there is still a large live window.
  const zone = currentMinutes >= 120 && currentMinutes < 1320 ? timezone : 'Asia/Shanghai';
  const place = localCalendar(Date.now(), zone);
  const rule = await f.approve(f.primary, `/wake daily 00:01 ${zone} 示例城市 23:59`);
  const due = new Date(Date.now() - 60_000).toISOString();
  f.store.db.prepare("UPDATE wake_rules SET payload=json_set(payload,'$.nextDueAt',?) WHERE id=?").run(due, rule.id);
  f.worker.tick();
  const weather = await f.receipt(rule.id);
  assert.match(weather.message.text, /18–25°C.*合成/);
  assert.match(weather.message.text, new RegExp(place.date));
  assert.equal(weather.message.wake.confirmedTurnId, rule.consentId);
  assert.equal(f.store.delivery.records(f.other.id).length, 0);
  await f.host.close();
  const file = await f.approve(f.primary, '/wake file');
  await f.put(1, 'baseline');
  await f.put(2, 'baseline');
  assert.equal(f.hitFor(file.id), undefined);
  await f.put(3, 'private-input-098712');
  await f.put(3, 'private-input-098712');
  const observed = await f.receipt(file.id);
  assert.equal(observed.message.wake.revision, 3);
  assert.equal(observed.message.wake.source, CHAT_WAKE_FILE);
  assert.equal(observed.message.sessionId, f.primary.id);
  assert.equal(f.store.delivery.records(f.primary.id).filter((v) => v.message.wake?.ruleId === file.id).length, 1);
  for (const delivered of [weather, observed]) {
    const { occurrenceId } = delivered.message.wake;
    const log = await wakeJournal(f.config, occurrenceId);
    for (const forbidden of ['A1092', 'OTHER-9982', 'private-input-098712', 'MUSE 当前有效记忆']) assert.ok(!log.includes(forbidden), forbidden);
    assert.ok(log.includes('muse-wake'));
    assert.ok(log.includes('muse_wake_read'));
    assert.equal((log.match(/"type":"tool\/call"/g) || []).length, 1);
  }
});

test('non-automated Host does not consume work; journal alone repairs a lost publication without repeating its read', { timeout: 90000 }, async (t) => {
  if (!await stdioAllowed(t)) return;
  const f = await journey(t, false);
  const rule = await f.approve(f.primary, '/wake file');
  await f.put(1, 'baseline'); await f.put(2, 'changed');
  assert.equal(f.hitFor(rule.id).status, 'pending');
  assert.equal(f.book.claimChat(f.config), true);
  assert.throws(() => f.chat.send(f.primary.id, '同一对话并发请求'), { code: 'session_busy' });
  assert.equal((await f.send(f.other, '其他会话仍可交流')).status, 'completed');
  assert.equal(f.hitFor(rule.id).status, 'dispatching');
  assert.equal(f.book.execution(f.hitFor(rule.id).id).phase, 'armed');
  await f.host.close();
  const consumer = new DshHost(f.config, undefined, true);
  f.cleanup(() => consumer.close());
  await consumer.start();
  const hit = await until(() => { const item = f.hitFor(rule.id); return item.status === 'completed' && item; }, 15000);
  assert.equal(f.book.execution(hit.id).phase, 'read');
  const saved = f.store.delivery.records(f.primary.id)[0];
  await consumer.close();
  // Model a crash after the DSH log flushed but before the application saw its final transaction.
  f.store.db.prepare("UPDATE wake_occurrences SET status='received' WHERE id=?").run(hit.id);
  await consumer.start();
  const after = await until(() => { const item = f.hitFor(rule.id); return item.status === 'completed' && item; }, 15000);
  assert.equal(after.id, hit.id);
  assert.deepEqual(f.store.delivery.records(f.primary.id).map(({ message }) => message.id), [saved.message.id]);
  const log = await wakeJournal(f.config, hit.id);
  assert.equal((log.match(/"type":"tool\/call"/g) || []).length, 1);
});
