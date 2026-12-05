import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import test from 'node:test';
import { StateStore } from '../dist/state.js';
import { DeliveryWorker, SimulatedChannel } from '../dist/delivery.js';
import { SimulatedDevice } from '../dist/simulated-device.js';
import { quietMode } from '../dist/reminder-rules.js';
import { fixture, request, stdioAllowed } from './helpers.mjs';
import { campusFixture, CAMPUS_NOW, confirmTable, enableReminder } from './p2c-helpers.mjs';

function queue(f, stableKey = 'synthetic-message', kind = 'arrival') {
  const session = f.store.createSession({ kind: 'main' });
  return f.store.delivery.enqueue({ stableKey, sessionId: session.id, kind, title: '合成消息', text: '虚构教室 A-103', date: '2026-11-13', timeZone: 'Asia/Shanghai', expiryTime: '23:59' });
}

test('message plus outbox commit atomically, stable keys dedup and conflicting reuse is rejected', async (t) => {
  const f = await campusFixture(t);
  const message = queue(f), again = queue(f);
  assert.equal(again.id, message.id); assert.equal(f.store.delivery.records().length, 1);
  assert.throws(() => f.store.delivery.enqueue({ stableKey: 'synthetic-message', sessionId: message.sessionId, kind: 'arrival', title: 'changed', text: message.text,
    date: message.date, timeZone: message.timeZone, expiryTime: message.expiryTime }), /delivery_key_conflict/);
  f.store.db.exec("CREATE TRIGGER fail_outbox BEFORE INSERT ON delivery_outbox BEGIN SELECT RAISE(ABORT,'synthetic disk failure'); END;");
  assert.throws(() => queue(f, 'rolled-back'));
  assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM delivery_messages').get().n, 1);
});

test('worker acceptance, device confirmation and user read are distinct durable monotonic evidence; repeated channel delivery never redisplays', async (t) => {
  const f = await campusFixture(t); queue(f);
  const before = f.store.delivery.records()[0]; assert.equal(before.status, 'pending');
  assert.equal((await request(f.api, 'POST', `/v1/deliveries/${before.id}/ack`, { deviceId: before.deviceId, decision: 'device_confirmed' })).status, 409);
  await Promise.all([f.worker.tick(), f.worker.tick()]);
  let row = f.store.delivery.records()[0]; assert.equal(row.status, 'accepted'); assert.equal(row.attempts, 1); assert.equal(row.confirmedAt, null); assert.equal(row.readAt, null);
  f.setNow(CAMPUS_NOW + 30000); await f.worker.tick();
  row = f.store.delivery.records()[0]; assert.equal(row.attempts, 2); assert.equal(f.store.delivery.inbox(row.deviceId).length, 1);
  const device = new SimulatedDevice(); const ids = device.receive(f.store.delivery.inbox(row.deviceId)); device.receive(f.store.delivery.inbox(row.deviceId));
  assert.equal(device.state.notifications.length, 1);
  f.store.delivery.acknowledge(ids[0], { deviceId: row.deviceId, decision: 'device_confirmed' });
  row = f.store.delivery.records()[0]; assert.equal(row.status, 'device_confirmed'); assert.equal(row.readAt, null);
  f.store.delivery.acknowledge(row.id, { deviceId: row.deviceId, decision: 'read' });
  f.store.delivery.acknowledge(row.id, { deviceId: row.deviceId, decision: 'device_confirmed' });
  row = f.store.delivery.records()[0]; assert.equal(row.status, 'read'); assert.notEqual(row.readAt, null);
  assert.throws(() => f.store.delivery.acknowledge(row.id, { deviceId: 'sim-wrong-device', decision: 'read' }));
  f.setNow(CAMPUS_NOW + 90000); await f.worker.tick(); assert.equal(f.store.delivery.records()[0].attempts, 2);
});

test('failed attempts retry after backoff with the same stable delivery ID, and a channel receipt lost before bookkeeping is deduped on restart', async (t) => {
  const f = await campusFixture(t); queue(f);
  const channel = new SimulatedChannel(f.store.delivery, f.now); let failures = 0;
  const lost = new DeliveryWorker(f.store.delivery, { async send(...args) { await channel.send(...args); ++failures; throw new Error('synthetic channel secret must never enter records'); } }, f.now);
  f.cleanup(() => lost.close()); await lost.tick();
  const first = f.store.delivery.records()[0]; assert.equal(first.status, 'pending'); assert.equal(first.history[0].status, 'failed');
  assert.equal(first.nextAttemptAt, CAMPUS_NOW + 1000); assert.equal(f.store.delivery.inbox(first.deviceId).length, 1);
  await lost.tick(); assert.equal(failures, 1);
  const reopened = new StateStore(f.config.dataDir, f.now); f.cleanup(() => reopened.close());
  const worker = new DeliveryWorker(reopened.delivery, new SimulatedChannel(reopened.delivery, f.now), f.now); f.cleanup(() => worker.close());
  f.setNow(CAMPUS_NOW + 1000); reopened.delivery.recover(); await worker.tick();
  const recovered = reopened.delivery.records()[0]; assert.equal(recovered.id, first.id); assert.equal(recovered.status, 'accepted'); assert.equal(recovered.attempts, 2);
  assert.equal(reopened.delivery.inbox(first.deviceId).length, 1);
  assert.equal(JSON.stringify(reopened.delivery.records()).includes('synthetic channel secret'), false);
});

