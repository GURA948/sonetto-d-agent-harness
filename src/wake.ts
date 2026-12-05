import { createHash, randomUUID } from 'node:crypto';
import { canonicalClientTimeZone, Cron, parseLocalCalendar, parseOffsetInstant, resolveLocalInstant } from '@deepseek-ai/dsh-util-time';
import type { StateStore } from './state.js';
import type { DevelopmentTask } from './development.js';
import type { AppConfig } from './config.js';
import { AppError } from './errors.js';
import { isClockTime, localCalendar } from './calendar.js';
import { shortText } from './life-state.js';
import { strictFields } from './timetable-import.js';

const scope = 'development:local';
export const WAKE_SOURCE = 'synthetic-revision';
export const CHAT_WAKE_FILE = 'local-revision';
export type ChatWakeConfig = Pick<AppConfig, 'weather' | 'wake'>;
export type ChatWakePlan =
  | { kind: 'daily-weather'; time: string; timeZone: string; cutoff: string; location: string }
  | { kind: 'file-change'; sourceId: typeof CHAT_WAKE_FILE };
type ChatScope = 'weather:configured' | 'source:local-revision';
type ChatWakeData = {
  plan: ChatWakePlan; scope: ChatScope; configVersion: string; originTurnId: string; originHash: string;
  confirmed?: { turnId: string; hash: string; proposalVersion: string; permissionVersion: string };
  nextDueAt?: string; pausedFromVersion?: string; pauseReason?: string;
};
type ChatRuleRow = { id: string; sessionId: string; version: string; status: 'proposed' | 'active' | 'paused'; payload: string };
type ChatRule = Omit<ChatRuleRow, 'payload'> & ChatWakeData;
export type WakeReceipt =
  | { kind: 'weather'; date: string; location: string; source: string; summary: string; available: boolean; synthetic?: boolean; retrievedAt?: number; temperatureMinC?: number; temperatureMaxC?: number; missingReason?: string; attribution?: { text: string; url: string; license: string; licenseUrl: string; changes: string } }
  | { kind: 'file'; sourceId: typeof CHAT_WAKE_FILE; revision: number; fingerprint: string };
type ExecutionRow = { occurrenceId: string; sessionId: string; fingerprint: string | null; phase: 'armed' | 'sending' | 'parked' | 'reading' | 'read' | null; receipt: string | null; retries: number };
type Trigger = { kind: 'at'; at: string } | { kind: 'event'; sourceId: typeof WAKE_SOURCE };
type RulePlan = { trigger: Trigger; expiresAt: string; title: string };
type RuleData = RulePlan & { taskId: string; sessionId: string; targetRevision: string; threadId: string; permissionVersion: string; memoryRevision: number };
type RuleRow = { id: string; taskId: string; sessionId: string; requestKey: string; version: string; status: 'active' | 'paused'; payload: string };
type WakeStatus = 'pending' | 'dispatching' | 'received' | 'completed' | 'cancelled' | 'unknown' | 'held';
type Occurrence = { id: string; ruleId: string; ruleVersion: string; taskId: string | null; sessionId: string; key: string; status: WakeStatus; reason: string | null; instructionId: string | null; createdAt: number };
type Rule = Omit<RuleRow, 'payload'> & RuleData;

