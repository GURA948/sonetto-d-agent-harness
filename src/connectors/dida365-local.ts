import { createHash } from 'node:crypto';
import { CredentialBroker, type CredentialStore } from '../credentials/broker.js';
import { AppError } from '../errors.js';
import { apiListProjectsIssue, createDida365Adapter, projectDida365ApiProjects,
  type Dida365Adapter, type Dida365ApiListProjectsIssue, type Dida365ApiProjectResultIssue } from './adapters/dida365.js';
import type { ObservedToolSchema } from './adapters/types.js';
import type { ConnectorOffer } from './connector-offer.js';
import type { PilotProvider } from './pilot.js';
import { matchesConnectorOffer } from './session-binding.js';

export const DIDA365_LOCAL_CAPABILITY = 'list_dida365_projects';
export const DIDA365_LOCAL_COMMAND = '/dida projects';
export const DIDA365_LOCAL_SECRET_REF = 'sonetto-dida365-local';
export const DIDA365_API_SECRET_REF = 'sonetto-dida365-api';
const METHOD = 'list_projects', BROKER_CAPABILITY = 'ticktick.list_projects';
const CALL_MS = 4000, MAX_GRANT_MS = 24 * 60 * 60 * 1000;

/** A trusted peer for one already-bound account. No other business operation is exposed. */
export interface Dida365LocalPeer {
  listTools(signal: AbortSignal): Promise<readonly ObservedToolSchema[]>;
  listProjects(args: Record<string, never>, signal: AbortSignal): Promise<unknown>;
}

export interface Dida365LocalDependencies {
  readonly accountId: string;
  readonly revision: number;
  readonly expiresAt: number;
  readonly credentialKind?: 'oauth' | 'api_key';
  readonly slot: CredentialStore & { current(): boolean };
  /** Receives the bearer material only inside the Broker callback. */
  readonly connect: (accessToken: string, signal: AbortSignal) => Promise<Dida365LocalPeer>;
  readonly onApiContractRejected?: (reason: Dida365ApiListProjectsIssue) => void;
  readonly expectedProjectName?: string;
  readonly onApiResultRejected?: (reason: Dida365ApiProjectResultIssue) => void;
}

/** In-process seam. The ordinary product entry does not construct this provider. */
export function openDida365LocalPilot(dependencies: Dida365LocalDependencies): { offer: ConnectorOffer; provider: PilotProvider } {
  const { accountId, revision, expiresAt, slot, connect, expectedProjectName, credentialKind = 'oauth' } = dependencies;
  const now = Date.now();
  if ((credentialKind !== 'oauth' && credentialKind !== 'api_key') ||
      !/^[A-Za-z0-9._-]{1,80}$/.test(accountId) || !Number.isSafeInteger(revision) || revision < 1 ||
      !Number.isSafeInteger(expiresAt) || expiresAt <= now || expiresAt > now + MAX_GRANT_MS ||
      (expectedProjectName !== undefined && (credentialKind !== 'api_key' || typeof expectedProjectName !== 'string' ||
        expectedProjectName.length === 0 || expectedProjectName.length > 512 || /[\x00-\x1f\x7f]/.test(expectedProjectName)))) {
    throw new AppError('connector_dida_local_config_required');
  }
  const api = credentialKind === 'api_key';
  const secretRef = api ? DIDA365_API_SECRET_REF : DIDA365_LOCAL_SECRET_REF;
  const exclusivePrefix = `dida365-${api ? 'api' : 'local'}:${revision}:`;
  const descriptor = createHash('sha256').update(JSON.stringify([accountId, expiresAt])).digest('hex').slice(0, 32);
  const connectionId = exclusivePrefix + descriptor;
  const offer = { connectionId, exclusivePrefix, capability: DIDA365_LOCAL_CAPABILITY,
    purpose: api ? '只请求滴答清单的 ID 和名称。API 口令的厂商权限范围未核验。'
      : '通过本机合成接缝只读滴答清单的 ID 和名称。' };
  let revoked = false;
  const active = () => {
    if (revoked || Date.now() >= expiresAt) return false;
    try { return slot.current(); } catch { return false; }
  };
  const broker = new CredentialBroker({ timeoutMs: CALL_MS, refreshSkewMs: 0, store: {
    async read(ref, signal) {
      if (ref !== secretRef || !active()) return null;
      const record = await slot.read(ref, signal);
      return record?.revision === revision && record.kind === credentialKind && record.refreshToken === null &&
        record.accessExpiresAt !== null && record.accessExpiresAt >= expiresAt && active() ? record : null;
    },
    async replace() { return false; },
    revoke: (...args) => slot.revoke(...args),
  } });

  const provider: PilotProvider = {
    current: active,
    revoke() {
      revoked = true;
      void broker.revokeConnection(connectionId);
    },
    async read(signal, binding, turnId, current) {
      if (binding.state !== 'approved' || !matchesConnectorOffer(binding, offer)) throw new AppError('connector_decision_stale', 409);
      const deadline = Math.min(Date.now() + CALL_MS, expiresAt);
      const assertPermitted = () => {
        if (signal.aborted || !active() || !current() || Date.now() >= deadline)
          throw new AppError('connector_credential_unavailable', 409);
      };
      assertPermitted();
      const taskId = `${binding.sessionId}:${binding.version}`;
      broker.grant({ principalId: binding.owner, taskId, connectionId, capabilityId: BROKER_CAPABILITY,
        grantRevision: revision, accountId, secretRef, expiresAt });
      const projected = await broker.use({ principalId: binding.owner, taskId, connectionId, capabilityId: BROKER_CAPABILITY,
        grantRevision: revision, requestId: turnId, deadline }, async (material, brokerSignal) => {
        assertPermitted();
        if (material.kind !== credentialKind) throw new AppError('connector_credential_unavailable');
        const bounded = AbortSignal.any([signal, brokerSignal]);
        const peer = await connect(material.value, bounded);
        assertPermitted();
        const tools = await peer.listTools(bounded);
        assertPermitted();
        if (api) {
          const issue = apiListProjectsIssue(tools);
          if (issue) {
            dependencies.onApiContractRejected?.(issue);
            throw new AppError('connector_dida_schema_unverified');
          }
          const raw = await peer.listProjects({}, bounded);
          assertPermitted();
          const result = projectDida365ApiProjects(raw, expectedProjectName);
          if ('issue' in result) {
            dependencies.onApiResultRejected?.(result.issue);
            throw new AppError('connector_dida_result_invalid');
          }
          return result;
        }
        const adapter: Dida365Adapter = createDida365Adapter((method, args, callerSignal) => {
          assertPermitted();
          if (method !== METHOD || Object.keys(args).length) throw new AppError('connector_dida_scope_denied');
          return peer.listProjects({}, callerSignal);
        });
        if (!Array.isArray(tools) || tools.length > 128 || !adapter.verifyObserved(tools).ok) {
          throw new AppError('connector_dida_schema_unverified');
        }
        return adapter.invoke(METHOD, {}, bounded);
      });
      assertPermitted();
      const text = JSON.stringify(projected);
      if (text.length > 4000) throw new AppError('connector_dida_result_too_large');
      return text;
    },
  };
  return { offer, provider };
}
