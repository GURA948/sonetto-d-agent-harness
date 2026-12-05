import { randomUUID } from 'node:crypto';
import type { ToolDefinition } from '@deepseek-ai/dsh-tools';
import type { StateStore } from './state.js';
import { AppError } from './errors.js';
import { shortText } from './life-state.js';
import { strictFields } from './timetable-import.js';
import { localCalendar } from './calendar.js';
import { textRedactor } from './logger.js';
import { FixtureMonitorSource, MONITOR_SOURCES, evidence, evidenceKey, sourceById, type MonitorSourceAdapter, type MonitorSourceId, type SourceEvidence } from './monitor-source.js';
import { slashCommand } from './slash-command.js';

export type MonitorCondition = { kind: 'price'; belowCents: number } | { kind: 'keywords'; all: string[] };
export interface MonitorStop { afterFirstMatch: boolean; maxChecks: number | null; until: number | null }
export interface MonitorPlan { sourceId: MonitorSourceId; condition: MonitorCondition; stop: MonitorStop; intervalSeconds: number }
export interface MonitorProposal {
  id: string; sessionId: string; requestKey: string; version: string; plan: MonitorPlan;
  sourceTurnId: string | null; targetId: string | null; targetVersion: string | null; acceptedId: string | null;
}
export interface Subscription {
  id: string; sessionId: string; version: string; status: 'active' | 'completed' | 'cancelled'; plan: MonitorPlan;
  proposalId: string; consentTurnId: string | null; createdAt: number; nextCheckAt: number;
  lastCheckedAt: number | null; lastSuccessAt: number | null; lastError: 'source_failed' | null;
  checks: number; matches: number; stopReason: 'first_match' | 'check_limit' | 'deadline' | 'cancelled' | null;
  checkLease: { id: string; until: number } | null;
}
export interface MonitorHit {
  id: string; subscriptionId: string; sessionId: string; eventId: string; evidence: SourceEvidence;
  verdict: 'matched' | 'needs_verification'; basis: string; foundAt: number; messageId: string;
}
export function monitorPlan(raw: unknown): MonitorPlan {
  const value = strictFields(raw, ['sourceId', 'condition', 'stop', 'intervalSeconds']);
  const source = sourceById(value.sourceId), condition = strictFields(value.condition, source.kind === 'price' ? ['kind', 'belowCents'] : ['kind', 'all']);
  let parsed: MonitorCondition;
  if (source.kind === 'price') {
    if (condition.kind !== 'price' || !Number.isSafeInteger(condition.belowCents) || (condition.belowCents as number) < 1 || (condition.belowCents as number) > 100_000_000) throw new AppError('invalid_monitor_condition');
    parsed = { kind: 'price', belowCents: condition.belowCents as number };
  } else {
    if (condition.kind !== 'keywords' || !Array.isArray(condition.all) || !condition.all.length || condition.all.length > 5) throw new AppError('invalid_monitor_condition');
    parsed = { kind: 'keywords', all: [...new Set(condition.all.map((item) => shortText(item, 80)))] };
  }
  const stop = strictFields(value.stop, ['afterFirstMatch', 'maxChecks', 'until']);
  if (typeof stop.afterFirstMatch !== 'boolean' || (stop.maxChecks !== null && (!Number.isSafeInteger(stop.maxChecks) || (stop.maxChecks as number) < 1 || (stop.maxChecks as number) > 10000))
    || (stop.until !== null && (!Number.isSafeInteger(stop.until) || (stop.until as number) < 0))
    || !Number.isSafeInteger(value.intervalSeconds) || (value.intervalSeconds as number) < 10 || (value.intervalSeconds as number) > 86400) throw new AppError('invalid_monitor_stop');
  return { sourceId: source.id, condition: parsed, stop: stop as unknown as MonitorStop, intervalSeconds: value.intervalSeconds as number };
}
export function monitoringRequest(text: string): MonitorPlan | undefined {
  const command = slashCommand(text);
  if (!command || command.name !== 'monitor') return;
  const parts = command.rest.split(/\s+/);
  if (parts[0] === 'price' && parts[1] && Number.isFinite(Number(parts[1]))) {
    const stop = parts[2] === 'stop'
      ? { afterFirstMatch: true, maxChecks: null, until: null }
      : parts[2] && /^\d+$/.test(parts[2]) ? { afterFirstMatch: false, maxChecks: Number(parts[2]), until: null }
      : { afterFirstMatch: false, maxChecks: null, until: null };
    return monitorPlan({ sourceId: 'fixture-price', condition: { kind: 'price', belowCents: Math.round(Number(parts[1]) * 100) }, intervalSeconds: 60, stop });
  }
  if (parts[0] === 'codex') return monitorPlan({ sourceId: 'fixture-codex', condition: { kind: 'keywords', all: ['Codex', '额度重置'] }, intervalSeconds: 60, stop: { afterFirstMatch: false, maxChecks: null, until: null } });
}
export function planText(plan: MonitorPlan): string {
  return `${sourceById(plan.sourceId).title}；${plan.condition.kind === 'price' ? `标价低于 ¥${(plan.condition.belowCents / 100).toFixed(2)}` : `同时包含 ${plan.condition.all.join('、')}`}；每 ${plan.intervalSeconds} 秒检查；${plan.stop.afterFirstMatch ? '首个命中后结束' : ''}${plan.stop.maxChecks ? `最多检查 ${plan.stop.maxChecks} 次` : ''}${plan.stop.until ? `截止 ${new Date(plan.stop.until).toISOString()}` : ''}${!plan.stop.afterFirstMatch && !plan.stop.maxChecks && !plan.stop.until ? '持续到你取消' : ''}。`;
}

