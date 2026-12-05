import { parseLocalCalendar } from '@deepseek-ai/dsh-util-time';

/** Dates are calendar labels, never UTC instants masquerading as local days. */
export function isCalendarDate(value: unknown): value is string {
  return typeof value === 'string' && parseLocalCalendar(value, '00:00:00').kind === 'accepted';
}

export function isClockTime(value: unknown): value is string {
  return typeof value === 'string' && /^\d{2}:\d{2}$/.test(value)
    && parseLocalCalendar('2000-01-01', `${value}:00`).kind === 'accepted';
}

export function localCalendar(at: number, timeZone: string): { date: string; time: string } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone, calendar: 'gregory', numberingSystem: 'latn', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(at);
  const part = (key: Intl.DateTimeFormatPartTypes) => parts.find((item) => item.type === key)!.value;
  return { date: `${part('year').padStart(4, '0')}-${part('month')}-${part('day')}`, time: `${part('hour')}:${part('minute')}` };
}

/** UTC is used only as a Gregorian ordinal for arithmetic on validated date labels. */
export function calendarDay(date: string): number {
  if (!isCalendarDate(date)) throw new Error('invalid_calendar_date');
  return Date.parse(`${date}T00:00:00.000Z`) / 86_400_000;
}

export function addCalendarDays(date: string, days: number): string {
  const result = new Date((calendarDay(date) + days) * 86_400_000).toISOString().slice(0, 10);
  if (!isCalendarDate(result)) throw new Error('invalid_calendar_date');
  return result;
}

export function weekday(date: string): number {
  return new Date(calendarDay(date) * 86_400_000).getUTCDay() || 7;
}