export function initializeWake(store: StateStore): void {
  store.atomic(() => store.db.exec(`
    CREATE TABLE IF NOT EXISTS wake_rules (
      id TEXT PRIMARY KEY, taskId TEXT REFERENCES development_tasks(id), sessionId TEXT NOT NULL REFERENCES sessions(id),
      requestKey TEXT NOT NULL, version TEXT NOT NULL, status TEXT NOT NULL, payload TEXT NOT NULL, UNIQUE(taskId,requestKey));
    CREATE TABLE IF NOT EXISTS wake_occurrences (
      id TEXT PRIMARY KEY, ruleId TEXT NOT NULL REFERENCES wake_rules(id), ruleVersion TEXT NOT NULL,
      taskId TEXT REFERENCES development_tasks(id), sessionId TEXT NOT NULL REFERENCES sessions(id),
      key TEXT NOT NULL, status TEXT NOT NULL, reason TEXT, instructionId TEXT, createdAt INTEGER NOT NULL,
      UNIQUE(ruleId,ruleVersion,key));
    CREATE TABLE IF NOT EXISTS wake_source (
      id TEXT PRIMARY KEY, revision INTEGER NOT NULL, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS wake_execution (
      occurrenceId TEXT PRIMARY KEY REFERENCES wake_occurrences(id), sessionId TEXT NOT NULL REFERENCES sessions(id),
      fingerprint TEXT, phase TEXT, receipt TEXT, retries INTEGER NOT NULL DEFAULT 0);
    CREATE INDEX IF NOT EXISTS wake_occurrences_task ON wake_occurrences(taskId,status);
    CREATE UNIQUE INDEX IF NOT EXISTS wake_chat_request ON wake_rules(sessionId,requestKey) WHERE taskId IS NULL;
    CREATE INDEX IF NOT EXISTS wake_occurrences_rule_status ON wake_occurrences(ruleId,status);
    INSERT OR IGNORE INTO wake_source VALUES ('synthetic-revision',0,'baseline');
  `));
  // An additive upgrade also covers interrupted pre-release local worktrees.
  if (!store.db.prepare("SELECT 1 FROM pragma_table_info('wake_execution') WHERE name='retries'").get()) {
    store.db.exec('ALTER TABLE wake_execution ADD COLUMN retries INTEGER NOT NULL DEFAULT 0');
  }
}

function instant(value: unknown): string {
  const parsed = typeof value === 'string' && value.length <= 40 && parseOffsetInstant(value);
  if (!parsed || parsed.kind !== 'accepted') throw new AppError('invalid_wake_time');
  return new Date(parsed.epoch).toISOString();
}

function readPlan(raw: Record<string, unknown>): RulePlan {
  const selector = strictFields(raw.trigger, ['kind', 'at', 'sourceId']);
  let trigger: Trigger;
  if (selector.kind === 'at' && selector.sourceId === undefined) trigger = { kind: 'at', at: instant(selector.at) };
  else if (selector.kind === 'event' && selector.sourceId === WAKE_SOURCE && selector.at === undefined) trigger = { kind: 'event', sourceId: WAKE_SOURCE };
  else throw new AppError('invalid_wake_trigger');
  const action = strictFields(raw.action, ['kind', 'title']);
  if (action.kind !== 'add_checklist_item') throw new AppError('invalid_wake_action');
  return { trigger, expiresAt: instant(raw.expiresAt), title: shortText(action.title, 200) };
}

function decode({ payload, ...row }: RuleRow): Rule {
  return { ...row, ...JSON.parse(payload) as RuleData };
}

function daily(time: string, timeZone: string): Cron {
  const [hour, minute] = time.split(':');
  const calendar = Cron.parse(`${Number(minute)} ${Number(hour)} * * *`, timeZone);
  if (calendar.kind !== 'accepted') throw new AppError('invalid_wake_time');
  return calendar.rule;
}

function beforeCutoff(now: number, date: string, plan: Extract<ChatWakePlan, { kind: 'daily-weather' }>): boolean {
  const local = localCalendar(now, plan.timeZone);
  if (local.date !== date) return false;
  const candidate = parseLocalCalendar(date, `${plan.cutoff}:00`);
  const boundary = candidate.kind === 'accepted' ? resolveLocalInstant(candidate.time, plan.timeZone) : undefined;
  // A cutoff in a skipped local interval closes as soon as the clock jumps past it.
  return boundary === undefined ? local.time < plan.cutoff : now < boundary;
}

export function wakeDigest(text: string): string { return createHash('sha256').update(text).digest('hex'); }

function chatConfigVersion(plan: ChatWakePlan, config: ChatWakeConfig): { scope: ChatScope; version: string } {
  if (plan.kind === 'file-change') {
    if (!config.wake.fileName) throw new AppError('wake_source_unavailable', 409);
    return { scope: 'source:local-revision', version: wakeDigest(config.wake.fileName) };
  }
  const { location, provider, latitude, longitude, fixtureFile } = config.weather;
  if (plan.location !== location || provider === 'unavailable') throw new AppError('wake_weather_location_unavailable', 409);
  return { scope: 'weather:configured', version: wakeDigest(JSON.stringify([location, provider, latitude, longitude, provider === 'fixture' ? fixtureFile : null])) };
}