test('the same stable message can target two simulated devices with independent receipts and no duplicate per-device record', async (t) => {
  const f = await campusFixture(t); const message = queue(f);
  const { id, createdAt, ...payload } = message;
  assert.equal(f.store.delivery.enqueue(payload, 'sim-second').id, id);
  f.store.delivery.enqueue(payload, 'sim-second');
  assert.equal(f.store.delivery.records().length, 2); await f.worker.tick();
  const first = f.store.delivery.records().find((row) => row.deviceId === 'sim-classroom');
  const second = f.store.delivery.records().find((row) => row.deviceId === 'sim-second');
  f.store.delivery.acknowledge(first.id, { deviceId: first.deviceId, decision: 'read' });
  assert.equal(f.store.delivery.record(second.id).status, 'accepted');
});

test('expired leases recover a started attempt and fence late channel results; an acknowledgement arriving first never downgrades', async (t) => {
  const f = await campusFixture(t); queue(f);
  let resolveOld, started;
  const ready = new Promise((resolve) => { started = resolve; });
  const old = new DeliveryWorker(f.store.delivery, { send() { started(); return new Promise((resolve) => { resolveOld = resolve; }); } }, f.now);
  f.cleanup(() => old.close()); const inflight = old.tick(); await ready;
  assert.equal(f.store.delivery.records()[0].status, 'attempting');
  f.setNow(CAMPUS_NOW + 15001);
  const channel = new SimulatedChannel(f.store.delivery, f.now);
  const newer = new DeliveryWorker(f.store.delivery, { async send(row, message, mode, signal) {
    const result = await channel.send(row, message, mode, signal);
    f.store.delivery.acknowledge(row.id, { deviceId: row.deviceId, decision: 'read' }); return result;
  } }, f.now); f.cleanup(() => newer.close());
  await newer.tick(); resolveOld({ status: 'accepted' }); await inflight;
  const row = f.store.delivery.records()[0]; assert.equal(row.status, 'read'); assert.equal(row.attempts, 2);
  assert.equal(row.history[0].status, 'interrupted'); assert.equal(row.history[1].status, 'accepted'); assert.notEqual(row.acceptedAt, null);
});

test('quiet is opt-in, supports cross-midnight and timezone boundaries, preserves messages and leaves subscribed briefings audible', async (t) => {
  const f = await campusFixture(t); const session = f.chat.createSession({});
  assert.equal(f.store.delivery.quiet().enabled, false);
  const version = f.store.delivery.quiet().version;
  const quiet = f.store.delivery.setQuiet({ sessionId: session.id, version, decision: 'confirm', enabled: true, start: '22:00', end: '09:00' });
  for (const time of ['22:00','23:59','00:00','08:59']) assert.equal(quietMode(quiet, time), 'in_app');
  assert.equal(quietMode(quiet, '09:00'), 'notify');
  assert.throws(() => f.store.delivery.setQuiet({ sessionId: session.id, version, decision: 'confirm', enabled: false }), /quiet_stale_or_unconfirmed/);
  queue(f); queue(f, 'briefing-quiet-exception', 'briefing');
  await f.worker.tick();
  const rows = f.store.delivery.records();
  assert.equal(rows.find((row) => row.message.kind === 'arrival').mode, 'in_app');
  assert.equal(rows.find((row) => row.message.kind === 'briefing').mode, 'notify');
  assert.equal(f.store.delivery.inbox('sim-classroom').length, 2);
  confirmTable(f.imports, session.id); enableReminder(f.reminders, session.id);
  const device = new SimulatedDevice(); device.cache(f.reminders.rules('sim-classroom'));
  assert.equal(device.arrive('虚构星河楼', CAMPUS_NOW)[0].mode, 'in_app');
  const invalid = { sessionId: session.id, version: quiet.version, decision: 'confirm', enabled: true, start: '12:00', end: '12:00' };
  assert.throws(() => f.store.delivery.setQuiet(invalid), /invalid_quiet_hours/);
});

