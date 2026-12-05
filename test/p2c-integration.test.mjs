import assert from 'node:assert/strict';
import test from 'node:test';
import { DshHost } from '../dist/dsh-host.js';
import { ConversationService } from '../dist/conversation.js';
import { createLogger } from '../dist/logger.js';
import { ReminderService } from '../dist/reminders.js';
import { DeliveryWorker } from '../dist/delivery.js';
import { SimulatedDevice } from '../dist/simulated-device.js';
import { TimetableService } from '../dist/timetable.js';
import { localCalendar, addCalendarDays, weekday } from '../dist/calendar.js';
import { startServer } from '../dist/server.js';
import { fixture, stdioAllowed, until } from './helpers.mjs';

test('real HTTP and official DSH Host use confirmed CSV versions, user-approved classroom reminders and simulated reliable delivery after reconnect', { timeout: 90000 }, async (t) => {
  if (!await stdioAllowed(t)) return;
  const { config, store, cleanup } = await fixture(t, { MUSE_PORT: '0' });
  const host = new DshHost(config), chat = new ConversationService(store, host, createLogger([], () => {})); cleanup(() => chat.close());
  const reminders = new ReminderService(store, config.briefing.timeZone);
  const timetable = new TimetableService(config.timetableFile, config.briefing.timeZone, [], reminders.imports);
  const worker = new DeliveryWorker(store.delivery); cleanup(() => worker.close());
  await host.start(); let server;
  try { server = await startServer(config, chat, undefined, timetable, undefined, reminders, worker); }
  catch (error) { if (['EPERM','EACCES'].includes(error.code)) { t.skip('当前沙箱禁止回环监听；P2-C 真实 HTTP/DSH/模拟设备整合须在普通 Ubuntu 复测。'); return; } throw error; }
  cleanup(() => { server.closeAllConnections(); return new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const http = async (path, value, status = 200) => { const response = await fetch(`${base}${path}`, value === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value) }); assert.equal(response.status, status); return response.json(); };
  const session = await http('/v1/sessions', { kind: 'side', title: '虚构校园提醒' }, 201);
  const date = localCalendar(Date.now(), config.briefing.timeZone).date, day = weekday(date), monday = addCalendarDays(date, 1 - day);
  const preview = await http('/v1/timetable/imports/preview', { filename: '合成.csv', content: `课程编号,课程,星期,周次,节次,开始,结束,教学楼,教室\nfiction-all,虚构全天实验,${day},1-4,1,00:00,23:59,虚构星河楼,A-103\n`, metadata: { synthetic: true, label: '虚构校园', termStart: monday, weekCount: 4, validFrom: monday, validUntil: addCalendarDays(monday, 27) } }, 201);
  await http(`/v1/timetable/imports/${preview.id}/confirm`, { sessionId: session.id, version: preview.version, decision: 'confirm' });
  const send = async (text) => { const sent = await http(`/v1/sessions/${session.id}/messages`, { message: text }, 202); const result = await until(async () => { const row = await http(`/v1/turns/${sent.id}`); return ['completed','failed','interrupted'].includes(row.status) && row; }, 30000); assert.equal(result.status, 'completed'); return result; };
  assert.match((await send('今天有什么课，在哪个教室？')).reply, /A-103/);
  await send('/remind 虚构星河楼'); assert.equal(reminders.reminders().length, 0);
  await send('/remind agree'); assert.equal(reminders.reminders().length, 1);
  await host.close(); assert.match((await send('/remind list')).reply, /虚构星河楼/);
  const device = new SimulatedDevice(); device.cache(await http('/v1/device/rules?deviceId=sim-integration'));
  const arrival = device.arrive('虚构星河楼', Date.now()); assert.equal(arrival.length, 1);
  assert.equal((await http('/v1/device/events', arrival[0].event)).duplicate, false);
  assert.equal((await http('/v1/device/events', arrival[0].event)).duplicate, true);
  await worker.tick(); const rows = (await http('/v1/deliveries')).deliveries;
  assert.equal(rows.length, 1); assert.equal(rows[0].status, 'accepted'); assert.equal(rows[0].message.sessionId, session.id);
  const inbox = (await http('/v1/device/inbox?deviceId=sim-integration')).inbox;
  device.receive(inbox); assert.equal(device.state.notifications.length, 1);
  await http(`/v1/deliveries/${rows[0].id}/ack`, { deviceId: 'sim-integration', decision: 'device_confirmed' });
  assert.equal((await http('/v1/deliveries')).deliveries[0].status, 'device_confirmed');
});