function normalizeChatPlan(plan: ChatWakePlan): ChatWakePlan {
  if (plan.kind === 'file-change') return plan;
  const timeZone = canonicalClientTimeZone(plan.timeZone);
  if (!timeZone || !isClockTime(plan.time) || !isClockTime(plan.cutoff) || plan.cutoff <= plan.time) throw new AppError('invalid_wake_time');
  daily(plan.time, timeZone);
  return { ...plan, timeZone };
}

export class WakeBook {
  constructor(private readonly store: StateStore, private readonly now: () => number) {}

  private chatRules(sessionId?: string): ChatRule[] {
    const rows = sessionId === undefined
      ? this.store.db.prepare("SELECT id,sessionId,version,status,payload FROM wake_rules WHERE taskId IS NULL AND status='active' ORDER BY rowid").all()
      : this.store.db.prepare('SELECT id,sessionId,version,status,payload FROM wake_rules WHERE taskId IS NULL AND sessionId=? ORDER BY rowid').all(sessionId);
    return (rows as unknown as ChatRuleRow[]).map(({ payload, ...row }) => ({ ...row, ...JSON.parse(payload) as ChatWakeData }));
  }

  chatDetail(sessionId: string) {
    this.store.session(sessionId);
    return this.chatRules(sessionId).map(({ originHash: _hash, configVersion: _config, scope: _scope, confirmed, ...rule }) =>
      ({ ...rule, confirmedTurnId: confirmed?.turnId ?? null }));
  }

  chatActivity(sessionId: string) {
    this.store.session(sessionId);
    return this.store.db.prepare(`SELECT o.id,o.ruleId,o.key,o.status,o.reason FROM wake_occurrences o
      WHERE o.sessionId=? AND o.taskId IS NULL ORDER BY o.rowid DESC LIMIT 50`).all(sessionId) as Pick<Occurrence, 'id' | 'ruleId' | 'key' | 'status' | 'reason'>[];
  }

  private allowsTurn(sessionId: string, turnId: string): string {
    const row = this.store.activeTurn(sessionId);
    if (!row || row.id !== turnId || row.status !== 'running') throw new AppError('no_active_turn', 409);
    this.store.permissions.assertTurn(row.id);
    this.store.life.assertCurrent(row.id);
    return wakeDigest(row.message);
  }

  private retainedTurn(sessionId: string, turnId: string, hash: string): boolean {
    const row = this.store.db.prepare(`SELECT t.message FROM turns t JOIN sessions s ON s.id=t.sessionId
      WHERE t.id=? AND t.sessionId=? AND t.status IN ('running','completed') AND s.deletedAt IS NULL
      AND NOT EXISTS(SELECT 1 FROM turn_annotations WHERE turnId=t.id AND (editedAt IS NOT NULL OR deletedAt IS NOT NULL))`).get(turnId, sessionId) as { message: string } | undefined;
    return Boolean(row && wakeDigest(row.message) === hash);
  }

  proposeChat(sessionId: string, turnId: string, input: ChatWakePlan, config: ChatWakeConfig) {
    const plan = normalizeChatPlan(input);
    const { scope, version: configVersion } = chatConfigVersion(plan, config);
    return this.store.atomic(() => {
      const originHash = this.allowsTurn(sessionId, turnId);
      const existing = this.chatRules(sessionId).find((item) => item.originTurnId === turnId);
      if (existing) return this.chatDetail(sessionId).find((item) => item.id === existing.id)!;
      if (this.chatRules(sessionId).length >= 30) throw new AppError('wake_rule_limit', 429);
      const id = randomUUID(), data: ChatWakeData = { plan, scope, configVersion, originTurnId: turnId, originHash };
      this.store.db.prepare("INSERT INTO wake_rules VALUES(?,NULL,?,?,?,'proposed',?)").run(id, sessionId, `turn:${turnId}`, randomUUID(), JSON.stringify(data));
      return this.chatDetail(sessionId).find((item) => item.id === id)!;
    });
  }

