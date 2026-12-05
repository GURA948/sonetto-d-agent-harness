import { initializeModelUsageSchema } from './project-harness-schema.js';
import type { StateStore } from './state.js';
import { AppError } from './errors.js';
import { localCalendar } from './calendar.js';

export type TokenCounts = {
  inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number;
  reasoningTokens: number; totalTokens: number;
};
export type ModelUsage = TokenCounts & { requests: number };
export type ModelBreakdown = ModelUsage & { provider: string; model: string };
export type UsageSummary = ModelUsage & { models: ModelBreakdown[] };
type UsageRows = Array<{
  job: string; requestId: string; provider: string | null; model: string | null;
  inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number;
  reasoningTokens: number; totalTokens: number; started: number; ended: number | null; failed: number;
  localDate: string;
}>;

const requestIdPattern = /^[\w./:-]{1,220}$/;
const datePattern = /^\d{4}-\d{2}-\d{2}$/;
const counters: Array<keyof TokenCounts> = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens', 'totalTokens'];

function count(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}
function label(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.trim() && !value.includes('\0') && Buffer.byteLength(value) <= 160
    ? value.trim() : fallback;
}
function emptyUsage(): UsageSummary {
  return { requests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
    reasoningTokens: 0, totalTokens: 0, models: [] };
}
function summarize(rows: UsageRows): UsageSummary {
  const usage = emptyUsage(), byModel = new Map<string, ModelBreakdown>();
  for (const row of rows) {
    const provider = label(row.provider, 'unknown'), model = label(row.model, 'unknown');
    const key = provider + '\0' + model;
    const item = byModel.get(key) ?? { provider, model, requests: 0, inputTokens: 0, outputTokens: 0,
      cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, totalTokens: 0 };
    item.requests += 1;
    usage.requests += 1;
    for (const name of counters) {
      const value = count(row[name]);
      item[name] += value;
      usage[name] += value;
    }
    byModel.set(key, item);
  }
  usage.models = [...byModel.values()].sort((a, b) =>
    b.totalTokens - a.totalTokens || a.provider.localeCompare(b.provider) || a.model.localeCompare(b.model));
  return usage;
}

/** Durable per-model-request token ledger. It never stores prompt text or provider credentials. */
export class ModelUsageLedger {
  constructor(private readonly store: StateStore, private readonly timeZone: string, private readonly now: () => number = Date.now) {
    initializeModelUsageSchema(store.db);
  }

  start(job: string, requestId: unknown, request: { provider?: unknown; model?: unknown } = {}) {
    if (typeof requestId !== 'string' || !requestIdPattern.test(requestId)) return;
    const at = this.now();
    this.store.db.prepare(`INSERT OR IGNORE INTO harness_model_requests(
      job,requestId,provider,model,started,localDate) VALUES(?,?,?,?,?,?)`)
      .run(job, requestId, label(request.provider, 'unknown'), label(request.model, 'unknown'), at,
        localCalendar(at, this.timeZone).date);
  }

  end(job: string, requestId: unknown, event: { provider?: unknown; model?: unknown; usage?: unknown; failed?: boolean }) {
    if (typeof requestId !== 'string' || !requestIdPattern.test(requestId)) return;
    const at = this.now();
    this.start(job, requestId, event);
    const usage = event.usage && typeof event.usage === 'object' && !Array.isArray(event.usage)
      ? event.usage as Record<string, unknown> : {};
    const inputTokens = count(usage.inputTokens), outputTokens = count(usage.outputTokens);
    const cacheReadTokens = count(usage.cacheReadTokens), cacheWriteTokens = count(usage.cacheWriteTokens);
    const total = count(usage.totalTokens) || inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens;
    this.store.db.prepare(`UPDATE harness_model_requests SET
      provider=coalesce(?,provider),model=coalesce(?,model),inputTokens=?,outputTokens=?,cacheReadTokens=?,
      cacheWriteTokens=?,reasoningTokens=?,totalTokens=?,ended=?,failed=? WHERE job=? AND requestId=?`)
      .run(typeof event.provider === 'string' ? label(event.provider, 'unknown') : null,
        typeof event.model === 'string' ? label(event.model, 'unknown') : null,
        inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, count(usage.reasoningTokens), total,
        at, Number(event.failed === true), job, requestId);
  }

  turn(job: string): UsageSummary {
    return summarize(this.store.db.prepare('SELECT * FROM harness_model_requests WHERE job=? ORDER BY started,requestId')
      .all(job) as unknown as UsageRows);
  }

  session(session: string): UsageSummary & { sessionId: string } {
    const rows = this.store.db.prepare(`SELECT u.* FROM harness_model_requests u
      WHERE EXISTS (SELECT 1 FROM harness_jobs j JOIN turns t ON t.id IN (j.id,j.mirror)
        WHERE j.id=u.job AND t.sessionId=?)
      ORDER BY u.started,u.requestId`).all(session) as unknown as UsageRows;
    return { sessionId: session, ...summarize(rows) };
  }

  daily(options: { date?: string | null; from?: string | null; to?: string | null } = {}) {
    const date = options.date ?? undefined, from = options.from ?? undefined, to = options.to ?? undefined;
    for (const value of [date, from, to]) if (value !== undefined && !datePattern.test(value))
      throw new AppError('invalid_usage_range');
    if (from && to && from > to) throw new AppError('invalid_usage_range');
    const rows = this.store.db.prepare(`SELECT * FROM harness_model_requests
      WHERE (? IS NULL OR localDate=?) AND (? IS NULL OR localDate>=?) AND (? IS NULL OR localDate<=?)
      ORDER BY localDate DESC,started,requestId`)
      .all(date ?? null, date ?? null, from ?? null, from ?? null, to ?? null, to ?? null) as unknown as UsageRows;
    const byDate = new Map<string, UsageRows>();
    for (const row of rows) {
      const items = byDate.get(row.localDate) ?? [];
      items.push(row);
      byDate.set(row.localDate, items);
    }
    const kept = [...byDate.entries()].sort(([a], [b]) => a.localeCompare(b)).slice(-366);
    const days = kept.map(([localDate, items]) => ({ localDate, ...summarize(items) }));
    return { timeZone: this.timeZone, days, totals: summarize(kept.flatMap(([, items]) => items)) };
  }
}
