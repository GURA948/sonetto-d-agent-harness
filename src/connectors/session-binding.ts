import { randomUUID } from 'node:crypto';
import { AppError } from '../errors.js';
import type { SessionRecord, StateStore } from '../state.js';
import { fenceOpenBaoGrant, openBaoSourceUsed, rememberOpenBaoApproval } from './openbao-journal.js';
import { SYNTHETIC_OFFER, type ConnectorOffer } from './connector-offer.js';

export interface ConnectorBinding {
  sessionId: string;
  owner: string;
  version: string;
  state: 'approved' | 'revoked';
  connectionId: string;
  capability: string;
}

type ConnectorAction = 'approve' | 'revoke';

/** Local consent readiness; an active pilot can supply observed provider availability. */
export type ConnectorAvailability = 'locally_available' | 'unavailable' | 'unknown';

export function connectorBinding(store: StateStore, sessionId: string): ConnectorBinding | undefined {
  return store.db.prepare('SELECT sessionId,owner,version,state,connectionId,capability FROM connector_session_bindings WHERE sessionId=?')
    .get(sessionId) as ConnectorBinding | undefined;
}

/** Binding rows protect history in both states. Follow stored copies and branch anchors, not project membership. */
export function hiddenConnectorSessions(store: StateStore, actor?: string): ReadonlySet<string> {
  const rows = store.db.prepare(`WITH RECURSIVE sources(child, parent) AS (
    SELECT s.id, t.sessionId FROM sessions s JOIN turns t ON t.id=s.sourceTurnId AND t.sessionId=s.sourceSessionId
    WHERE s.carriedContent IS NOT NULL
    UNION ALL
    SELECT b.sessionId, t.sessionId FROM conversation_branches b
    JOIN turns t ON t.id=b.beforeTurnId AND t.sessionId=b.parentSessionId
  ), protected(sessionId) AS (
    SELECT sessionId FROM connector_session_bindings WHERE ? IS NULL OR owner<>?
    UNION
    SELECT sources.child FROM sources JOIN protected ON protected.sessionId=sources.parent
  ) SELECT sessionId FROM protected`).all(actor ?? null, actor ?? null) as { sessionId: string }[];
  return new Set(rows.map((row) => row.sessionId));
}

export function assertConnectorSessionVisible(hidden: ReadonlySet<string>, sessionId: string | undefined): void {
  if (sessionId !== undefined && hidden.has(sessionId)) throw new AppError('connector_owner_required', 403);
}

function rootSession(store: StateStore, id: string): SessionRecord {
  const session = store.session(id);
  const managed = ['harness_chats', 'harness_assistant_sides', 'harness_project_tasks'].some(table =>
    store.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table) &&
    store.db.prepare(`SELECT 1 FROM ${table} WHERE session=?`).get(id));
  if (managed || session.kind === 'temporary' || session.sourceSessionId !== null ||
      session.sourceTurnId !== null || store.db.prepare('SELECT 1 FROM conversation_branches WHERE sessionId=?').get(id)) {
    throw new AppError('connector_root_required', 422);
  }
  return session;
}

export function matchesConnectorOffer(binding: ConnectorBinding, offer: ConnectorOffer): boolean {
  return binding.connectionId === offer.connectionId && binding.capability === offer.capability;
}

export function connectorConsent(store: StateStore, id: string, owner: string, decision?: Record<string, unknown>,
  offer: ConnectorOffer | null = SYNTHETIC_OFFER, credentialOperation?: string) {
  return store.atomic(() => {
    const session = rootSession(store, id);
    let binding = connectorBinding(store, id);
    if (binding && binding.owner !== owner) throw new AppError('connector_owner_required', 403);
    const activeOffer = offer && (!binding || matchesConnectorOffer(binding, offer)) ? offer : undefined;
    const details = binding ?? activeOffer;
    if (!details) throw new AppError('not_found', 404);
    const purpose = binding
      ? (store.db.prepare('SELECT approvedPurpose FROM connector_session_bindings WHERE sessionId=?').get(id)?.approvedPurpose as string | null)
        ?? '历史授权未保存用途说明。'
      : activeOffer!.purpose;
    const hasTurns = () => session.hasHistory ||
      store.db.prepare('SELECT 1 FROM turns WHERE sessionId=? LIMIT 1').get(id);
    const credentialConsumed = () => (activeOffer?.openBao && (binding?.state === 'revoked' ||
      (!binding && openBaoSourceUsed(store, activeOffer.openBao)))) ||
      (activeOffer?.exclusivePrefix && (binding?.state === 'revoked' || (!binding &&
      store.db.prepare('SELECT 1 FROM connector_session_bindings WHERE substr(connectionId,1,length(?))=? LIMIT 1')
        .get(activeOffer.exclusivePrefix, activeOffer.exclusivePrefix))));
    if (!activeOffer && decision?.action === 'approve') throw new AppError('connector_offer_unavailable', 409);
    if (decision !== undefined) {
      const { version, action } = decision;
      if (Object.keys(decision).length !== 2 || typeof version !== 'string' || (action !== 'approve' && action !== 'revoke')) {
        throw new AppError('invalid_connector_decision');
      }
      if (version !== (binding?.version ?? session.version)) throw new AppError('connector_decision_stale', 409);
      if (action === 'approve' && session.archived) throw new AppError('connector_root_required', 422);
      if (!binding && (action !== 'approve' || hasTurns())) {
        throw new AppError('connector_fresh_root_required', 409);
      }
      if (action === 'approve' && credentialConsumed()) throw new AppError('connector_credential_version_consumed', 409);
      const state = action === 'approve' ? 'approved' : 'revoked';
      if (binding?.state !== state) {
        const prior = binding;
        binding = { sessionId: id, owner, version: randomUUID(), state,
          connectionId: details.connectionId, capability: details.capability };
        store.db.prepare(`INSERT INTO connector_session_bindings(sessionId,owner,connectionId,capability,version,state,approvedPurpose) VALUES (?,?,?,?,?,?,?)
          ON CONFLICT(sessionId) DO UPDATE SET version=excluded.version,state=excluded.state`)
          .run(id, owner, binding.connectionId, binding.capability, binding.version, state, activeOffer?.purpose ?? null);
        if (state === 'approved' && activeOffer?.openBao) {
          if (!credentialOperation) throw new AppError('connector_credential_unavailable', 409);
          rememberOpenBaoApproval(store, binding, { ...activeOffer.openBao, credentialOperation });
        }
        if (state === 'revoked' && prior) {
          fenceOpenBaoGrant(store, prior, binding);
          // The old SDK log may already contain a result H had not published.
          store.db.prepare('UPDATE conversation_runtime SET contextVersion=? WHERE sessionId=?')
            .run('connector-revoked:' + binding.version, id);
        }
      }
    }
    const state = binding?.state ?? 'unbound';
    const availability: ConnectorAvailability = state === 'approved' && activeOffer && !session.archived ? 'unknown' : 'unavailable';
    const allowedActions: ConnectorAction[] = [];
    if (state === 'approved') allowedActions.push('revoke');
    if (state === 'unbound' && activeOffer && !session.archived && !hasTurns() && !credentialConsumed()) {
      allowedActions.push('approve');
    }
    return { sessionId: id, connectionId: details.connectionId, capability: details.capability, purpose,
      access: 'read' as const, version: binding?.version ?? session.version, state, availability, allowedActions };
  });
}