  confirmChat(sessionId: string, turnId: string, id: string, version: string, config: ChatWakeConfig) {
    return this.store.atomic(() => {
      const hash = this.allowsTurn(sessionId, turnId);
      const rule = this.chatRules(sessionId).find((item) => item.id === id);
      if (!rule || rule.originTurnId === turnId || !this.retainedTurn(sessionId, rule.originTurnId, rule.originHash)) throw new AppError('wake_confirmation_required', 409);
      if (rule.confirmed?.turnId === turnId && rule.confirmed.proposalVersion === version && rule.confirmed.hash === hash) {
        return this.chatDetail(sessionId).find((item) => item.id === id)!;
      }
      if (rule.version !== version || rule.status !== 'proposed' || chatConfigVersion(rule.plan, config).version !== rule.configVersion) {
        throw new AppError('wake_rule_stale', 409);
      }
      this.store.permissions.assertScope(rule.scope);
      const { id: _id, sessionId: _sessionId, status: _status, version: _version, ...data } = rule;
      const nextDueAt = rule.plan.kind === 'daily-weather' ? daily(rule.plan.time, rule.plan.timeZone).next(this.now()) : undefined;
      if (rule.plan.kind === 'daily-weather' && !nextDueAt) throw new AppError('invalid_wake_time');
      const confirmed = { turnId, hash, proposalVersion: version, permissionVersion: this.store.permissions.get(rule.scope).version };
      this.store.db.prepare("UPDATE wake_rules SET version=?,status='active',payload=? WHERE id=?")
        .run(randomUUID(), JSON.stringify({ ...data, ...(nextDueAt ? { nextDueAt } : {}), confirmed }), id);
      return this.chatDetail(sessionId).find((item) => item.id === id)!;
    });
  }

  pauseChat(sessionId: string, turnId: string, id: string, version: string) {
    return this.store.atomic(() => {
      this.allowsTurn(sessionId, turnId);
      const rule = this.chatRules(sessionId).find((item) => item.id === id);
      if (!rule || (rule.version !== version && rule.pausedFromVersion !== version)) throw new AppError('wake_rule_stale', 409);
      if (rule.status !== 'paused') this.pauseChatRule(rule, 'rule_paused');
      return this.chatDetail(sessionId).find((item) => item.id === id)!;
    });
  }

  private pauseChatRule(rule: ChatRule, reason: string): void {
    this.store.db.prepare("UPDATE wake_rules SET status='paused',version=?,payload=json_set(payload,'$.pausedFromVersion',version,'$.pauseReason',?) WHERE id=?")
      .run(randomUUID(), reason, rule.id);
    this.cancelUnsent(rule.id, reason);
  }

  private chatUnavailable(rule: ChatRule, config: ChatWakeConfig): string | null {
    const consent = rule.confirmed;
    if (!consent || !this.retainedTurn(rule.sessionId, rule.originTurnId, rule.originHash) || !this.retainedTurn(rule.sessionId, consent.turnId, consent.hash)) return 'consent_changed';
    const grant = this.store.permissions.get(rule.scope);
    if (!grant.granted || grant.version !== consent.permissionVersion) return 'authorization_changed';
    try { if (chatConfigVersion(rule.plan, config).version !== rule.configVersion) return 'source_changed'; }
    catch { return 'source_changed'; }
    return null;
  }

  /** Recheck consent when claiming, using the tool, and before publishing a chat occurrence. */
  chatEligibility(id: string, config: ChatWakeConfig) {
    const occurrence = this.get(id);
    if (!occurrence || occurrence.taskId !== null || !['pending','dispatching','received','unknown'].includes(occurrence.status)) return;
    const rule = this.chatRules(occurrence.sessionId).find((row) => row.id === occurrence.ruleId);
    if (!rule || rule.status !== 'active' || rule.version !== occurrence.ruleVersion || this.chatUnavailable(rule, config)) return;
    if (rule.plan.kind === 'daily-weather') {
      const scheduledAt = Date.parse(occurrence.key.slice(6)), date = localCalendar(scheduledAt, rule.plan.timeZone).date;
      const now = this.now();
      if (now < scheduledAt || !beforeCutoff(now, date, rule.plan)) return;
      return { occurrence, plan: rule.plan, date, confirmedTurnId: rule.confirmed!.turnId };
    }
    return { occurrence, plan: rule.plan, confirmedTurnId: rule.confirmed!.turnId };
  }