test('late content stays readable in history but expires without a fresh channel alert; morning artifact and outbox share one commit', async (t) => {
  const f = await campusFixture(t); const session = f.chat.createSession({}); confirmTable(f.imports, session.id);
  f.store.db.exec("CREATE TRIGGER fail_briefing_outbox BEFORE INSERT ON delivery_outbox BEGIN SELECT RAISE(ABORT,'synthetic failure'); END;");
  await assert.rejects(f.briefings.tick()); assert.equal(f.store.briefings().length, 0);
  f.store.db.exec('DROP TRIGGER fail_briefing_outbox');
  const briefing = await f.briefings.tick(); await f.briefings.tick();
  assert.equal(f.store.delivery.records().length, 1); assert.equal(f.store.delivery.records()[0].message.stableKey, `briefing:${briefing.date}`);
  f.setNow(CAMPUS_NOW + 86400000); await f.worker.tick();
  assert.equal(f.store.delivery.records()[0].status, 'expired'); assert.equal(f.store.delivery.records()[0].attempts, 0);
  assert.equal(f.store.delivery.inbox('sim-classroom').length, 0); assert.match(f.store.delivery.records()[0].message.text, /早报/);
});

test('shutdown aborts a stalled channel, retains a retryable attempt and never makes up acceptance evidence', async (t) => {
  const f = await campusFixture(t); queue(f);
  let began; const started = new Promise((resolve) => { began = resolve; });
  const worker = new DeliveryWorker(f.store.delivery, { send() { began(); return new Promise(() => {}); } }, f.now);
  const active = worker.tick(); await started; await worker.close(); await active;
  const row = f.store.delivery.records()[0]; assert.equal(row.status, 'pending'); assert.equal(row.acceptedAt, null);
  assert.equal(row.history[0].status, 'failed'); assert.equal(f.store.delivery.inbox(row.deviceId).length, 0);
});

test('silent delivery uses the message timezone and deletion cancels all pending work beyond the presentation limit', async (t) => {
  const f = await campusFixture(t); f.chat.createSession({}); const side = f.chat.createSession({ kind: 'side' });
  f.store.delivery.setQuiet({ sessionId: side.id, version: f.store.delivery.quiet().version, decision: 'confirm', enabled: true, start: '07:30', end: '08:30' });
  const message = queue(f, 'zone-sample'); await f.worker.tick();
  assert.equal(f.store.delivery.records()[0].mode, 'in_app');
  assert.equal(new Date(CAMPUS_NOW).getUTCHours(), 0, 'UTC midnight would fall outside these quiet hours');
  for (let i = 0; i < 205; i++) f.store.delivery.enqueue({ stableKey: `side-message-${i}`, sessionId: side.id, kind: 'arrival', title: '虚构队列', text: '合成内容', date: message.date, timeZone: message.timeZone, expiryTime: message.expiryTime });
  const plan = f.store.life.deletionPlan(side.id); assert.equal(plan.deliveries.length, 205);
  f.store.life.deleteSession(side.id, plan.version, 'delete_and_cancel');
  assert.equal(f.store.db.prepare("SELECT count(*) AS n FROM delivery_outbox o JOIN delivery_messages m ON m.id=o.messageId WHERE m.sessionId=? AND o.status='cancelled'").get(side.id).n, 205);
});

test('real process crash between simulated channel acceptance and bookkeeping recovers the identical durable delivery without a duplicate inbox entry', async (t) => {
  if (!await stdioAllowed(t)) return;
  const f = await fixture(t);
  const module = new URL('../dist/state.js', import.meta.url).href, delivery = new URL('../dist/delivery.js', import.meta.url).href;
  const code = `import {StateStore} from ${JSON.stringify(module)}; import {DeliveryWorker,SimulatedChannel} from ${JSON.stringify(delivery)};
    const at=${CAMPUS_NOW}, now=()=>at; const store=new StateStore(${JSON.stringify(f.config.dataDir)},now);
    const session=store.createSession({kind:'main'}); store.delivery.enqueue({stableKey:'crash',sessionId:session.id,kind:'arrival',title:'合成崩溃测试',text:'虚构教室',date:'2026-11-13',timeZone:'Asia/Shanghai',expiryTime:'23:59'});
    const channel=new SimulatedChannel(store.delivery,now); const worker=new DeliveryWorker(store.delivery,{async send(...args){await channel.send(...args);process.exit(19)}},now); await worker.tick();`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', code], { env: {}, stdio: ['ignore','pipe','pipe'] });
  const exit = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
  assert.equal(exit, 19);
  const store = new StateStore(f.config.dataDir, () => CAMPUS_NOW); f.cleanup(() => store.close());
  assert.equal(store.delivery.records()[0].status, 'attempting');
  const worker = new DeliveryWorker(store.delivery, new SimulatedChannel(store.delivery, () => CAMPUS_NOW), () => CAMPUS_NOW); f.cleanup(() => worker.close());
  await worker.start();
  assert.equal(store.delivery.records()[0].status, 'accepted'); assert.equal(store.delivery.records()[0].attempts, 2);
  assert.equal(store.delivery.inbox('sim-classroom').length, 1);
});
