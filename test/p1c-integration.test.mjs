import assert from 'node:assert/strict';
import test from 'node:test';
import { MorningBriefingService } from '../dist/briefing.js';
import { ConversationService } from '../dist/conversation.js';
import { DshHost } from '../dist/dsh-host.js';
import { createLogger } from '../dist/logger.js';
import { startServer } from '../dist/server.js';
import { TimetableService } from '../dist/timetable.js';
import { WeatherService } from '../dist/weather.js';
import { fixture, stdioAllowed, until } from './helpers.mjs';

test('real HTTP and official DSH Host answer timetable questions and expose a single missing-weather morning briefing', { timeout: 60000 }, async (t) => {
  if (!await stdioAllowed(t)) return;
  const { config, store, cleanup } = await fixture(t, { MUSE_PORT: '0', MUSE_WEATHER_PROVIDER: 'unavailable' });
  const host = new DshHost(config);
  const logger = createLogger([], () => {});
  const chat = new ConversationService(store, host, logger);
  cleanup(() => chat.close());
  const table = new TimetableService(config.timetableFile, config.briefing.timeZone);
  const briefing = new MorningBriefingService(config, store, table, new WeatherService(config.weather), logger, [], () => Date.parse('2026-11-13T00:00:00Z'));
  cleanup(() => briefing.close());
  await host.start();
  let server;
  try { server = await startServer(config, chat, briefing); }
  catch (error) {
    if (['EPERM', 'EACCES'].includes(error.code)) { t.skip('当前沙箱禁止回环监听；P1-C HTTP/DSH 课表与早报整合须在普通 Ubuntu 复测。'); return; }
    throw error;
  }
  cleanup(() => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = async (path) => { const res = await fetch(`${base}${path}`); assert.equal(res.status, 200); return res.json(); };
  const post = async (path, data, status = 200) => {
    const res = await fetch(`${base}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
    assert.equal(res.status, status); return res.json();
  };
  const session = await post('/v1/sessions', {}, 201);
  for (const [message, day] of [['今天有什么课，在哪个教室？', 'today'], ['明天有什么课，在哪个教室？', 'tomorrow']]) {
    const sent = await post(`/v1/sessions/${session.id}/messages`, { message }, 202);
    const turn = await until(async () => {
      const row = await get(`/v1/turns/${sent.id}`);
      return ['completed', 'failed', 'interrupted'].includes(row.status) && row;
    }, 30000);
    assert.equal(turn.status, 'completed');
    assert.equal(turn.reply, (await table.query(day)).message);
    assert.deepEqual(turn.operations, []);
  }
  await briefing.start();
  const first = await get('/v1/briefings/today');
  assert.equal(first.status, 'ready');
  assert.equal(first.briefing.sources.weather.status, 'missing');
  assert.match(first.briefing.message, /天气缺项/);
  assert.match(first.briefing.message, /虚构星河楼 A-103/);
  const triggered = await post('/v1/briefings/trigger', {});
  assert.equal(triggered.briefing.id, first.briefing.id);
  assert.equal((await get('/v1/briefings')).briefings.length, 1);
});