  execution(id: string): ExecutionRow | undefined {
    return this.store.db.prepare('SELECT * FROM wake_execution WHERE occurrenceId=?').get(id) as ExecutionRow | undefined;
  }

  claimChat(config: ChatWakeConfig): boolean {
    return this.store.atomic(() => {
      if (this.hostWork()) return true;
      const rows = this.store.db.prepare(`SELECT id,sessionId,key FROM wake_occurrences o WHERE taskId IS NULL AND status='pending'
        AND NOT EXISTS (SELECT 1 FROM turns t WHERE t.sessionId=o.sessionId AND t.status IN ('queued','running'))
        ORDER BY rowid LIMIT 20`).all() as Pick<Occurrence,'id'|'sessionId'|'key'>[];
      for (const row of rows) {
        const eligible = this.chatEligibility(row.id, config);
        if (!eligible) {
          // A clock rollback can temporarily make an already recorded occurrence early again.
          if (row.key.startsWith('daily:') && Date.parse(row.key.slice(6)) > this.now()) continue;
          this.set(row.id, 'cancelled', 'wake_no_longer_eligible'); continue;
        }
        if (eligible.plan.kind === 'file-change' && !this.execution(row.id)?.fingerprint) {
          this.set(row.id, 'cancelled', 'source_evidence_missing'); continue;
        }
        this.store.db.prepare(`INSERT INTO wake_execution(occurrenceId,sessionId,fingerprint,phase,receipt) VALUES(?,?,NULL,'armed',NULL)
          ON CONFLICT(occurrenceId) DO UPDATE SET phase='armed'`).run(row.id, row.sessionId);
        this.set(row.id, 'dispatching');
        return true;
      }
      return false;
    });
  }

  chatReserved(sessionId: string): boolean {
    return Boolean(this.store.db.prepare(`SELECT 1 FROM wake_occurrences o JOIN wake_execution e ON e.occurrenceId=o.id
      WHERE o.sessionId=? AND o.taskId IS NULL AND o.status IN ('dispatching','received') AND e.phase IS NOT NULL LIMIT 1`).get(sessionId));
  }

  hostWork(): ExecutionRow | undefined {
    return this.store.db.prepare(`SELECT e.* FROM wake_execution e JOIN wake_occurrences o ON o.id=e.occurrenceId
      WHERE o.taskId IS NULL AND o.status IN ('dispatching','received') AND e.phase IS NOT NULL ORDER BY o.rowid LIMIT 1`).get() as ExecutionRow | undefined;
  }

  phase(id: string, phase: NonNullable<ExecutionRow['phase']>): void {
    this.store.db.prepare('UPDATE wake_execution SET phase=? WHERE occurrenceId=?').run(phase, id);
  }

  retryExecution(id: string, phase: 'armed' | 'read'): boolean {
    return Boolean(this.store.db.prepare("UPDATE wake_execution SET retries=retries+1 WHERE occurrenceId=? AND phase=? AND retries<3 RETURNING retries").get(id, phase));
  }

  failHostStart(): void {
    this.store.atomic(() => {
      const job = this.hostWork();
      if (!job) return;
      if ((job.phase === 'armed' || job.phase === 'read') && this.retryExecution(job.occurrenceId, job.phase)) return;
      this.set(job.occurrenceId, job.phase === 'armed' ? 'cancelled' : 'unknown', 'wake_host_unavailable');
    });
  }

  saveRead(id: string, receipt: WakeReceipt): void {
    this.store.db.prepare("UPDATE wake_execution SET phase='read',receipt=? WHERE occurrenceId=?").run(JSON.stringify(receipt), id);
  }

