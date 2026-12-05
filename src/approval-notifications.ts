import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { localCalendar } from './calendar.js';
import { houyutingApprovalState, houyutingOrigin, houyutingProjection } from './development-sample.js';
import { AppError } from './errors.js';
import type { DeliveryMessage, DeliveryRecord } from './delivery.js';
import type { DevelopmentTask } from './development.js';
import type { ApprovalRecord, StateStore } from './state.js';

export const APPROVAL_NOTIFICATION_KIND = 'approval_notification';
const TITLE = 'Sonetto';
const BODY = '有一项操作需要你决定。';
const digest = (bearer: string) => createHash('sha256').update(bearer).digest('hex');
function credentialHash(authorization: string | undefined) {
  const bearer = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(authorization ?? '')?.[1];
  return bearer && digest(bearer);
}

export type ApprovalNotificationRef = {
  approvalId: string; version: string; expiresAt: number; sourceTurnId: string;
} & ({ taskId: string; origin?: undefined } | { origin: 'phone' });
export interface ApprovalAlert {
  deliveryId: string; title: string; body: string;
  kind?: 'project' | 'phone_approval';
}
export interface ApprovalNotificationTransport {
  /** Absolute UTC deadline used to bound the provider's requested cache duration. */
  expiresAt: number;
  signal: AbortSignal;
  /** Revalidate after preparation such as OAuth, immediately before each push request. */
  assertEligible(): void;
}
export interface ApprovalNotificationChannel {
  /** Set only when every provider request requires a successful assertEligible callback. */
  readonly checksBeforeProviderSend?: true;
  /** Bound retries by the transport cutoff and use the opaque deliveryId for provider deduplication. */
  send(recipientId: string, alert: ApprovalAlert, transport: ApprovalNotificationTransport): Promise<{ status: 'accepted' | 'cancelled' }>;
}
interface Installation { id: string; sessionId: string }

/** Local pairing and scoped resolution for the candidate prior to provider integration. */
export class ApprovalNotifications {
  constructor(private readonly store: StateStore, private readonly now = Date.now) {}

  // Trusted installation entry point. No unauthenticated HTTP API issues a credential.
  provision(sessionId: string, decision: 'opt_in'): { deviceId: string; bearer: string } {
    if (decision !== 'opt_in') throw new AppError('approval_notification_opt_in_required', 409);
    return this.store.atomic(() => {
      const session = this.store.session(sessionId);
      if (session.archived) throw new AppError('approval_notification_session_archived', 409);
      const deviceId = randomUUID(), bearer = randomBytes(32).toString('base64url');
      this.store.db.prepare('INSERT INTO approval_installations VALUES(?,?,?,?)').run(deviceId, sessionId, digest(bearer), this.now());
      return { deviceId, bearer };
    });
  }
  rotateCredential(deviceId: string): { deviceId: string; bearer: string } {
    const bearer = randomBytes(32).toString('base64url');
    const changed = this.store.db.prepare('UPDATE approval_installations SET bearerHash=? WHERE id=?')
      .run(digest(bearer), deviceId);
    if (!changed.changes) throw new AppError('approval_notification_installation_not_found', 404);
    return { deviceId, bearer };
  }

  optOut(deviceId: string): void {
    this.store.atomic(() => {
      this.store.db.prepare(`INSERT OR IGNORE INTO approval_push_revocations(bearerHash)
        SELECT bearerHash FROM approval_installations WHERE id=?`).run(deviceId);
      this.store.db.prepare('DELETE FROM approval_installations WHERE id=?').run(deviceId);
      this.cancelOutstanding(deviceId, true);
    });
  }

  /** Called inside the transaction that disables delivery. Already accepted notifications keep their original receipt. */
  cancelOutstanding(deviceId: string, includeProjects = false): void {
    const outstanding = `deviceId=? AND status IN ('pending','attempting') AND messageId IN
      (SELECT id FROM delivery_messages WHERE kind IN (?,?))`;
    const args = [deviceId, APPROVAL_NOTIFICATION_KIND, includeProjects ? 'project' : null] as const;
    this.store.db.prepare(`UPDATE delivery_attempts SET status='interrupted',finishedAt=? WHERE status='started' AND id IN
      (SELECT attemptId FROM delivery_outbox WHERE ${outstanding})`).run(this.now(), ...args);
    this.store.db.prepare(`UPDATE delivery_outbox SET status='cancelled',leaseUntil=NULL WHERE ${outstanding}`).run(...args);
  }

