import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { readSourceJson } from './synthetic-file.js';
import { AppError } from './errors.js';
import { strictFields } from './timetable-import.js';
import { shortText } from './life-state.js';

export const MONITOR_SOURCES = [
  { id: 'fixture-price', kind: 'price', title: '虚构灯具商店', url: 'https://shop.example.invalid/lamps' },
  { id: 'fixture-codex', kind: 'statement', title: '虚构发布者 · 发言演练', url: 'https://posts.example.invalid/demo-author' },
] as const;
export type MonitorSourceId = typeof MONITOR_SOURCES[number]['id'];
export interface SourceEvidence {
  synthetic: true; kind: 'price' | 'statement'; url: string; title: string; author: string;
  text: string; publishedAt: number;
  priceCents?: number; currency?: 'CNY'; specification?: string; terms?: string;
  finalPriceVerified?: boolean; validUntil?: number | null;
}
export interface MonitorSourceAdapter {
  /** No personal context. Adapters must observe AbortSignal and return bounded, validated evidence. */
  check(sourceId: MonitorSourceId, signal: AbortSignal): Promise<readonly SourceEvidence[]>;
}
export function sourceById(value: unknown) {
  const source = MONITOR_SOURCES.find((row) => row.id === value);
  if (!source) throw new AppError('unknown_monitor_source');
  return source;
}
export function evidence(raw: unknown, sourceId: MonitorSourceId): SourceEvidence {
  const value = strictFields(raw, ['synthetic', 'kind', 'url', 'title', 'author', 'text', 'publishedAt', 'priceCents', 'currency', 'specification', 'terms', 'finalPriceVerified', 'validUntil']);
  const source = sourceById(sourceId);
  let url: URL;
  try { url = new URL(shortText(value.url, 500)); } catch { throw new AppError('invalid_monitor_evidence'); }
  if (value.synthetic !== true || value.kind !== source.kind || url.protocol !== 'https:' || url.origin !== new URL(source.url).origin
    || url.username || url.password || url.search || url.hash || url.port || !Number.isSafeInteger(value.publishedAt) || (value.publishedAt as number) < 0) throw new AppError('invalid_monitor_evidence');
  const base: SourceEvidence = { synthetic: true, kind: source.kind, url: url.href, title: shortText(value.title, 160),
    author: shortText(value.author, 100), text: shortText(value.text, 2000), publishedAt: value.publishedAt as number };
  if (source.kind === 'price') {
    if (!Number.isSafeInteger(value.priceCents) || (value.priceCents as number) < 0 || (value.priceCents as number) > 100_000_000
      || value.currency !== 'CNY' || typeof value.finalPriceVerified !== 'boolean'
      || (value.validUntil !== null && (!Number.isSafeInteger(value.validUntil) || (value.validUntil as number) <= (value.publishedAt as number)))) throw new AppError('invalid_monitor_evidence');
    return { ...base, priceCents: value.priceCents as number, currency: 'CNY', specification: shortText(value.specification, 200),
      terms: shortText(value.terms, 500), finalPriceVerified: value.finalPriceVerified, validUntil: value.validUntil as number | null };
  }
  if (['priceCents', 'currency', 'specification', 'terms', 'finalPriceVerified', 'validUntil'].some((key) => value[key] !== undefined)) throw new AppError('invalid_monitor_evidence');
  return base;
}
/** Repeated observations merge; a changed price/terms is a new revision of that product's evidence. */
export function evidenceKey(value: SourceEvidence): string {
  return createHash('sha256').update(JSON.stringify(value.kind === 'statement' ? [value.url] :
    [value.url, value.specification, value.priceCents, value.currency, value.terms, value.finalPriceVerified, value.validUntil])).digest('hex');
}
export class FixtureMonitorSource implements MonitorSourceAdapter {
  constructor(private readonly path = fileURLToPath(new URL('./fixtures/synthetic-monitor.json', import.meta.url))) {}
  async check(sourceId: MonitorSourceId, signal: AbortSignal): Promise<SourceEvidence[]> {
    signal.throwIfAborted();
    const value = strictFields(await readSourceJson(this.path), ['synthetic', 'sources']);
    if (value.synthetic !== true || !value.sources || typeof value.sources !== 'object' || Array.isArray(value.sources)) throw new AppError('invalid_monitor_fixture');
    const rows = (value.sources as Record<string, unknown>)[sourceId];
    if (!Array.isArray(rows) || rows.length > 100) throw new AppError('invalid_monitor_fixture');
    signal.throwIfAborted();
    return rows.map((row) => evidence(row, sourceId));
  }
}
