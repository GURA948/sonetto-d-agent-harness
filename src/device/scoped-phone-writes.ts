import { createHash, randomUUID } from 'node:crypto';
import { AppError } from '../errors.js';
import { PhoneError, type PhoneDisplayProposal } from '../phone-bridge.js';
import { PHONE_SCREEN_OBSERVATION_MAX_AGE_MS, type PhoneWriteAuthorizer } from '../phone-authorization.js';
import { createdPhoneDisplay, type PhoneDisplayCreate } from '../phone-display.js';
import { SqlitePhoneWriteJournal } from '../phone-write-journal.js';
import type { StateStore } from '../state.js';
import { PhoneNodeTransport, SCOPED_DISPLAY_REVISION, type ScopedPhoneTarget } from './phone-node-transport.js';
import { SqliteNodeWriteJournal } from './write-journal.js';

type TurnSource = { sessionId: string; turnId: string };
type StatusRead = { target: ScopedPhoneTarget; statusId: string; expiresAt: number };

function isInactive(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const display = (value as { virtualDisplay?: unknown }).virtualDisplay;
  return !!display && typeof display === 'object' && !Array.isArray(display) &&
    (display as { active?: unknown }).active === false && (display as { displayId?: unknown }).displayId === null;
}

/** Uses ordinary H's controller and listener. Owns only this fixed display action and its write facts. */
export class ScopedPhoneWrites {
  readonly #legacy: SqlitePhoneWriteJournal;
  readonly #journal: SqliteNodeWriteJournal;
  readonly #statusReads = new Map<string, StatusRead>();

  constructor(private readonly store: StateStore, private readonly transport: PhoneNodeTransport,
    private readonly authority: PhoneWriteAuthorizer) {
    this.#legacy = new SqlitePhoneWriteJournal(store);
    this.#journal = new SqliteNodeWriteJournal({ store, legacy: () => ({
      available: true, pendingRequestKey: this.#legacy.pending()?.id ?? null,
    }) });
    store.db.exec(`CREATE TABLE IF NOT EXISTS node_scoped_write_origins (
      operationId TEXT PRIMARY KEY, sessionId TEXT NOT NULL, turnId TEXT NOT NULL,
      installationId TEXT NOT NULL, connectionId TEXT NOT NULL, capabilityRevision TEXT NOT NULL,
      inputDigest TEXT NOT NULL
    )`);
    this.#journal.takeoverRecovery('external-controller-lease');
  }

  #assertWritable(nodeId: string): void {
    if (this.#legacy.pending() || this.#journal.unresolved(nodeId)) {
      throw new AppError('phone_state_unknown', 409);
    }
  }

  async prepare(installationId: string, source: TurnSource, request: PhoneDisplayCreate, signal: AbortSignal) {
    const target = this.transport.scopedTarget(installationId);
    this.#assertWritable(target.nodeId);
    const status = await this.transport.executeScoped(target, 'display.status', {}, 5_000, signal);
    if (!this.transport.scopedCurrent(target) || signal.aborted) throw new AppError('phone_target_unavailable', 409);
    if (!isInactive(status)) throw new AppError('phone_display_stale', 409);
    const observed = { target, statusId: randomUUID(), expiresAt: Date.now() + PHONE_SCREEN_OBSERVATION_MAX_AGE_MS };
    this.#statusReads.set(target.nodeId, observed);
    const prepare = (operationId: string): PhoneDisplayProposal => {
      this.#assertWritable(target.nodeId);
      if (this.#statusReads.get(target.nodeId) !== observed || Date.now() >= observed.expiresAt ||
          !this.transport.scopedCurrent(target)) throw new AppError('phone_display_stale', 409);
      return {
        request, intent: { action: request.action, params: request.params, timeoutMs: 20_000,
          target: { connectionId: target.connectionId, installationId,
            lifecycle: { id: operationId, taskId: source.turnId, statusId: observed.statusId, expiresAt: observed.expiresAt } } },
        preview: { device: '合成手机', installationId, action: request.action, details: request.params },
      };
    };
    return { prepare, execute: (proposal: PhoneDisplayProposal, proof: string, lifetime: AbortSignal,
      start: (enlist: () => void) => void) => this.#execute(observed, source, proposal, proof, lifetime, start) };
  }

  async #execute(observed: StatusRead, source: TurnSource, proposal: PhoneDisplayProposal, proof: string,
    signal: AbortSignal, start: (enlist: () => void) => void): Promise<unknown> {
    const { target } = observed, { intent } = proposal;
    const operationId = intent.target.lifecycle!.id;
    const key = { requestKey: operationId, nodeId: target.nodeId, epoch: target.epoch };
    let registered = false;
    try {
      const evidence = await this.transport.executeScoped(target, 'display.create', intent.params, intent.timeoutMs, signal, {
        id: operationId,
        beforeSend: () => {
          start(() => {
            // The existing one-use, exact-intent proof grants this original task one write.
            if (!this.authority.consume(intent, proof)) throw new AppError('phone_approval_stale', 409);
            const row = this.#journal.register(key);
            if (!row.ok) throw new AppError('phone_state_unknown', 409);
            const digest = createHash('sha256').update(JSON.stringify([source, target, observed.statusId, proposal.request])).digest('hex');
            this.store.db.prepare('INSERT INTO node_scoped_write_origins VALUES (?,?,?,?,?,?,?)')
              .run(operationId, source.sessionId, source.turnId, target.installationId, target.connectionId, SCOPED_DISPLAY_REVISION, digest);
          });
          registered = true;
          this.#statusReads.delete(target.nodeId);
        },
        sent: () => this.#journal.markSent(key),
      });
      const result = createdPhoneDisplay(evidence);
      if (!result) throw new PhoneError('phone_result_unknown', '原设备返回的虚拟屏回执无效', 'result_unknown');
      const current = this.store.atomic(() => {
        const operation = this.store.operation(operationId);
        const current = !signal.aborted && this.store.phoneDispatchCurrent(operation);
        if (!this.#journal.settle({ ...key, evidenceKey: operationId })) {
          throw new PhoneError('phone_result_unknown', '未能确认原设备回执', 'result_unknown');
        }
        if (operation.status === 'running') this.store.setOperation(operationId, 'succeeded');
        return current;
      });
      registered = false; // The original device's receipt is durable; later context loss cannot reopen it.
      if (!current) throw new AppError('phone_context_stale', 409);
      return result.result;
    } catch (error) {
      if (!registered) throw error;
      try {
        this.store.atomic(() => {
          this.#journal.markUnknown(key);
          if (this.store.operation(operationId).status === 'running') this.store.setOperation(operationId, 'unknown');
        });
      } catch { /* A committed pending or sent row remains unresolved and cold recovery keeps it unknown. */ }
      throw new PhoneError('phone_result_unknown', '没有收到可核对的原设备回执，请勿重试', 'result_unknown');
    }
  }
}