  revoked(authorization: string | undefined): boolean {
    const hash = credentialHash(authorization);
    return Boolean(hash && this.store.db.prepare('SELECT 1 FROM approval_push_revocations WHERE bearerHash=?').get(hash));
  }
  enqueue(task: DevelopmentTask, approval: ApprovalRecord, timeZone: string): void {
    if (!task.sourceTurnId || task.houyuting?.approval?.id !== approval.id || approval.sessionId !== task.sessionId || approval.status !== 'pending') return;
    this.enqueueRef(task.sessionId, { approvalId: approval.id, version: approval.version, expiresAt: approval.expiresAt,
      taskId: task.id, sourceTurnId: task.sourceTurnId }, timeZone);
  }
  enqueuePhone(approval: ApprovalRecord, sourceTurnId: string, timeZone: string): void {
    this.enqueueRef(approval.sessionId, { approvalId: approval.id, version: approval.version, expiresAt: approval.expiresAt,
      sourceTurnId, origin: 'phone' }, timeZone);
  }
  private enqueueRef(sessionId: string, reference: ApprovalNotificationRef, timeZone: string): void {
    const devices = this.store.db.prepare('SELECT id FROM approval_installations WHERE sessionId=?').all(sessionId) as { id: string }[];
    const calendar = localCalendar(reference.expiresAt, timeZone);
    for (const { id } of devices) {
      this.store.delivery.enqueueApproval({ kind: APPROVAL_NOTIFICATION_KIND, stableKey: `approval:${reference.approvalId}:${reference.version}`,
        sessionId, title: TITLE, text: BODY, date: calendar.date, timeZone, expiryTime: calendar.time,
        approvalNotification: reference }, id);
    }
  }
  private installation(deviceId: string): Installation | undefined {
    return this.store.db.prepare(`SELECT i.id,i.sessionId FROM approval_installations i LEFT JOIN approval_hms_preferences p ON p.deviceId=i.id
      WHERE i.id=? AND COALESCE(p.enabled,1)=1`).get(deviceId) as Installation | undefined;
  }
  private taskFor(message: DeliveryMessage) {
    const ref = message.kind === APPROVAL_NOTIFICATION_KIND && message.approvalNotification;
    if (!ref || ref.origin === 'phone') return;
    const row = this.store.db.prepare(`SELECT t.payload,t.status,t.version FROM development_tasks t JOIN sessions s ON s.id=t.sessionId
      WHERE t.id=? AND t.sessionId=? AND s.deletedAt IS NULL`).get(ref.taskId, message.sessionId) as
      { payload: string; status: DevelopmentTask['status']; version: string } | undefined;
    if (!row) return;
    const task = { ...JSON.parse(row.payload) as DevelopmentTask, status: row.status, version: row.version };
    if (task.sourceTurnId !== ref.sourceTurnId || task.sessionId !== message.sessionId || task.houyuting?.approval?.id !== ref.approvalId) return;
    return { task, ref };
  }
  private phoneFor(message: DeliveryMessage) {
    const ref = message.approvalNotification;
    if (message.kind !== APPROVAL_NOTIFICATION_KIND || ref?.origin !== 'phone') return;
    const source = this.store.db.prepare(`SELECT o.id, s.archived FROM approvals a
      JOIN operations o ON o.id=a.operationId JOIN turns t ON t.id=o.turnId JOIN sessions s ON s.id=t.sessionId
      LEFT JOIN turn_annotations n ON n.turnId=t.id
      WHERE a.id=? AND a.version=? AND a.expiresAt=? AND t.id=? AND a.sessionId=? AND o.sessionId=a.sessionId
        AND t.sessionId=a.sessionId AND o.risk='phone_guarded_click' AND s.deletedAt IS NULL AND n.editedAt IS NULL AND n.deletedAt IS NULL`)
      .get(ref.approvalId, ref.version, ref.expiresAt, ref.sourceTurnId, message.sessionId);
    if (!source) return;
    return { approval: this.store.approval(ref.approvalId), operation: this.store.operation(String(source.id)),
      archived: Boolean(source.archived) };
  }
  private current(message: DeliveryMessage) {
    const binding = this.taskFor(message);
    if (!binding) return;
    const { task, ref } = binding, sample = houyutingProjection(this.store, task);
    const approval = sample?.approval;
    if (!sample || !approval || sample.sourceTurnId !== ref.sourceTurnId || sample.sessionId !== message.sessionId
      || approval.id !== ref.approvalId || approval.version !== ref.version || approval.expiresAt !== ref.expiresAt) return;
    return { sample, approval };
  }
  eligibility(row: DeliveryRecord, message: DeliveryMessage,
    livePhonePreview?: (operationId: string) => boolean): 'eligible' | 'held' | 'expired' | 'cancelled' {
    const device = this.installation(row.deviceId), ref = message.approvalNotification;
    if (!ref || !device || device.sessionId !== message.sessionId) return 'cancelled';
    if (this.now() >= ref.expiresAt) return 'expired';
    if (ref.origin === 'phone') {
      const phone = this.phoneFor(message);
      if (!phone || phone.approval.status !== 'pending' || !this.store.phoneApprovalCurrent(phone.operation) ||
          !livePhonePreview?.(phone.operation.id)) return 'cancelled';
      return phone.archived ? 'held' : 'eligible';
    }
    const binding = this.taskFor(message);
    if (!binding || !houyutingOrigin(this.store, binding.task)) return 'cancelled';
    const current = houyutingApprovalState(this.store, binding.task);
    if (current.row?.version !== ref.version || current.row.expiresAt !== ref.expiresAt) return 'cancelled';
    return current.eligibility;
  }
  alert(deliveryId: string, message: DeliveryMessage): ApprovalAlert {
    return { deliveryId, title: TITLE, body: BODY,
      ...(message.approvalNotification?.origin === 'phone' ? { kind: 'phone_approval' as const } : {}) };
  }

