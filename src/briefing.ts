import { TimedReminderService, type TimedReminder } from './timed-reminders.js';
import { randomUUID } from 'node:crypto';
import type { AppConfig } from './config.js';
import { isCalendarDate, localCalendar } from './calendar.js';
import { AppError } from './errors.js';
import { textRedactor, type Logger } from './logger.js';
import type { StateStore } from './state.js';
import type { TimetableResult, TimetableService } from './timetable.js';
import type { WeatherResult, WeatherService } from './weather.js';

export interface BriefingReminders {
  status: 'available' | 'missing'; date: string; timeZone: string; capturedAt: number;
  items: Pick<TimedReminder, 'id' | 'sessionId' | 'title' | 'dueAt' | 'version' | 'status' | 'messageId' | 'sourceTurnId'>[];
  message: string;
}
export interface MorningBriefing {
  id: string; date: string; timeZone: string; scheduledTime: string; generatedAt: number;
  status: 'ready'; delivery: 'http_only' | 'simulated_outbox'; // Historical P1 artifacts remain readable.
  sources: { timetable: TimetableResult; weather: WeatherResult; reminders?: BriefingReminders };
  missingSources: { source: 'timetable' | 'weather' | 'classroom' | 'reminders'; reason: string; message: string }[];
  message: string;
}

/** One local daily artifact, independent of model availability and of DSH conversation lifetime. */
export class MorningBriefingService {
  private timer: NodeJS.Timeout | undefined;
  private started = false;
  private stopping = false;
  private readonly pending = new Map<string, Promise<MorningBriefing>>();
  private readonly redact: (value: string) => string;

  constructor(private readonly config: Pick<AppConfig, 'briefing' | 'weather'>, readonly store: StateStore,
    private readonly timetable: Pick<TimetableService, 'forDate'>, private readonly weather: Pick<WeatherService, 'forDate'>,
    private readonly logger: Logger, secrets: readonly string[] = [], private readonly now = Date.now, private readonly reminderSource: () => TimedReminder[] = () => new TimedReminderService(store, config.briefing.timeZone, now).list()) {
    this.redact = textRedactor(secrets);
  }

  today() {
    const date = localCalendar(this.now(), this.config.briefing.timeZone).date;
    const briefing = this.store.briefing(date) ?? null;
    return { date, timeZone: this.config.briefing.timeZone, scheduledTime: this.config.briefing.time,
      status: briefing ? 'ready' as const : 'pending' as const, briefing };
  }

  get(date: string): MorningBriefing {
    if (!isCalendarDate(date)) throw new AppError('invalid_briefing_date');
    const value = this.store.briefing(date);
    if (!value) throw new AppError('briefing_not_found', 404);
    return value;
  }

  async tick(): Promise<MorningBriefing | undefined> {
    if (this.stopping) throw new AppError('service_stopping', 503);
    const at = this.now();
    const local = localCalendar(at, this.config.briefing.timeZone);
    const existing = this.store.briefing(local.date);
    if (existing) return existing;
    if (local.time < this.config.briefing.time) return undefined;
    const active = this.pending.get(local.date);
    if (active) return active;
    const task = this.generate(local.date, at);
    this.pending.set(local.date, task);
    try { return await task; } finally { this.pending.delete(local.date); }
  }

  private async generate(date: string, at: number): Promise<MorningBriefing> {
    const [timetable, weather] = await Promise.all([
      this.timetable.forDate(date).catch((): TimetableResult => ({ status: 'missing', source: 'local_synthetic_timetable',
        date, timeZone: this.config.briefing.timeZone, reason: 'file_unavailable', message: '课程与教室缺项：无法读取合成测试课表。' })),
      this.weather.forDate(date).catch((): WeatherResult => ({ status: 'missing', source: 'unavailable', date,
        location: this.config.weather.location, reason: 'provider_unavailable', message: '天气缺项：天气来源暂时不可用。' })),
    ]);
    // Read after asynchronous sources finish so cancellation/deletion during their wait is respected.
    let reminders: BriefingReminders;
    try {
      const items = this.reminderSource().filter((row) => row.status !== 'cancelled' && localCalendar(row.dueAt, this.config.briefing.timeZone).date === date)
        .sort((a,b) => a.dueAt-b.dueAt || a.id.localeCompare(b.id))
        .map(({id,sessionId,title,dueAt,version,status,messageId,sourceTurnId}) => ({id,sessionId,title,dueAt,version,status,messageId,sourceTurnId}));
      reminders = { status: 'available', date, timeZone: this.config.briefing.timeZone, capturedAt: this.now(), items,
        message: `当天提醒：${items.length ? '\n' + items.map((row) => `${localCalendar(row.dueAt, this.config.briefing.timeZone).time} ${row.title}（${row.status === 'delivered' ? '已生成站内消息' : row.status === 'paused' ? '恢复后暂停' : '待触发'}）`).join('\n') : '没有已创建的提醒。'}` };
    } catch {
      reminders = { status: 'missing', date, timeZone: this.config.briefing.timeZone, capturedAt: this.now(), items: [], message: '提醒缺项：暂时无法读取已创建的提醒。' };
    }
    const missingSources: MorningBriefing['missingSources'] = [];
    if (reminders.status === 'missing') missingSources.push({source: 'reminders', reason: 'reminders_unavailable', message: reminders.message});
    if (timetable.status === 'missing') missingSources.push({ source: 'timetable', reason: timetable.reason, message: timetable.message });
    else for (const lesson of timetable.lessons) {
      if (lesson.classroom === null) missingSources.push({ source: 'classroom', reason: 'classroom_unknown', message: `${lesson.name}的教室缺项（未提供）。` });
    }
    if (weather.status === 'missing') missingSources.push({ source: 'weather', reason: weather.reason, message: weather.message });
    const value: MorningBriefing = { id: randomUUID(), date, timeZone: this.config.briefing.timeZone,
      scheduledTime: this.config.briefing.time, generatedAt: at, status: 'ready', delivery: 'simulated_outbox',
      sources: { timetable, weather, reminders }, missingSources,
      message: `${date} 早报（合成测试演练）\n${timetable.message}\n${weather.message}\n${reminders.message}` };
    // Sanitize every string before storage/API, including data from future provider implementations.
    const clean = JSON.parse(JSON.stringify(value, (_key, item: unknown) => typeof item === 'string' ? this.redact(item) : item)) as MorningBriefing;
    const saved = this.store.saveBriefing(clean);
    if (saved.created) this.logger.info('briefing.generated', { briefingId: saved.briefing.id });
    return saved.briefing;
  }

  async start(): Promise<void> {
    if (this.started || this.stopping) throw new AppError('briefing_scheduler_unavailable', 503);
    this.started = true;
    // Catch up only today's due artifact; old dates are never replayed as fresh morning messages.
    try { await this.tick(); } catch { this.logger.error('briefing.generation_failed'); }
    this.schedule();
  }

  private schedule(): void {
    if (this.stopping) return;
    // Align to minute boundaries rather than drifting one minute after every source lookup.
    this.timer = setTimeout(() => {
      void this.tick().catch(() => this.logger.error('briefing.generation_failed')).finally(() => this.schedule());
    }, 60_000 - this.now() % 60_000);
    this.timer.unref();
  }

  async close(): Promise<void> {
    this.stopping = true;
    clearTimeout(this.timer);
    await Promise.allSettled([...this.pending.values()]);
  }
}
