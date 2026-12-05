import { randomUUID } from 'node:crypto';
import type { StateStore } from './state.js';
import { AppError } from './errors.js';
import { addCalendarDays, calendarDay, isCalendarDate, isClockTime, weekday } from './calendar.js';
import { shortText } from './life-state.js';
import { textRedactor } from './logger.js';
import { csvRows, CsvError } from './csv.js';

export const CSV_COLUMNS = ['课程编号', '课程', '星期', '周次', '节次', '开始', '结束', '教学楼', '教室'] as const;
export interface ImportedCourse {
  row: number; id: string; name: string; weekday: number; weeks: number[]; periods: number[];
  start: string; end: string; building: string; classroom: string | null;
}
export interface ImportMetadata {
  synthetic: true; label: string; termStart: string; weekCount: number; validFrom: string; validUntil: string;
}
export interface ImportPreview {
  id: string; version: string; baseVersion: string | null; filename: string; metadata: ImportMetadata;
  rows: ImportedCourse[]; errors: { row: number; column: string; message: string }[];
  warnings: { row: number; message: string }[]; canConfirm: boolean; createdAt: number;
  confirmedAt: number | null; confirmedSessionId: string | null;
}

export function strictFields(value: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some((key) => !allowed.includes(key))) throw new AppError('invalid_campus_input');
  return value as Record<string, unknown>;
}

function sequence(value: string, max: number, contiguous = false): number[] {
  if (!/^\d+(?:-\d+)?(?:;\d+(?:-\d+)?)*$/.test(value)) throw new Error();
  const result: number[] = [];
  for (const part of value.split(';')) {
    const [from, until = from] = part.split('-').map(Number) as [number, number?];
    if (from < 1 || until < from || until > max) throw new Error();
    for (let number = from; number <= until; ++number) result.push(number);
  }
  if (result.some((item, index) => index > 0 && (item <= result[index - 1]! || (contiguous && item !== result[index - 1]! + 1)))) throw new Error();
  return result;
}