  /** Resolve a paired push installation for read-only, redacted sync. */
  authenticate(authorization: string | undefined): Installation | undefined {
    const hash = credentialHash(authorization);
    return hash ? this.store.db.prepare('SELECT id,sessionId FROM approval_installations WHERE bearerHash=?').get(hash) as Installation | undefined : undefined;
  }

  read(deliveryId: string, authorization: string | undefined, livePhonePreview?: (operationId: string) => boolean) {
    return this.store.atomic(() => {
      const missing = () => new AppError('approval_notification_not_found', 404);
      const device = this.authenticate(authorization);
      if (!device) throw missing();
      const outbox = this.store.db.prepare(`SELECT o.messageId FROM delivery_outbox o JOIN delivery_messages m ON m.id=o.messageId
        WHERE o.id=? AND o.deviceId=? AND o.attempts>0 AND m.sessionId=? AND m.kind=?`)
        .get(deliveryId, device.id, device.sessionId, APPROVAL_NOTIFICATION_KIND) as { messageId: string } | undefined;
      if (!outbox) throw missing();
      const message = this.store.delivery.message(outbox.messageId);
      if (message.approvalNotification?.origin === 'phone') {
        const phone = this.phoneFor(message);
        if (!phone) throw missing();
        const { approval, operation, archived } = phone;
        const query = new URLSearchParams({ sessionId: approval.sessionId, turnId: operation.turnId });
        return { deliveryId, kind: 'phone_approval' as const, sessionId: approval.sessionId, sourceTurnId: operation.turnId,
          approvalId: approval.id, approvalVersion: approval.version, expiresAt: approval.expiresAt,
          approvalStatus: approval.status, operationStatus: operation.status,
          canApprove: !archived && approval.status === 'pending' && this.store.phoneApprovalCurrent(operation) &&
            Boolean(livePhonePreview?.(operation.id)),
          href: `/v1/approvals/${approval.id}?${query}` };
      }
      const current = this.current(message);
      if (!current) throw missing();
      const { sample, approval } = current;
      const query = new URLSearchParams({ mode: 'live', sessionId: sample.sessionId, sourceTurnId: sample.sourceTurnId });
      return { deliveryId, sessionId: sample.sessionId, sourceTurnId: sample.sourceTurnId, approvalId: approval.id,
        approvalVersion: approval.version, expiresAt: approval.expiresAt, approvalStatus: approval.status,
        operationStatus: sample.operation?.status ?? null, canApprove: approval.canApprove, href: `/approvals/${approval.id}?${query}` };
    });
  }
}
