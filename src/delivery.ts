import { randomUUID } from 'node:crypto';
import type { SQLInputValue } from 'node:sqlite';
import type { StateStore } from './state.js';
import { AppError } from './errors.js';
import { isClockTime, localCalendar } from './calendar.js';
import { strictFields } from './timetable-import.js';
import { shortText } from './life-state.js';
import { quietMode } from './reminder-rules.js';
import { APPROVAL_NOTIFICATION_KIND, ApprovalNotifications, type ApprovalNotificationChannel, type ApprovalNotificationRef } from './approval-notifications.js';
import { ProjectNotifications } from './project-notifications.js';

export const SIMULATED_DEVICE = 'sim-classroom';
const MOBILE_ATTEMPTS = 3;
// Parking uses the existing pending record. The worker still visits it at its approval deadline.
const ARCHIVED_APPROVAL_RETRY = Number.MAX_SAFE_INTEGER;
export type NotificationMode = 'notify' | 'in_app';
export interface QuietSettings { enabled: boolean; start: string | null; end: string | null; version: string }
export interface DeliveryMessage {
  id: string; stableKey: string; sessionId: string; kind: 'arrival' | 'briefing' | 'monitor' | 'development' | 'reminder' | 'project' | typeof APPROVAL_NOTIFICATION_KIND; title: string; text: string;
  date: string; timeZone: string; expiryTime: string; createdAt: number; reminderId?: string; subscriptionId?: string; hitId?: string; taskId?: string; artifactVersion?: string; dueAt?: number;
  wake?: { occurrenceId: string; ruleId: string; confirmedTurnId: string; source: string; revision?: number };
  approvalNotification?: ApprovalNotificationRef;
  projectNotification?: { type: 'needsAction' | 'delivered'; sourceTurnId: string };
}
export interface DeliveryRecord {
  id: string; messageId: string; deviceId: string; status: 'pending' | 'attempting' | 'accepted' | 'device_confirmed' | 'read' | 'expired' | 'cancelled';
  attempts: number; nextAttemptAt: number; leaseUntil: number | null; attemptId: string | null;
  acceptedAt: number | null; confirmedAt: number | null; readAt: number | null; mode: NotificationMode | null;
}
export function simulatedDeviceId(value: unknown): string {
  if (typeof value !== 'string' || !/^sim-[a-z0-9_-]{1,60}$/.test(value)) throw new AppError('simulated_device_required');
  return value;
}

