import { randomUUID } from 'node:crypto';
import type { StateStore } from '../state.js';
import type { ConnectorBinding } from './session-binding.js';

export interface OpenBaoSource {
  sourceId: string;
  trustId: string;
  secretRef: string;
  generation: number;
  accountId: string;
  expiresAt: number;
  credentialRevision: number;
}

export interface OpenBaoApproval extends OpenBaoSource { credentialOperation: string }

export interface OpenBaoGrant extends OpenBaoApproval {
  sessionId: string;
  owner: string;
  connectionId: string;
  approvedVersion: string;
  revokedVersion: string | null;
  operationId: string | null;
  phase: 'approved' | 'pending' | 'armed' | 'complete';
}

export function openBaoGrant(store: StateStore, sessionId: string): OpenBaoGrant | undefined {
  return store.db.prepare('SELECT * FROM connector_openbao_grants WHERE sessionId=?').get(sessionId) as OpenBaoGrant | undefined;
}

export function openBaoSourceUsed(store: StateStore, source: OpenBaoSource): boolean {
  return !!store.db.prepare('SELECT 1 FROM connector_openbao_grants WHERE sourceId=? AND secretRef=?').get(source.sourceId, source.secretRef);
}

export function rememberOpenBaoApproval(store: StateStore, binding: ConnectorBinding, approval: OpenBaoApproval): void {
  store.db.prepare(`INSERT INTO connector_openbao_grants
    (sessionId,owner,connectionId,approvedVersion,sourceId,trustId,secretRef,generation,accountId,expiresAt,credentialRevision,credentialOperation,phase)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'approved')`)
    .run(binding.sessionId, binding.owner, binding.connectionId, binding.version, approval.sourceId, approval.trustId, approval.secretRef,
      approval.generation, approval.accountId, approval.expiresAt, approval.credentialRevision, approval.credentialOperation);
}

/** Called within the same transaction as local consent revocation and SDK invalidation. */
export function fenceOpenBaoGrant(store: StateStore, prior: ConnectorBinding, next: ConnectorBinding): void {
  store.db.prepare(`UPDATE connector_openbao_grants SET phase='pending',revokedVersion=?,operationId=?
    WHERE sessionId=? AND owner=? AND connectionId=? AND approvedVersion=? AND phase='approved'`)
    .run(next.version, randomUUID(), prior.sessionId, prior.owner, prior.connectionId, prior.version);
}

export function pendingOpenBaoGrant(store: StateStore, source: OpenBaoSource): OpenBaoGrant | undefined {
  return store.db.prepare(`SELECT * FROM connector_openbao_grants
    WHERE sourceId=? AND trustId=? AND secretRef=? AND phase IN ('pending','armed')`).get(source.sourceId, source.trustId, source.secretRef) as OpenBaoGrant | undefined;
}

/** Journal compare-and-set binds every transition to the original durable intent. */
export function advanceOpenBaoGrant(store: StateStore, row: OpenBaoGrant, from: OpenBaoGrant['phase'], to: OpenBaoGrant['phase']): boolean {
  return store.db.prepare(`UPDATE connector_openbao_grants SET phase=?
    WHERE sessionId=? AND revokedVersion=? AND operationId=? AND phase=?`)
    .run(to, row.sessionId, row.revokedVersion, row.operationId, from).changes === 1;
}