  tickChat(config: ChatWakeConfig): void {
    this.store.atomic(() => {
      const now = this.now();
      for (const rule of this.chatRules()) {
        const reason = this.chatUnavailable(rule, config);
        if (reason) { this.pauseChatRule(rule, reason); continue; }
        if (rule.plan.kind !== 'daily-weather' || !rule.nextDueAt) continue;
        const local = localCalendar(now, rule.plan.timeZone);
        const pending = this.store.db.prepare("SELECT id,key FROM wake_occurrences WHERE ruleId=? AND status='pending'").all(rule.id) as { id: string; key: string }[];
        for (const row of pending) {
          const scheduled = localCalendar(Date.parse(row.key.slice(6)), rule.plan.timeZone);
          if (scheduled.date < local.date || (scheduled.date === local.date && !beforeCutoff(now, local.date, rule.plan))) this.set(row.id, 'cancelled', 'wake_window_closed');
        }
        if (Date.parse(rule.nextDueAt) > now) continue;
        const { occurrenceAt, nextScheduledAt } = daily(rule.plan.time, rule.plan.timeZone).resolve(rule.nextDueAt, now);
        if (beforeCutoff(now, localCalendar(Date.parse(occurrenceAt), rule.plan.timeZone).date, rule.plan)) {
          this.record({ ...rule, taskId: null }, `daily:${occurrenceAt}`);
        }
        if (nextScheduledAt) this.store.db.prepare("UPDATE wake_rules SET payload=json_set(payload,'$.nextDueAt',?) WHERE id=?").run(nextScheduledAt, rule.id);
        else this.pauseChatRule(rule, 'schedule_exhausted');
      }
    });
  }

  /** Ingest one app-configured safe file snapshot. Cursor and wake facts commit together. */
  observeChatFile(revision: number, fingerprint: string, config: ChatWakeConfig): void {
    if (!Number.isSafeInteger(revision) || revision < 0 || !/^[0-9a-f]{64}$/.test(fingerprint)) throw new AppError('invalid_wake_observation');
    const allowed = chatConfigVersion({ kind: 'file-change', sourceId: CHAT_WAKE_FILE }, config);
    const source = `${CHAT_WAKE_FILE}:${allowed.version}`;
    this.store.atomic(() => {
      const previous = this.store.db.prepare('SELECT revision,value FROM wake_source WHERE id=?').get(source) as { revision: number; value: string } | undefined;
      if (previous && revision <= previous.revision) {
        if (revision === previous.revision && fingerprint !== previous.value) throw new AppError('wake_observation_conflict', 409);
        return;
      }
      this.store.db.prepare('INSERT INTO wake_source VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,value=excluded.value')
        .run(source, revision, fingerprint);
      if (!previous || previous.value === fingerprint) return;
      for (const rule of this.chatRules()) {
        if (rule.plan.kind !== 'file-change' || this.chatUnavailable(rule, config)) continue;
        const [id] = this.record({ ...rule, taskId: null }, `event:${CHAT_WAKE_FILE}:${revision}`);
        if (id) this.store.db.prepare('INSERT INTO wake_execution(occurrenceId,sessionId,fingerprint) VALUES(?,?,?)').run(id, rule.sessionId, fingerprint);
      }
    });
  }

  private rule(id: string): Rule | undefined {
    const row = this.store.db.prepare('SELECT * FROM wake_rules WHERE id=?').get(id) as RuleRow | undefined;
    return row && decode(row);
  }

  private rules(taskId?: string): Rule[] {
    const rows = taskId === undefined
      ? this.store.db.prepare('SELECT * FROM wake_rules WHERE status=\'active\' AND taskId IS NOT NULL ORDER BY rowid').all()
      : this.store.db.prepare('SELECT * FROM wake_rules WHERE taskId=? ORDER BY rowid').all(taskId);
    return (rows as unknown as RuleRow[]).map(decode);
  }

  detail(taskId: string) {
    return {
      rules: this.rules(taskId).map(({ permissionVersion: _permission, memoryRevision: _memory, ...rule }) => rule),
      occurrences: this.store.db.prepare('SELECT * FROM wake_occurrences WHERE taskId=? ORDER BY rowid').all(taskId) as unknown as Occurrence[],
    };
  }

  private bind(task: DevelopmentTask, plan: RulePlan): RuleData {
    if (!task.threadId || task.engine !== 'mock' || task.status === 'stopped') throw new AppError('wake_task_unavailable', 409);
    this.store.permissions.assertWork('development', task.id, scope);
    if (Date.parse(plan.expiresAt) <= this.now() || (plan.trigger.kind === 'at' && (Date.parse(plan.trigger.at) <= this.now() || plan.trigger.at >= plan.expiresAt))) {
      throw new AppError('invalid_wake_time');
    }
    return { ...plan, taskId: task.id, sessionId: task.sessionId, targetRevision: task.targetRevision, threadId: task.threadId,
      permissionVersion: this.store.permissions.get(scope).version, memoryRevision: this.store.life.revision() };
  }