/** Durable product inbox and outbox, owned by the same transaction as its source event. */
export class DeliveryState {
  constructor(readonly store: StateStore, private readonly now = Date.now) {
    store.db.prepare('INSERT OR IGNORE INTO quiet_settings VALUES(1,?)').run(JSON.stringify({ enabled: false, start: null, end: null, version: randomUUID() }));
  }
  private one<T>(sql: string, ...args: SQLInputValue[]): T | undefined { return this.store.db.prepare(sql).get(...args) as T | undefined; }
  quiet(): QuietSettings { return JSON.parse(this.one<{ payload: string }>('SELECT payload FROM quiet_settings WHERE singleton=1')!.payload) as QuietSettings; }
  setQuiet(raw: unknown): QuietSettings {
    const value = strictFields(raw, ['sessionId', 'version', 'decision', 'enabled', 'start', 'end']);
    return this.store.atomic(() => {
      this.store.session(shortText(value.sessionId));
      if (value.decision !== 'confirm' || value.version !== this.quiet().version) throw new AppError('quiet_stale_or_unconfirmed', 409);
      if (typeof value.enabled !== 'boolean' || (value.enabled && (!isClockTime(value.start) || !isClockTime(value.end) || value.start === value.end))) throw new AppError('invalid_quiet_hours');
      const settings: QuietSettings = { enabled: value.enabled, start: value.enabled ? value.start as string : null,
        end: value.enabled ? value.end as string : null, version: randomUUID() };
      this.store.db.prepare('UPDATE quiet_settings SET payload=? WHERE singleton=1').run(JSON.stringify(settings));
      return settings;
    });
  }
  enqueue(value: Omit<DeliveryMessage, 'id' | 'createdAt'>, deviceId = SIMULATED_DEVICE): DeliveryMessage {
    simulatedDeviceId(deviceId);
    if (value.kind === APPROVAL_NOTIFICATION_KIND) throw new AppError('approval_notification_recipient_required', 409);
    return this.save(value, deviceId);
  }
  enqueueApproval(value: Omit<DeliveryMessage, 'id' | 'createdAt'> & { kind: typeof APPROVAL_NOTIFICATION_KIND; approvalNotification: ApprovalNotificationRef }, deviceId: string): void {
    this.store.atomic(() => {
      const recipient = this.one<{ enabled: number }>(`SELECT COALESCE(p.enabled,1) AS enabled FROM approval_installations i
        LEFT JOIN approval_hms_preferences p ON p.deviceId=i.id WHERE i.id=? AND i.sessionId=?`, deviceId, value.sessionId);
      if (!recipient) throw new AppError('approval_notification_recipient_required', 409);
      this.save(value, deviceId, recipient.enabled ? 'pending' : 'cancelled');
    });
  }
  enqueueProject(value: Omit<DeliveryMessage, 'id' | 'createdAt'> & {kind:'project'}, deviceId?: string) {
    return this.store.atomic(()=>{
      this.save(value,SIMULATED_DEVICE);
      if (deviceId && this.one('SELECT 1 FROM approval_installations WHERE id=?',deviceId)) this.save(value,deviceId);
    });
  }
  resumeArchivedApprovals(sessionId: string): void {
    this.store.db.prepare(`UPDATE delivery_outbox SET nextAttemptAt=? WHERE status='pending' AND nextAttemptAt=?
      AND messageId IN (SELECT id FROM delivery_messages WHERE kind=? AND sessionId=?)`)
      .run(this.now(), ARCHIVED_APPROVAL_RETRY, APPROVAL_NOTIFICATION_KIND, sessionId);
  }
  private save(value: Omit<DeliveryMessage, 'id' | 'createdAt'>, deviceId: string, status: 'pending' | 'cancelled' = 'pending'): DeliveryMessage {
    value = JSON.parse(JSON.stringify(value, (_key, item: unknown) => typeof item === 'string' ? this.store.life.protectedText(item) : item)) as typeof value;
    return this.store.atomic(() => {
      this.store.session(value.sessionId);
      const old = this.one<{ payload: string }>('SELECT payload FROM delivery_messages WHERE stableKey=?', value.stableKey);
      if (old) {
        const message = JSON.parse(old.payload) as DeliveryMessage;
        if (Object.entries(value).some(([key, field]) => JSON.stringify(field) !== JSON.stringify(message[key as keyof DeliveryMessage]))) throw new AppError('delivery_key_conflict', 409);
        this.store.db.prepare('INSERT INTO delivery_outbox(id,messageId,deviceId,status,nextAttemptAt) VALUES(?,?,?,?,?) ON CONFLICT(messageId,deviceId) DO NOTHING')
          .run(randomUUID(), message.id, deviceId, status, this.now());
        return message;
      }
      const message: DeliveryMessage = { ...value, id: randomUUID(), createdAt: this.now() };
      this.store.db.prepare('INSERT INTO delivery_messages VALUES(?,?,?,?,?,?)').run(message.id, value.stableKey, value.sessionId, value.kind, JSON.stringify(message), message.createdAt);
      this.store.db.prepare('INSERT INTO delivery_outbox(id,messageId,deviceId,status,nextAttemptAt) VALUES(?,?,?,?,?)').run(randomUUID(), message.id, deviceId, status, this.now());
      return message;
    });
  }
  message(id: string): DeliveryMessage {
    const row = this.one<{ payload: string }>('SELECT payload FROM delivery_messages WHERE id=?', id);
    if (!row) throw new AppError('message_not_found', 404);
    return JSON.parse(row.payload) as DeliveryMessage;
  }
  record(id: string): DeliveryRecord {
    const row = this.one<DeliveryRecord>('SELECT * FROM delivery_outbox WHERE id=?', id);
    if (!row) throw new AppError('delivery_not_found', 404);
    return row;
  }
  records(sessionId?: string) {
    if (sessionId) this.store.session(sessionId);
    return (this.store.db.prepare(`SELECT o.* FROM delivery_outbox o JOIN delivery_messages m ON m.id=o.messageId
      JOIN sessions s ON s.id=m.sessionId WHERE s.deletedAt IS NULL AND m.kind!=? AND (m.kind!='project' OR o.deviceId LIKE 'sim-%')
      ${sessionId ? 'AND m.sessionId=?' : ''} ORDER BY m.rowid DESC LIMIT 200`).all(APPROVAL_NOTIFICATION_KIND, ...(sessionId ? [sessionId] : [])) as unknown as DeliveryRecord[])
      .map((row) => ({ ...row, message: this.message(row.messageId), history: this.store.db.prepare('SELECT * FROM delivery_attempts WHERE deliveryId=? ORDER BY rowid').all(row.id) }));
  }
  detail(id: string, sessionId: string) {
    this.store.session(sessionId);
    const row = this.record(id), message = this.message(row.messageId);
    if (message.sessionId !== sessionId || message.kind === APPROVAL_NOTIFICATION_KIND || (message.kind==='project' && !row.deviceId.startsWith('sim-')))
      throw new AppError('delivery_not_found', 404);
    return { ...row, message, history: this.store.db.prepare('SELECT * FROM delivery_attempts WHERE deliveryId=? ORDER BY rowid').all(id) };
  }
  acknowledge(id: string, raw: unknown): DeliveryRecord {
    const value = strictFields(raw, ['deviceId', 'decision']);
    const deviceId = simulatedDeviceId(value.deviceId);
    return this.store.atomic(() => {
      const row = this.record(id);
      if (row.deviceId !== deviceId || !['device_confirmed', 'read'].includes(String(value.decision))) throw new AppError('invalid_delivery_ack');
      this.store.session(this.message(row.messageId).sessionId);
      // An acknowledgement must correspond to a real channel inbox entry, including a send-before-crash.
      const receipt = this.one<{ acceptedAt: number }>('SELECT acceptedAt FROM simulated_inbox WHERE id=? AND deviceId=?', id, deviceId);
      if (!receipt) throw new AppError('delivery_not_received', 409);
      if (['cancelled', 'expired'].includes(row.status)) return row;
      const status = value.decision === 'read' || row.status === 'read' ? 'read' : 'device_confirmed';
      this.store.db.prepare('UPDATE delivery_outbox SET status=?,acceptedAt=COALESCE(acceptedAt,?),confirmedAt=COALESCE(confirmedAt,?),readAt=CASE WHEN ?=\'read\' THEN COALESCE(readAt,?) ELSE readAt END,leaseUntil=NULL WHERE id=?')
        .run(status, receipt.acceptedAt, this.now(), status, this.now(), id);
      return this.record(id);
    });
  }
  inbox(deviceId: string) {
    simulatedDeviceId(deviceId);
    return (this.store.db.prepare(`SELECT i.* FROM simulated_inbox i JOIN delivery_outbox o ON o.id=i.id
      JOIN delivery_messages m ON m.id=o.messageId JOIN sessions s ON s.id=m.sessionId
      WHERE i.deviceId=? AND s.deletedAt IS NULL AND o.status NOT IN ('cancelled','expired') ORDER BY i.rowid`).all(deviceId) as unknown as { id: string; payload: string; mode: NotificationMode; acceptedAt: number }[])
      .map((row) => ({ id: row.id, message: JSON.parse(row.payload) as DeliveryMessage, mode: row.mode, acceptedAt: row.acceptedAt }))
      .map(row => row.message.kind === 'reminder' && (!Number.isFinite(row.message.dueAt) || this.now() >= row.message.dueAt! + 60_000) ? {...row,mode:'in_app' as NotificationMode} : row)
      .filter((row) => { if(row.message.kind==='reminder')return true; const local = localCalendar(this.now(), row.message.timeZone); return local.date < row.message.date || (local.date === row.message.date && local.time < row.message.expiryTime); });
  }
  recover(): void {
    this.store.atomic(() => {
      this.store.db.prepare("UPDATE delivery_attempts SET status='interrupted',finishedAt=? WHERE status='started'").run(this.now());
      this.store.db.prepare("UPDATE delivery_outbox SET status='pending',nextAttemptAt=?,leaseUntil=NULL,attemptId=NULL WHERE status='attempting'").run(this.now());
    });
  }
}