export class MonitoringService {
  private running: Promise<void> | undefined;
  private readonly inflight = new Set<Promise<Subscription>>();
  private timer: NodeJS.Timeout | undefined;
  private stopping = false;
  private readonly lifetime = new AbortController();
  private readonly clean: (value: string) => string;
  constructor(readonly store: StateStore, readonly timeZone = 'Asia/Shanghai', private readonly adapter: MonitorSourceAdapter = new FixtureMonitorSource(),
    secrets: readonly string[] = [], private readonly now = Date.now, private readonly timeoutMs = 2000) {
    this.clean = (text) => store.life.sanitize(store.life.protectedText(textRedactor(secrets)(text)));
  }
  sources() { return MONITOR_SOURCES; }
  list(sessionId?: string): Subscription[] {
    if (sessionId) this.store.session(sessionId);
    return (this.store.db.prepare(`SELECT m.* FROM subscriptions m JOIN sessions s ON s.id=m.sessionId WHERE s.deletedAt IS NULL ${sessionId ? 'AND m.sessionId=?' : ''} ORDER BY m.rowid`)
      .all(...(sessionId ? [sessionId] : [])) as unknown as { payload: string; id: string; sessionId: string; version: string; status: Subscription['status'] }[])
      .map(({ payload, ...row }) => ({ ...JSON.parse(payload) as Subscription, ...row }));
  }
  get(id: string) { const row = this.list().find((item) => item.id === id); if (!row) throw new AppError('subscription_not_found', 404); return row; }
  proposals(sessionId?: string): MonitorProposal[] {
    if (sessionId) this.store.session(sessionId);
    return (this.store.db.prepare(`SELECT p.payload,p.acceptedId FROM monitor_proposals p JOIN sessions s ON s.id=p.sessionId WHERE s.deletedAt IS NULL ${sessionId ? 'AND p.sessionId=?' : ''} ORDER BY p.rowid`)
      .all(...(sessionId ? [sessionId] : [])) as { payload: string; acceptedId: string | null }[]).map((row) => ({ ...JSON.parse(row.payload) as MonitorProposal, acceptedId: row.acceptedId }));
  }
  hits(sessionId?: string): MonitorHit[] {
    if (sessionId) this.store.session(sessionId);
    return (this.store.db.prepare(`SELECT h.payload FROM monitor_hits h JOIN subscriptions m ON m.id=h.subscriptionId JOIN sessions s ON s.id=m.sessionId
      WHERE s.deletedAt IS NULL ${sessionId ? 'AND m.sessionId=?' : ''} ORDER BY h.rowid DESC LIMIT 200`).all(...(sessionId ? [sessionId] : [])) as { payload: string }[]).map((row) => JSON.parse(row.payload) as MonitorHit);
  }
  private save(row: Subscription): Subscription {
    this.store.db.prepare('INSERT INTO subscriptions VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET version=excluded.version,status=excluded.status,payload=excluded.payload')
      .run(row.id, row.sessionId, row.version, row.status, JSON.stringify(row)); return row;
  }
  propose(raw: unknown): MonitorProposal {
    const value = strictFields(raw, ['sessionId', 'requestKey', 'sourceTurnId', 'plan', 'targetId', 'targetVersion']);
    const sessionId = shortText(value.sessionId); this.store.session(sessionId);
    const sourceTurnId = value.sourceTurnId === undefined ? null : shortText(value.sourceTurnId);
    if (sourceTurnId && this.store.turn(sourceTurnId).sessionId !== sessionId) throw new AppError('invalid_monitor_source');
    const plan = monitorPlan(value.plan);
    if (plan.condition.kind === 'keywords') plan.condition.all = plan.condition.all.map(this.clean);
    const target = value.targetId === undefined ? null : this.get(shortText(value.targetId));
    if (target && (target.sessionId !== sessionId || target.version !== value.targetVersion || target.status !== 'active')) throw new AppError('subscription_stale', 409);
    const proposal: MonitorProposal = { id: randomUUID(), sessionId, requestKey: this.clean(shortText(value.requestKey, 200)), version: randomUUID(),
      plan, sourceTurnId, targetId: target?.id ?? null, targetVersion: target?.version ?? null, acceptedId: null };
    return this.store.atomic(() => {
      const old = this.proposals(sessionId).find((row) => row.requestKey === proposal.requestKey);
      if (old) {
        if (JSON.stringify([old.plan, old.targetId, old.targetVersion]) !== JSON.stringify([plan, proposal.targetId, proposal.targetVersion])) throw new AppError('monitor_key_conflict', 409);
        return old;
      }
      this.store.db.prepare('INSERT INTO monitor_proposals VALUES(?,?,?,?,?,NULL)').run(proposal.id, sessionId, proposal.requestKey, proposal.version, JSON.stringify(proposal));
      return proposal;
    });
  }
  agree(id: string, raw: unknown, consentTurnId: string | null = null): Subscription {
    const value = strictFields(raw, ['sessionId', 'version', 'decision']);
    return this.store.atomic(() => {
      const sessionId = shortText(value.sessionId); this.store.session(sessionId);
      const proposal = this.proposals(sessionId).find((row) => row.id === id);
      if (!proposal) throw new AppError('monitor_proposal_not_found', 404);
      if (value.decision !== 'agree' || value.version !== proposal.version) throw new AppError('monitor_unconfirmed_or_stale', 409);
      if (proposal.acceptedId) return this.get(proposal.acceptedId);
      if (consentTurnId && this.store.turn(consentTurnId).sessionId !== sessionId) throw new AppError('invalid_monitor_source');
      const target = proposal.targetId ? this.get(proposal.targetId) : null;
      if (target && (target.version !== proposal.targetVersion || target.status !== 'active')) throw new AppError('subscription_stale', 409);
      if (proposal.plan.stop.until !== null && proposal.plan.stop.until <= this.now()) throw new AppError('monitor_deadline_passed', 409);
      const row: Subscription = { id: target?.id ?? randomUUID(), sessionId, version: randomUUID(), status: 'active', plan: proposal.plan,
        proposalId: proposal.id, consentTurnId, createdAt: target?.createdAt ?? this.now(), nextCheckAt: this.now(),
        lastCheckedAt: null, lastSuccessAt: null, lastError: null, checks: 0, matches: 0, stopReason: null, checkLease: null };
      this.save(row);
      this.store.permissions.bind('monitor', row.id, `site:${row.plan.sourceId}`);
      this.store.db.prepare('UPDATE monitor_proposals SET acceptedId=? WHERE id=?').run(row.id, id);
      return row;
    });
  }
  cancel(id: string, raw: unknown): Subscription {
    const value = strictFields(raw, ['sessionId', 'version', 'decision']);
    return this.store.atomic(() => {
      const row = this.get(id);
      if (row.sessionId !== value.sessionId || row.version !== value.version || value.decision !== 'cancel') throw new AppError('subscription_stale', 409);
      this.store.db.prepare(`UPDATE delivery_outbox SET status='cancelled',leaseUntil=NULL WHERE status IN ('pending','attempting','accepted')
        AND messageId IN (SELECT id FROM delivery_messages WHERE json_extract(payload,'$.subscriptionId')=?)`).run(id);
      return this.save({ ...row, version: randomUUID(), status: 'cancelled', stopReason: 'cancelled', checkLease: null });
    });
  }
  private finish(row: Subscription, reason: Subscription['stopReason']): Subscription {
    return this.save({ ...row, status: 'completed', version: randomUUID(), checkLease: null, stopReason: reason });
  }
  check(id: string, force = true): Promise<Subscription> {
    const task = this.performCheck(id, force).finally(() => this.inflight.delete(task));
    this.inflight.add(task); return task;
  }
  private async performCheck(id: string, force: boolean): Promise<Subscription> {
    if (this.stopping) throw new AppError('service_stopping', 503);
    const claimed = this.store.atomic(() => {
      const row = this.get(id);
      if (row.status !== 'active') return { row, run: false };
      if (!this.store.permissions.check('monitor', row.id, `site:${row.plan.sourceId}`)) return { row: this.save({ ...row, checkLease: null }), run: false };
      if (row.plan.stop.until !== null && row.plan.stop.until <= this.now()) return { row: this.finish(row, 'deadline'), run: false };
      if ((row.checkLease && row.checkLease.until > this.now()) || (!force && row.nextCheckAt > this.now())) return { row, run: false };
      row.checkLease = { id: randomUUID(), until: this.now() + this.timeoutMs + 15000 }; row.lastCheckedAt = this.now();
      this.save(row); return { row, run: true };
    });
    if (!claimed.run) return claimed.row;
    const snapshot = claimed.row;
    const controller = new AbortController(), signal = AbortSignal.any([controller.signal, this.lifetime.signal]);
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let rows: SourceEvidence[] | null = null;
    try {
      rows = await new Promise<SourceEvidence[]>((resolve, reject) => {
        const abort = () => reject(new AppError('source_failed'));
        signal.addEventListener('abort', abort, { once: true });
        Promise.resolve().then(() => { signal.throwIfAborted(); this.store.permissions.assertWork('monitor', id, `site:${snapshot.plan.sourceId}`); return this.adapter.check(snapshot.plan.sourceId, signal); }).then((items) => {
          if (!Array.isArray(items) || items.length > 100) throw new AppError('invalid_monitor_evidence');
          resolve(items.map((item) => evidence(item, snapshot.plan.sourceId)));
        }).catch(reject).finally(() => signal.removeEventListener('abort', abort));
      });
    } catch { /* Provider bodies/headers/input are never logged or returned. */ }
    finally { clearTimeout(timer); }
    return this.store.atomic(() => {
      let current: Subscription;
      try { current = this.get(id); } catch { return { ...snapshot, status: 'cancelled', checkLease: null }; }
      if (current.status !== 'active' || current.version !== snapshot.version || current.checkLease?.id !== snapshot.checkLease?.id) return current;
      if (!this.store.permissions.check('monitor', id, `site:${current.plan.sourceId}`)) return this.save({ ...current, checkLease: null });
      if (this.stopping) return this.save({ ...current, checkLease: null });
      if (current.plan.stop.until !== null && current.plan.stop.until <= this.now()) return this.finish(current, 'deadline');
      current.checkLease = null; current.checks += 1;
      current.lastError = rows === null ? 'source_failed' : null;
      current.nextCheckAt = this.now() + Math.min(86400, current.plan.intervalSeconds * (rows === null ? 2 : 1)) * 1000;
      if (rows !== null) {
        current.lastSuccessAt = this.now();
        for (const item of rows) {
          if (item.validUntil && item.validUntil <= this.now()) continue;
          const condition = current.plan.condition;
          const matched = condition.kind === 'price' ? item.kind === 'price' && item.priceCents! < condition.belowCents
            : condition.all.every((word) => `${item.title} ${item.text}`.toLocaleLowerCase().includes(word.toLocaleLowerCase()));
          if (!matched) continue;
          const key = evidenceKey(item);
          const oldEvent = this.store.db.prepare('SELECT id,payload FROM monitor_events WHERE sourceId=? AND eventKey=?').get(current.plan.sourceId, key) as { id: string; payload: string } | undefined;
          const eventId = oldEvent?.id ?? randomUUID();
          const safe = oldEvent ? JSON.parse(oldEvent.payload) as SourceEvidence : JSON.parse(JSON.stringify(item, (_key, value: unknown) => typeof value === 'string' ? this.clean(value) : value)) as SourceEvidence;
          if (!oldEvent) this.store.db.prepare('INSERT INTO monitor_events VALUES(?,?,?,?)').run(eventId, current.plan.sourceId, key, JSON.stringify(safe));
          if (this.store.db.prepare('SELECT id FROM monitor_hits WHERE subscriptionId=? AND eventId=?').get(id, eventId)) continue;
          const verdict = item.kind === 'price' && (!item.finalPriceVerified || !item.validUntil) ? 'needs_verification' : 'matched';
          const basis = condition.kind === 'price' ? `标价 ¥${(item.priceCents! / 100).toFixed(2)}，低于阈值 ¥${(condition.belowCents / 100).toFixed(2)}；${verdict === 'needs_verification' ? '到手价或有效期待核实，按普通消息处理' : '到手条件与有效期有合成证据'}` : `原帖同时包含：${condition.all.join('、')}；作者：${safe.author}`;
          const hitId = randomUUID(), local = localCalendar(this.now(), this.timeZone);
          const expiry = item.validUntil ? localCalendar(item.validUntil, this.timeZone) : null;
          const message = this.store.delivery.enqueue({ stableKey: `monitor:${id}:${eventId}`, sessionId: current.sessionId, kind: 'monitor', subscriptionId: id, hitId,
            title: verdict === 'needs_verification' ? '低价候选，待核实' : '订阅有一条新结果',
            text: `合成监测演练 · ${safe.title}\n${basis}\n${safe.text}\n${safe.specification ?? ''} ${safe.terms ?? ''}\n原始出处（虚构链接）：${safe.url}`,
            date: expiry && expiry.date <= local.date ? expiry.date : local.date, timeZone: this.timeZone,
            expiryTime: expiry && expiry.date <= local.date ? expiry.time : '23:59' });
          const hit: MonitorHit = { id: hitId, subscriptionId: id, sessionId: current.sessionId, eventId, evidence: safe, verdict, basis, foundAt: this.now(), messageId: message.id };
          this.store.db.prepare('INSERT INTO monitor_hits VALUES(?,?,?,?)').run(hit.id, id, eventId, JSON.stringify(hit));
          current.matches++;
          if (current.plan.stop.afterFirstMatch) break;
        }
      }
      if (current.plan.stop.afterFirstMatch && current.matches) return this.finish(current, 'first_match');
      if (current.plan.stop.maxChecks !== null && current.checks >= current.plan.stop.maxChecks) return this.finish(current, 'check_limit');
      return this.save(current);
    });
  }
  tick(): Promise<void> {
    if (this.running) return this.running;
    this.running = (async () => { for (const row of this.list()) { if (this.stopping) break; if (row.status === 'active') await this.check(row.id, false); } })().finally(() => { this.running = undefined; });
    return this.running;
  }
  async start() { await this.tick(); this.schedule(); }
  private schedule() { if (!this.stopping) { this.timer = setTimeout(() => { void this.tick().catch(() => {}).finally(() => this.schedule()); }, 1000); this.timer.unref(); } }
  async close() { this.stopping = true; clearTimeout(this.timer); this.lifetime.abort(); await this.running; await Promise.allSettled([...this.inflight]); }
}
