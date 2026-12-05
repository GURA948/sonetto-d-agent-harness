import { ConversationService } from '../dist/conversation.js';
import { TimetableImportService } from '../dist/timetable-import.js';
import { TimetableService } from '../dist/timetable.js';
import { ReminderService } from '../dist/reminders.js';
import { DeliveryWorker, SimulatedChannel } from '../dist/delivery.js';
import { MorningBriefingService } from '../dist/briefing.js';
import { WeatherService } from '../dist/weather.js';
import { apiHandler } from '../dist/server.js';
import { createLogger } from '../dist/logger.js';
import { fixture } from './helpers.mjs';
import { success } from './p2b-helpers.mjs';

export const CAMPUS_NOW = Date.parse('2026-11-13T00:00:00Z');
export const CSV = '课程编号,课程,星期,周次,节次,开始,结束,教学楼,教室\r\nfiction-a,"虚构纸桥,设计",5,1-4,1-2,08:00,09:40,虚构星河楼,A-103\r\nfiction-b,虚构色彩实验,5,1;3,3-4,10:00,11:40,虚构星河楼,\r\n';
export function csvInput(patch = {}) {
  return { filename: '合成课表.csv', content: CSV, metadata: { synthetic: true, label: '虚构校园课表', termStart: '2026-11-09', weekCount: 4, validFrom: '2026-11-09', validUntil: '2026-12-06' }, ...patch };
}
export function confirmTable(imports, sessionId, patch = {}) {
  const preview = imports.preview(csvInput(patch));
  return imports.confirm(preview.id, { sessionId, version: preview.version, decision: 'confirm' });
}
export function enableReminder(reminders, sessionId, patch = {}) {
  const proposal = reminders.propose({ sessionId, building: '虚构星河楼', condition: 'next_class', courseIds: [], requestKey: 'fixture-reminder', ...patch });
  return reminders.agree(proposal.id, { sessionId, version: proposal.version, decision: 'agree' });
}
export async function campusFixture(t, extra = {}, secrets = []) {
  let at = CAMPUS_NOW;
  const now = () => at;
  const base = await fixture(t, extra, now);
  const logger = createLogger(secrets, () => {});
  const chat = new ConversationService(base.store, { close: async () => {}, run: async (id) => success(id, '合成演练回复') }, logger, secrets);
  const imports = new TimetableImportService(base.store, secrets, now);
  const reminders = new ReminderService(base.store, base.config.briefing.timeZone, secrets, now);
  const table = new TimetableService(base.config.timetableFile, base.config.briefing.timeZone, secrets, imports);
  const timetable = { query: (day) => table.query(day, now()), forDate: (date) => table.forDate(date) };
  const briefings = new MorningBriefingService(base.config, base.store, table, new WeatherService(base.config.weather), logger, secrets, now);
  const worker = new DeliveryWorker(base.store.delivery, new SimulatedChannel(base.store.delivery, now), now);
  base.cleanup(() => chat.close()); base.cleanup(() => briefings.close()); base.cleanup(() => worker.close());
  return { ...base, chat, imports, reminders, timetable, briefings, worker, now, setNow: (value) => { at = value; },
    api: apiHandler(base.config, chat, briefings, timetable, undefined, reminders, worker) };
}