export interface DeliveryChannel {
  /** Must deduplicate by delivery.id and honor cancellation/timeouts before accepting. */
  send(delivery: DeliveryRecord, message: DeliveryMessage, mode: NotificationMode, signal: AbortSignal): Promise<{ status: 'accepted' }>;
}
/** No external sends. Acceptance survives worker/process restarts and is separate from device acknowledgement. */
export class SimulatedChannel implements DeliveryChannel {
  constructor(private readonly state: DeliveryState, private readonly now = Date.now) {}
  async send(delivery: DeliveryRecord, message: DeliveryMessage, mode: NotificationMode, signal: AbortSignal): Promise<{ status: 'accepted' }> {
    signal.throwIfAborted();
    this.state.store.atomic(() => {
      const current = this.state.record(delivery.id);
      if (current.status !== 'attempting' || current.attemptId !== delivery.attemptId) throw new AppError('delivery_cancelled_or_reclaimed');
      this.state.store.session(message.sessionId);
      this.state.store.db.prepare('INSERT OR IGNORE INTO simulated_inbox VALUES(?,?,?,?,?)')
        .run(delivery.id, delivery.deviceId, JSON.stringify(message), mode, this.now());
    });
    return { status: 'accepted' };
  }
}

export class DeliveryWorker {
  private running: Promise<void> | undefined;
  private timer: NodeJS.Timeout | undefined;
  private stopping = false;
  private started = false;
  private readonly lifetime = new AbortController();
  private readonly approvals: ApprovalNotifications;
  private readonly projects: ProjectNotifications;
  private activeApproval: { deviceId: string; controller: AbortController } | undefined;
  private livePhoneApprovalPreview: ((operationId: string) => boolean) | undefined;
  constructor(readonly state: DeliveryState, private readonly channel: DeliveryChannel = new SimulatedChannel(state), private readonly now = Date.now,
    private readonly approvalChannel?: ApprovalNotificationChannel,
    private readonly projectPush?: {installation:string;channel:ApprovalNotificationChannel}) {
    this.approvals = new ApprovalNotifications(state.store, now);
    this.projects = new ProjectNotifications(state.store, now);
  }
  attachPhoneApprovalPreview(preview: ((operationId: string) => boolean) | undefined): void {
    this.livePhoneApprovalPreview = preview;
  }
  abortApprovalDelivery(deviceId: string): void {
    if (this.activeApproval?.deviceId === deviceId) this.activeApproval.controller.abort();
  }
  tick(): Promise<void> {
    if (this.stopping) return Promise.resolve();
    if (this.running) return this.running;
    this.running = this.dispatch().finally(() => { this.running = undefined; });
    return this.running;
  }
  private async dispatch(): Promise<void> {
    for (let count = 0; count < 100 && !this.stopping; ++count) {
      const claimed = this.state.store.atomic(() => {
        const row = this.state.store.db.prepare(`SELECT o.* FROM delivery_outbox o JOIN delivery_messages m ON m.id=o.messageId WHERE
          ((o.status IN ('pending','accepted') AND o.nextAttemptAt<=?) OR (o.status='attempting' AND o.leaseUntil<=?)
            OR (m.kind=? AND o.status='pending' AND (json_extract(m.payload,'$.approvalNotification.expiresAt')<=?
              OR (o.nextAttemptAt=? AND EXISTS(SELECT 1 FROM approvals a
                WHERE a.id=json_extract(m.payload,'$.approvalNotification.approvalId') AND a.status!='pending')))))
          AND (m.kind!=? OR (?=1 AND o.status!='accepted'))
          AND (m.kind!='project' OR o.deviceId LIKE 'sim-%' OR (o.deviceId=? AND o.status!='accepted'))
          ORDER BY o.rowid LIMIT 1`).get(this.now(), this.now(),
            APPROVAL_NOTIFICATION_KIND, this.now(), ARCHIVED_APPROVAL_RETRY, APPROVAL_NOTIFICATION_KIND,
            Number(Boolean(this.approvalChannel)), this.projectPush?.installation??null) as DeliveryRecord | undefined;
        if (!row) return;
        const message = this.state.message(row.messageId);
        const isApproval = message.kind === APPROVAL_NOTIFICATION_KIND;
        const isProjectPush = message.kind==='project' && row.deviceId===this.projectPush?.installation;
        if (isApproval || isProjectPush) {
          const eligibility = isApproval ? this.approvals.eligibility(row,message,this.livePhoneApprovalPreview)
            : this.projects.eligibility(row,message);
          if (eligibility !== 'eligible' || row.attempts >= MOBILE_ATTEMPTS) {
            if (row.attemptId) this.state.store.db.prepare("UPDATE delivery_attempts SET status='interrupted',finishedAt=? WHERE id=? AND status='started'").run(this.now(), row.attemptId);
            if (eligibility === 'held' && row.attempts < MOBILE_ATTEMPTS)
              this.state.store.db.prepare("UPDATE delivery_outbox SET status='pending',nextAttemptAt=?,leaseUntil=NULL WHERE id=?")
                .run(isApproval ? ARCHIVED_APPROVAL_RETRY : this.now()+60_000, row.id);
            else this.state.store.db.prepare('UPDATE delivery_outbox SET status=?,leaseUntil=NULL WHERE id=?')
              .run(eligibility === 'expired' ? 'expired' : 'cancelled', row.id);
            return 'continue';
          }
        }
        try { this.state.store.session(message.sessionId); }
        catch { this.state.store.db.prepare("UPDATE delivery_outbox SET status='cancelled',leaseUntil=NULL WHERE id=?").run(row.id); return 'continue'; }
        const local = localCalendar(this.now(), message.timeZone);
        if (!isApproval && message.kind !== 'reminder' && (local.date > message.date || (local.date === message.date && local.time >= message.expiryTime))) {
          this.state.store.db.prepare("UPDATE delivery_outbox SET status='expired',leaseUntil=NULL WHERE id=?").run(row.id); return 'continue';
        }
        if (row.attemptId) this.state.store.db.prepare("UPDATE delivery_attempts SET status='interrupted',finishedAt=? WHERE id=? AND status='started'").run(this.now(), row.attemptId);
        const mode = isApproval || message.kind === 'briefing' ? 'notify'
          : message.kind === 'reminder' && (!Number.isFinite(message.dueAt) || this.now() >= message.dueAt! + 60_000) ? 'in_app' : quietMode(this.state.quiet(), local.time);
        if (isProjectPush && mode==='in_app') {
          this.state.store.db.prepare("UPDATE delivery_outbox SET status='pending',nextAttemptAt=?,leaseUntil=NULL WHERE id=?").run(this.now()+60_000,row.id);
          return 'continue';
        }
        const attemptId = randomUUID();
        this.state.store.db.prepare("UPDATE delivery_outbox SET status='attempting',attempts=attempts+1,attemptId=?,leaseUntil=?,mode=? WHERE id=?")
          .run(attemptId, this.now() + 15_000, mode, row.id);
        this.state.store.db.prepare("INSERT INTO delivery_attempts(id,deliveryId,startedAt,status,mode) VALUES(?,?,?,'started',?)").run(attemptId, row.id, this.now(), mode);
        return { row: this.state.record(row.id), message, mode, attemptId, isApproval, isProjectPush };
      });
      if (!claimed) break;
      if (claimed === 'continue') continue;
      const { row, message, mode, attemptId, isApproval, isProjectPush } = claimed;
      const isMobile = isApproval || isProjectPush;
      const mobileChannel=isApproval ? this.approvalChannel : this.projectPush?.channel;
      const eligible = (live: DeliveryRecord) => isApproval ? this.approvals.eligibility(live,message,this.livePhoneApprovalPreview)
        : this.projects.eligibility(live,message);
      let status: 'accepted' | 'failed' = 'failed';
      let blocked: 'held' | 'expired' | 'cancelled' | undefined;
      let providerAuthorized = false;
      const expiresAt=isApproval ? message.approvalNotification!.expiresAt : isProjectPush ? this.projects.expiresAt(message) : this.now()+5000;
      const timeout = Math.max(0, Math.min(5000, expiresAt-this.now()));
      const signals = [this.lifetime.signal, AbortSignal.timeout(timeout)];
      if (isApproval) {
        const controller = new AbortController();
        this.activeApproval = { deviceId: row.deviceId, controller };
        signals.push(controller.signal);
      }
      const signal = AbortSignal.any(signals);
      try {
        signal.throwIfAborted();
        const outcome = await new Promise<'accepted' | 'cancelled'>((resolve, reject) => {
          const aborted = () => reject(new AppError('delivery_timeout'));
          signal.addEventListener('abort', aborted, { once: true });
          Promise.resolve().then(() => {
            signal.throwIfAborted();
            if (!isMobile) return this.channel.send(row, message, mode, signal);
            const assertEligible = () => {
              signal.throwIfAborted();
              const live = this.state.record(row.id);
              if (live.status !== 'attempting' || live.attemptId !== attemptId) throw new AppError('delivery_cancelled_or_reclaimed');
              const eligibility = eligible(live);
              if (eligibility !== 'eligible') { blocked = eligibility; throw new AppError('approval_notification_closed'); }
            };
            assertEligible();
            const alert=isApproval ? this.approvals.alert(row.id,message) : this.projects.alert(row.id,message);
            return mobileChannel!.send(row.deviceId, alert, {
              expiresAt, signal,
              assertEligible: () => { assertEligible(); providerAuthorized = true; },
            });
          }).then((result) => {
            if (result.status !== 'accepted' && !(isMobile && result.status === 'cancelled')) throw new AppError('invalid_channel_receipt');
            resolve(result.status);
          }).catch(reject).finally(() => signal.removeEventListener('abort', aborted));
        });
        if (outcome === 'accepted') status = 'accepted';
        else blocked ??= 'cancelled';
      } catch { /* No raw channel errors, request headers or message contents in logs. */ }
      finally { if (isApproval) this.activeApproval = undefined; }
      this.state.store.atomic(() => {
        let eligibility: ReturnType<ApprovalNotifications['eligibility']> | undefined;
        if (isMobile && status !== 'accepted' && (blocked === 'held'
          || (!blocked && !providerAuthorized && mobileChannel?.checksBeforeProviderSend))) {
          const live = this.state.record(row.id);
          if (live.status === 'attempting' && live.attemptId === attemptId) {
            eligibility = eligible(live);
            if (eligibility === 'held') blocked = 'held';
          }
        }
        const unattempted = status !== 'accepted' && blocked === 'held' && !providerAuthorized;
        this.state.store.db.prepare("UPDATE delivery_attempts SET status=?,finishedAt=? WHERE id=? AND status='started'")
          .run(unattempted ? 'interrupted' : status, this.now(), attemptId);
        if (status !== 'accepted' && blocked === 'held') {
          if (!eligibility) return;
          const nextStatus = eligibility === 'expired' || eligibility === 'cancelled' ? eligibility
            : row.attempts - Number(unattempted) >= MOBILE_ATTEMPTS ? 'cancelled' : 'pending';
          this.state.store.db.prepare(`UPDATE delivery_outbox SET status=?,nextAttemptAt=?,leaseUntil=NULL,attempts=attempts-?,attemptId=NULL
            WHERE id=? AND status='attempting' AND attemptId=?`)
            .run(nextStatus, eligibility === 'held' ? (isApproval ? ARCHIVED_APPROVAL_RETRY : this.now()+60_000) : this.now(), Number(unattempted), row.id, attemptId);
          return;
        }
        const next = this.now() + (status === 'accepted' ? 30_000 : Math.min(60_000, 1000 * 2 ** Math.min(6, row.attempts - 1)));
        const nextStatus = status === 'accepted' ? 'accepted' : blocked ?? (isMobile && row.attempts >= MOBILE_ATTEMPTS ? 'cancelled' : 'pending');
        const retryAt = status === 'accepted' && (isApproval || message.kind === 'project' || (message.kind === 'reminder' && mode === 'in_app')) ? Number.MAX_SAFE_INTEGER : next;
        this.state.store.db.prepare(`UPDATE delivery_outbox SET status=?,nextAttemptAt=?,leaseUntil=NULL,
          acceptedAt=CASE WHEN ?='accepted' THEN COALESCE(acceptedAt,?) ELSE acceptedAt END WHERE id=? AND status='attempting' AND attemptId=?`)
          .run(nextStatus, retryAt, status, this.now(), row.id, attemptId);
      });
    }
  }
  async start(): Promise<void> {
    if (this.started || this.stopping) throw new AppError('delivery_worker_unavailable', 503);
    this.started = true; this.state.recover(); await this.tick(); this.schedule();
  }
  private schedule() { if (!this.stopping) { this.timer = setTimeout(() => { void this.tick().catch(() => {}).finally(() => this.schedule()); }, 1000); this.timer.unref(); } }
  async close(): Promise<void> { this.stopping = true; clearTimeout(this.timer); this.lifetime.abort(); await this.running; }
}
