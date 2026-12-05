import type { QuietSettings, NotificationMode } from './delivery.js';
import type { Lesson } from './timetable.js';

export interface ReminderConditions { building: string; condition: 'next_class' | 'all_today'; courseIds: string[] }
export interface ClassroomReminder extends ReminderConditions {
  id: string; sessionId: string; version: string; enabled: boolean; confirmedAt: number; consentTurnId: string | null; proposalId: string;
}
export interface RuleBundle {
  id: string; synthetic: true; deviceId: string; date: string; timeZone: string; downloadedAt: number;
  status: 'ready' | 'missing'; message: string;
  timetable: { version: string; label: string; validFrom: string; validUntil: string } | null;
  lessons: Lesson[]; reminders: ClassroomReminder[]; quiet: QuietSettings;
}
export interface ArrivalEvent { id: string; bundleId: string; deviceId: string; reminderId: string; lessonId: string; occurredAt: number }
export interface LocalArrival { event: ArrivalEvent; text: string; mode: NotificationMode; expiryTime: string; sessionId: string }

export function ruleCalendar(at: number, timeZone: string): { date: string; time: string } {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone, calendar: 'gregory', numberingSystem: 'latn', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(at);
  const part = (name: Intl.DateTimeFormatPartTypes) => parts.find((item) => item.type === name)!.value;
  return { date: `${part('year')}-${part('month')}-${part('day')}`, time: `${part('hour')}:${part('minute')}` };
}
export function quietMode(settings: QuietSettings, time: string): NotificationMode {
  if (!settings.enabled || !settings.start || !settings.end) return 'notify';
  return (settings.start < settings.end ? time >= settings.start && time < settings.end : time >= settings.start || time < settings.end) ? 'in_app' : 'notify';
}

/** Pure device rule evaluation: no model, server, GPS, network, account or platform API. */
export function evaluateArrivals(bundle: RuleBundle, building: string, at: number): LocalArrival[] {
  const local = ruleCalendar(at, bundle.timeZone);
  if (bundle.status !== 'ready' || !bundle.timetable || local.date !== bundle.date || at < bundle.downloadedAt) return [];
  const result: LocalArrival[] = [];
  for (const rule of bundle.reminders.filter((row) => row.enabled && row.building === building)) {
    const candidates = bundle.lessons.filter((lesson) => lesson.building === building && lesson.end > local.time && (!rule.courseIds.length || rule.courseIds.includes(lesson.id)));
    for (const lesson of rule.condition === 'next_class' ? candidates.slice(0, 1) : candidates) {
      const event: ArrivalEvent = { id: `arrival:${bundle.deviceId}:${rule.id}:${rule.version}:${bundle.timetable.version}:${bundle.date}:${lesson.id}`,
        bundleId: bundle.id, deviceId: bundle.deviceId, reminderId: rule.id, lessonId: lesson.id, occurredAt: at };
      result.push({ event, sessionId: rule.sessionId, mode: quietMode(bundle.quiet, local.time), expiryTime: lesson.end,
        text: `已到${building}。${lesson.start}–${lesson.end} ${lesson.name}，${lesson.classroom ? `教室：${lesson.classroom}` : '教室缺项（已校对课表未提供，请另行核对）'}。\n来源：已校对合成课表「${bundle.timetable.label}」，${bundle.date}，版本 ${bundle.timetable.version}。` });
    }
  }
  return result;
}