  create(task: DevelopmentTask, raw: unknown, validateTitle: (title: string) => void) {
    const value = strictFields(raw, ['decision', 'sessionId', 'targetRevision', 'requestKey', 'trigger', 'expiresAt', 'action']);
    if (value.decision !== 'confirm_wake' || value.sessionId !== task.sessionId || value.targetRevision !== task.targetRevision) {
      throw new AppError('wake_confirmation_required', 409);
    }
    const requestKey = shortText(value.requestKey);
    validateTitle(requestKey);
    const plan = readPlan(value);
    validateTitle(plan.title);
    const old = this.rules(task.id).find((rule) => rule.requestKey === requestKey);
    if (old) {
      if (old.targetRevision !== task.targetRevision || JSON.stringify([old.trigger, old.expiresAt, old.title]) !== JSON.stringify([plan.trigger, plan.expiresAt, plan.title])) {
        throw new AppError('wake_key_conflict', 409);
      }
      return this.detail(task.id).rules.find((rule) => rule.id === old.id)!;
    }
    if (this.rules(task.id).length >= 20) throw new AppError('wake_rule_limit', 429);
    const id = randomUUID(), data = this.bind(task, plan);
    this.store.db.prepare("INSERT INTO wake_rules VALUES(?,?,?,?,?,'active',?)").run(id, task.id, task.sessionId, requestKey, randomUUID(), JSON.stringify(data));
    return this.detail(task.id).rules.find((rule) => rule.id === id)!;
  }

  change(task: DevelopmentTask, id: string, raw: unknown, validateTitle: (title: string) => void) {
    const value = strictFields(raw, ['decision', 'sessionId', 'targetRevision', 'version', 'trigger', 'expiresAt', 'action']);
    const old = this.rule(id);
    if (!old || old.taskId !== task.id) throw new AppError('wake_not_found', 404);
    if (value.sessionId !== task.sessionId || value.version !== old.version) throw new AppError('wake_rule_stale', 409);
    if (value.decision === 'pause_wake' && value.trigger === undefined && value.action === undefined && value.expiresAt === undefined && value.targetRevision === undefined) {
      this.store.db.prepare("UPDATE wake_rules SET status='paused',version=? WHERE id=?").run(randomUUID(), id);
      this.cancelUnsent(id, 'rule_paused');
    } else if (value.decision === 'replace_wake' && value.targetRevision === task.targetRevision) {
      const plan = readPlan(value);
      validateTitle(plan.title);
      const data = this.bind(task, plan);
      this.store.db.prepare("UPDATE wake_rules SET version=?,status='active',payload=? WHERE id=?").run(randomUUID(), JSON.stringify(data), id);
      this.cancelUnsent(id, 'rule_changed');
    } else throw new AppError('wake_confirmation_required', 409);
    return this.detail(task.id).rules.find((rule) => rule.id === id)!;
  }

  private cancelUnsent(ruleId: string, reason: string): void {
    this.store.db.prepare("UPDATE wake_occurrences SET status='cancelled',reason=? WHERE ruleId=? AND status='pending'").run(reason, ruleId);
  }

  private unavailable(rule: Rule, task?: DevelopmentTask): string | null {
    if (rule.status === 'paused') return 'rule_paused';
    if (Date.parse(rule.expiresAt) <= this.now()) return 'rule_expired';
    const owner = task ?? this.liveTask(rule.taskId);
    if (!owner || owner.status === 'stopped') return 'task_stopped';
    if (owner.id !== rule.taskId || owner.sessionId !== rule.sessionId || owner.threadId !== rule.threadId || owner.targetRevision !== rule.targetRevision) return 'target_changed';
    const grant = this.store.permissions.get(scope);
    if (!grant.granted || grant.version !== rule.permissionVersion || this.store.life.revision() !== rule.memoryRevision ||
      !this.store.permissions.check('development', owner.id, scope)) return 'authorization_changed';
    return null;
  }

