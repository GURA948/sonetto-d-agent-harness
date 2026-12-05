import type { StateStore } from '../state.js';

/** Durable state of a trusted write request. `pending` = registered; transport acceptance not yet recorded. */
export type NodeWriteState = 'pending' | 'sent' | 'unknown' | 'confirmed';
/** Public projection deliberately omits times and never contains params, secrets or screens. */
export type NodeWriteRecord = { requestKey: string; nodeId: string; epoch: string; state: NodeWriteState };
/** Narrow trusted view of the legacy single-slot journal; `available: false` means unknown/uninitialized. */
export type LegacySlotView = { available: true; pendingRequestKey: string | null } | { available: false };
export type LegacySlotQuery = () => LegacySlotView;
export type JournalInput = { requestKey: string; nodeId: string; epoch: string };
export type JournalResult = { ok: true } | { ok: false; reason: string };
export type TakeoverOwnership = 'external-controller-lease';
export type JournalOptions = { store: StateStore; legacy: LegacySlotQuery; now?: () => number };

const idPattern = /^[A-Za-z0-9._:-]{1,128}$/;
const epochPattern = /^[A-Za-z0-9._:-]{1,256}$/;
const requestKeyPattern = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * Trusted SQLite seam for P1-20b-b. It records only request key, stable node, original epoch,
 * state and minimal times. It is not an authenticator: register/settle must be called by the
 * candidate transport that has already verified identity, origin and evidence. v1 owned a second
 * DatabaseSync file; v2 uses StateStore's single connection and atomic, so the legacy gate read and
 * the insert commit inside one BEGIN IMMEDIATE, and the caller must separately hold the kernel
 * ControllerLease (exclusive data-root ownership) before recovery or dispatch. `pending` only
 * means "registered, acceptance not recorded"; it never proves a frame was not physically sent,
 * so after a crash the device may already have executed the request.
 */
export class SqliteNodeWriteJournal {
  #store: StateStore;
  #legacy: LegacySlotQuery;
  #now: () => number;
  constructor(options: JournalOptions) {
    if (!options?.store || !options.store.db) throw new Error('journal_store_required');
    this.#store = options.store;
    this.#legacy = options.legacy;
    this.#now = options.now ?? Date.now;
    this.#store.db.exec(`
      CREATE TABLE IF NOT EXISTS node_write_journal (
        requestKey TEXT PRIMARY KEY, nodeId TEXT NOT NULL, epoch TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('pending','sent','unknown','confirmed')),
        registeredAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS node_write_one_unresolved
        ON node_write_journal(nodeId) WHERE state IN ('pending','sent','unknown');
    `);
  }
  /**
   * Register BEFORE handing the request to transport. Fail-closed while the legacy slot is
   * unknown or pending; the legacy store is only read, never claimed, migrated or modified.
   */
  register(input: JournalInput): JournalResult {
    if (!requestKeyPattern.test(input.requestKey) || !idPattern.test(input.nodeId) || !epochPattern.test(input.epoch)) {
      return { ok: false, reason: 'invalid_request' };
    }
    return this.#store.atomic(() => {
      let legacy: LegacySlotView;
      try { legacy = this.#legacy(); } catch { return { ok: false, reason: 'legacy_state_unknown' }; }
      if (!legacy || legacy.available !== true) return { ok: false, reason: 'legacy_state_unknown' };
      if (legacy.pendingRequestKey !== null) return { ok: false, reason: 'legacy_write_pending' };
      if (this.#store.db.prepare('SELECT 1 FROM node_write_journal WHERE requestKey=?').get(input.requestKey)) {
        return { ok: false, reason: 'duplicate_request' };
      }
      if (this.unresolved(input.nodeId)) return { ok: false, reason: 'node_write_unresolved' };
      const at = this.#now();
      this.#store.db.prepare('INSERT INTO node_write_journal(requestKey,nodeId,epoch,state,registeredAt,updatedAt) VALUES(?,?,?,?,?,?)')
        .run(input.requestKey, input.nodeId, input.epoch, 'pending', at, at);
      return { ok: true };
    });
  }
  unresolved(nodeId: string): boolean {
    return Boolean(this.#store.db.prepare("SELECT 1 FROM node_write_journal WHERE nodeId=? AND state IN ('pending','sent','unknown')")
      .get(nodeId));
  }
  /** Called only after the trusted transport accepted the local send; never retried by this journal. */
  markSent(input: JournalInput): boolean {
    return this.#store.atomic(() => Number(this.#store.db.prepare(
      `UPDATE node_write_journal SET state='sent', updatedAt=? WHERE requestKey=? AND nodeId=? AND epoch=? AND state='pending'`,
    ).run(this.#now(), input.requestKey, input.nodeId, input.epoch).changes) === 1);
  }
  /** Timeout, disconnect, replacement, send error or a failed markSent: keep node+original epoch unknown. */
  markUnknown(input: JournalInput): boolean {
    return this.#store.atomic(() => Number(this.#store.db.prepare(
      `UPDATE node_write_journal SET state='unknown', updatedAt=?
       WHERE requestKey=? AND nodeId=? AND epoch=? AND state IN ('pending','sent')`,
    ).run(this.#now(), input.requestKey, input.nodeId, input.epoch).changes) === 1);
  }
  /**
   * Trusted settlement entry. evidenceKey is a matching request reference, not a credential or
   * signature; callers must have authenticated the source frame themselves. Exact original
   * node+epoch+request match, at most one confirmation; pending (never recorded as sent) cannot settle.
   */
  settle(input: JournalInput & { evidenceKey: string }): boolean {
    if (input.evidenceKey !== input.requestKey) return false;
    return this.#store.atomic(() => Number(this.#store.db.prepare(
      `UPDATE node_write_journal SET state='confirmed', updatedAt=?
       WHERE requestKey=? AND nodeId=? AND epoch=? AND state IN ('sent','unknown')`,
    ).run(this.#now(), input.requestKey, input.nodeId, input.epoch).changes) === 1);
  }
  /**
   * Restart takeover only. The caller must already hold exclusive external controller ownership;
   * the literal only asserts that, it is not authentication. Marks unresolved old records unknown;
   * nothing is resent or reassigned.
   */
  takeoverRecovery(ownership: TakeoverOwnership): number {
    if (ownership !== 'external-controller-lease') return 0;
    return this.#store.atomic(() => Number(this.#store.db.prepare(
      `UPDATE node_write_journal SET state='unknown', updatedAt=? WHERE state IN ('pending','sent')`,
    ).run(this.#now()).changes));
  }
  records(): NodeWriteRecord[] {
    return (this.#store.db.prepare('SELECT requestKey,nodeId,epoch,state FROM node_write_journal ORDER BY rowid')
      .all() as NodeWriteRecord[]).map(row => ({ requestKey: row.requestKey, nodeId: row.nodeId, epoch: row.epoch, state: row.state }));
  }
}