/** CSV is data only. All raw text is discarded after bounded parsing; no path is opened by a model. */
export class TimetableImportService {
  private readonly redact: (value: string) => string;
  constructor(readonly store: StateStore, secrets: readonly string[] = [], private readonly now = Date.now) { this.redact = (value) => store.life.protectedText(textRedactor(secrets)(value)); }
  currentVersion(): string | null { return (this.store.db.prepare('SELECT version FROM timetable_current WHERE singleton=1').get() as { version: string | null }).version; }
  current(): ImportPreview | undefined {
    const version = this.currentVersion();
    const row = version ? this.store.db.prepare('SELECT id FROM timetable_imports WHERE version=? AND confirmedAt IS NOT NULL').get(version) as { id: string } | undefined : undefined;
    return row ? this.get(row.id) : undefined;
  }
  get(id: string): ImportPreview {
    const row = this.store.db.prepare('SELECT * FROM timetable_imports WHERE id=?').get(id) as { preview: string; confirmedAt: number | null; confirmedSessionId: string | null } | undefined;
    if (!row) throw new AppError('import_not_found', 404);
    return { ...JSON.parse(row.preview) as ImportPreview, confirmedAt: row.confirmedAt, confirmedSessionId: row.confirmedSessionId };
  }
  versions() {
    return { currentVersion: this.currentVersion(), versions: (this.store.db.prepare('SELECT id FROM timetable_imports WHERE confirmedAt IS NOT NULL ORDER BY confirmedAt DESC,rowid DESC LIMIT 50').all() as { id: string }[])
      .map(({ id }) => { const row = this.get(id); return { id, version: row.version, filename: row.filename, metadata: row.metadata, confirmedAt: row.confirmedAt, confirmedSessionId: row.confirmedSessionId, courseCount: row.rows.length }; }) };
  }
  preview(raw: unknown): ImportPreview {
    const input = strictFields(raw, ['filename', 'content', 'metadata']);
    const filename = this.redact(shortText(input.filename, 120));
    if (!/\.csv$/i.test(filename) || /[/\\]/.test(filename)) throw new AppError('csv_file_required');
    if (typeof input.content !== 'string' || Buffer.byteLength(input.content) > 196_608 || input.content.includes('\0')) throw new AppError('invalid_csv_size');
    const meta = strictFields(input.metadata, ['synthetic', 'label', 'termStart', 'weekCount', 'validFrom', 'validUntil']);
    if (meta.synthetic !== true) throw new AppError('synthetic_data_required');
    if (!isCalendarDate(meta.termStart) || weekday(meta.termStart) !== 1 || !Number.isSafeInteger(meta.weekCount)
      || (meta.weekCount as number) < 1 || (meta.weekCount as number) > 53
      || !isCalendarDate(meta.validFrom) || !isCalendarDate(meta.validUntil)
      || meta.validFrom < meta.termStart || meta.validUntil < meta.validFrom
      || meta.validUntil > addCalendarDays(meta.termStart, (meta.weekCount as number) * 7 - 1)) throw new AppError('invalid_import_dates');
    const metadata: ImportMetadata = { synthetic: true, label: this.redact(shortText(meta.label, 120)), termStart: meta.termStart,
      weekCount: meta.weekCount as number, validFrom: meta.validFrom, validUntil: meta.validUntil };
    const result: ImportPreview = { id: randomUUID(), version: randomUUID(), baseVersion: this.currentVersion(), filename, metadata,
      rows: [], errors: [], warnings: [], canConfirm: false, createdAt: this.now(), confirmedAt: null, confirmedSessionId: null };
    const error = (row: number, column: string, message: string) => { result.errors.push({ row, column, message }); };
    try {
      const parsed = csvRows(input.content);
      const header = parsed.shift();
      if (!header || header.cells.length !== CSV_COLUMNS.length || header.cells.some((cell, i) => cell.trim() !== CSV_COLUMNS[i])) {
        error(1, '表头', `请按模板保留这 ${CSV_COLUMNS.length} 列：${CSV_COLUMNS.join('、')}。`);
      } else for (const { line, cells } of parsed) {
        if (cells.every((value) => !value.trim())) continue;
        if (cells.length !== CSV_COLUMNS.length) { error(line, '列数', `应有 ${CSV_COLUMNS.length} 列；含逗号的内容请用双引号包住。`); continue; }
        const values = cells.map((cell) => cell.trim());
        let column = '课程编号';
        try {
          const id = this.redact(shortText(values[0], 64));
          if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error();
          column = '课程'; const name = this.redact(shortText(values[1], 120));
          column = '星期'; const day = values[2]!;
          if (!/^[1-7]$/.test(day)) throw new Error();
          column = '周次'; const weeks = sequence(values[3]!, metadata.weekCount);
          column = '节次'; const periods = sequence(values[4]!, 24, true);
          column = '开始／结束'; const start = values[5]!, end = values[6]!;
          if (!isClockTime(start) || !isClockTime(end) || start >= end) throw new Error();
          column = '教学楼'; const building = this.redact(shortText(values[7], 80));
          column = '教室'; const classroom = values[8] ? this.redact(shortText(values[8], 120)) : null;
          column = '课程编号'; if (result.rows.some((row) => row.id === id)) throw new Error();
          const course: ImportedCourse = { row: line, id, name, weekday: Number(day), weeks, periods, start, end, building, classroom };
          const overlap = result.rows.find((row) => row.weekday === course.weekday && row.weeks.some((week) => weeks.includes(week)) && row.start < end && row.end > start);
          if (overlap) { error(line, '时间', `与第 ${overlap.row} 行的时间重叠，请校对后重新预览。`); continue; }
          result.rows.push(course);
          if (!classroom) result.warnings.push({ row: line, message: '教室缺项；到楼时会明确说明，校对无误后仍可确认。' });
        } catch { error(line, column, column === '周次' || column === '节次' ? '请用递增数字、范围和分号，如 1-4 或 1;3；不能重复或超出范围，节次必须连续。' : '该列为空、格式不正确、重复或过长，请按模板校对。'); }
      }
    } catch (cause) { error(cause instanceof CsvError ? cause.row : 1, 'CSV', '引号或行格式不正确，或已超过 200 门课程；请修正后重新预览。'); }
    if (!result.rows.length) error(1, '课程', '至少需要一门有效的合成课程。');
    result.canConfirm = result.errors.length === 0;
    this.store.db.prepare('INSERT INTO timetable_imports(id,version,baseVersion,preview) VALUES(?,?,?,?)').run(result.id, result.version, result.baseVersion, JSON.stringify(result));
    return result;
  }
  confirm(id: string, raw: unknown): ImportPreview {
    const input = strictFields(raw, ['sessionId', 'version', 'decision']);
    return this.store.atomic(() => {
      const sessionId = shortText(input.sessionId); this.store.session(sessionId);
      const preview = this.get(id);
      if (input.decision !== 'confirm' || input.version !== preview.version || !preview.canConfirm) throw new AppError('import_unconfirmed_or_invalid', 409);
      if (preview.confirmedAt !== null) {
        if (preview.confirmedSessionId !== sessionId) throw new AppError('import_stale', 409);
        return preview; // Retry observes the immutable old result; never reactivates an older version.
      }
      if (preview.baseVersion !== this.currentVersion()) throw new AppError('import_stale', 409);
      this.store.db.prepare('UPDATE timetable_imports SET confirmedAt=?,confirmedSessionId=? WHERE id=?').run(this.now(), sessionId, id);
      this.store.db.prepare('UPDATE timetable_current SET version=? WHERE singleton=1').run(preview.version);
      return this.get(id);
    });
  }
}

export function importedLessons(table: ImportPreview, date: string) {
  const week = Math.floor((calendarDay(date) - calendarDay(table.metadata.termStart)) / 7) + 1;
  return { week, lessons: table.rows.filter((course) => course.weekday === weekday(date) && course.weeks.includes(week))
    .map(({ id, name, periods, start, end, classroom, building }) => ({ id, name, periods, start, end, classroom, building }))
    .sort((a, b) => a.start.localeCompare(b.start) || a.id.localeCompare(b.id)) };
}