  private liveTask(id: string): DevelopmentTask | undefined {
    const row = this.store.db.prepare(`SELECT t.payload,t.status FROM development_tasks t
      JOIN sessions s ON s.id=t.sessionId WHERE t.id=? AND s.deletedAt IS NULL`).get(id) as { payload: string; status: DevelopmentTask['status'] } | undefined;
    return row && { ...JSON.parse(row.payload) as DevelopmentTask, status: row.status };
  }

  private record(rule: { id: string; version: string; taskId: string | null; sessionId: string }, key: string): string[] {
    const id = randomUUID();
    const result = this.store.db.prepare(`INSERT INTO wake_occurrences VALUES(?,?,?,?,?,?,'pending',NULL,NULL,?)
      ON CONFLICT(ruleId,ruleVersion,key) DO NOTHING`).run(id, rule.id, rule.version, rule.taskId, rule.sessionId, key, this.now());
    return Number(result.changes) ? [id] : [];
  }

  /** Trusted in-process synthetic source. The public task routes cannot post observations. */
  observeSynthetic(revision: number, value: string): void {
    if (!Number.isSafeInteger(revision) || revision <= 0 || !/^[a-z0-9_-]{1,80}$/.test(value)) throw new AppError('invalid_wake_observation');
    this.store.atomic(() => {
      const previous = this.store.db.prepare('SELECT revision,value FROM wake_source WHERE id=?').get(WAKE_SOURCE) as { revision: number; value: string };
      if (revision < previous.revision) return;
      if (revision === previous.revision) {
        if (value !== previous.value) throw new AppError('wake_observation_conflict', 409);
        return;
      }
      this.store.db.prepare('UPDATE wake_source SET revision=?,value=? WHERE id=?').run(revision, value, WAKE_SOURCE);
      if (value === previous.value) return;
      for (const rule of this.rules()) {
        if (rule.trigger.kind === 'event' && !this.unavailable(rule)) this.record(rule, `event:${WAKE_SOURCE}:${revision}`);
      }
    });
  }

  tick(): void {
    this.store.atomic(() => {
      for (const rule of this.rules()) {
        const reason = this.unavailable(rule);
        if (rule.trigger.kind === 'at' && Date.parse(rule.trigger.at) <= this.now() && (!reason || reason === 'rule_expired') &&
          !this.store.db.prepare('SELECT 1 FROM wake_occurrences WHERE ruleId=? AND ruleVersion=?').get(rule.id, rule.version)) this.record(rule, `at:${rule.trigger.at}`);
        if (reason) this.cancelUnsent(rule.id, reason);
      }
    });
  }

  next(taskId: string): Occurrence | undefined {
    return this.store.db.prepare("SELECT * FROM wake_occurrences WHERE taskId=? AND status='pending' ORDER BY rowid LIMIT 1").get(taskId) as Occurrence | undefined;
  }

  get(id: string): Occurrence | undefined {
    return this.store.db.prepare('SELECT * FROM wake_occurrences WHERE id=?').get(id) as Occurrence | undefined;
  }

  check(occurrence: Occurrence, task: DevelopmentTask): { reason: string } | { title: string } {
    const rule = this.rule(occurrence.ruleId);
    if (rule?.status === 'paused') return { reason: 'rule_paused' };
    if (!rule || rule.version !== occurrence.ruleVersion) return { reason: 'rule_changed' };
    const reason = this.unavailable(rule, task);
    return reason ? { reason } : { title: rule.title };
  }

  set(id: string, status: WakeStatus, reason: string | null = null, instructionId?: string): void {
    this.store.db.prepare('UPDATE wake_occurrences SET status=?,reason=?,instructionId=COALESCE(?,instructionId) WHERE id=?')
      .run(status, reason, instructionId ?? null, id);
  }

  stopTask(taskId: string): void {
    this.store.db.prepare("UPDATE wake_rules SET status='paused' WHERE taskId=?").run(taskId);
    this.store.db.prepare("UPDATE wake_occurrences SET status='cancelled',reason='task_stopped' WHERE taskId=? AND status='pending'").run(taskId);
    this.store.db.prepare("UPDATE wake_occurrences SET status='unknown',reason='task_stopped' WHERE taskId=? AND status='dispatching'").run(taskId);
    this.store.db.prepare("UPDATE wake_occurrences SET status='held',reason='task_stopped' WHERE taskId=? AND status='received'").run(taskId);
  }
}
