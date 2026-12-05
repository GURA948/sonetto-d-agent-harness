import { createHash } from 'node:crypto';
import { CredentialBroker } from '../credentials/broker.js';
import { AppError } from '../errors.js';
import { createQqMailAdapter, QqMailError, type ImapConnector, type QqMailErrorCode, type QqMailStage } from './adapters/qq-mail.js';
import { QQ_PILOT_CAPABILITY, QQ_PILOT_PURPOSE, type ConnectorOffer } from './connector-offer.js';
import type { PilotProvider } from './pilot.js';
import { matchesConnectorOffer } from './session-binding.js';
import { openQqSecretSlot, QQ_SECRET_REF, type QqSecretSlot } from './qq-secret-slot.js';
import { qqImapsTransport } from './qq-imaps.js';

const CALL_MS = 4000;
const MAX_GRANT_MS = 24 * 60 * 60 * 1000;
const BROKER_CAPABILITY = 'qq-mail.read-inbox';

/** Internal-only seam for the isolated proof. Startup never obtains it from requests or environment. */
export interface QqPilotDependencies {
  slot: QqSecretSlot;
  connect: ImapConnector;
  acceptance?: {
    expectedSubject: string;
    onStage: (stage: QqMailStage | 'match') => void;
    onFailure: (code: QqMailErrorCode | 'unexpected_subject' | 'incomplete_envelope') => void;
    onVerifiedFlags: (before: boolean, after: boolean) => void;
  };
}

function decodeSubject(subject: string): string {
  return subject.replace(/(\?=)[ \t]+(?==\?)/g, '$1')
    .replace(/=\?([A-Za-z0-9._-]+)\?([BQ])\?([^?]+)\?=/gi, (word, charset: string, encoding: string, text: string) => {
      try {
        if (encoding.toUpperCase() === 'B' && !/^[A-Za-z0-9+/]+={0,2}$/.test(text)) return word;
        const bytes = encoding.toUpperCase() === 'B' ? Buffer.from(text, 'base64') :
          Buffer.from(text.replace(/_/g, ' ').replace(/=([0-9a-f]{2})/gi, (_part, digits: string) =>
            String.fromCharCode(Number.parseInt(digits, 16))), 'latin1');
        return new TextDecoder(charset, { fatal: true }).decode(bytes);
      } catch { return word; }
    });
}

export function openQqPilot(env: NodeJS.ProcessEnv, dependencies?: QqPilotDependencies): { offer: ConnectorOffer; provider: PilotProvider } {
  const login = env.MUSE_CONNECTOR_QQ_LOGIN;
  const revisionText = env.MUSE_CONNECTOR_QQ_REVISION ?? '';
  const revision = Number(revisionText);
  const expiryText = env.MUSE_CONNECTOR_QQ_EXPIRES_AT ?? '';
  const expiresAt = Date.parse(expiryText);
  const now = Date.now();
  if (!login || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}@qq\.com$/.test(login) || !/^[1-9]\d{0,14}$/.test(revisionText) ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(expiryText) || !Number.isFinite(expiresAt) ||
      new Date(expiresAt).toISOString().replace('.000Z', 'Z') !== expiryText || expiresAt <= now || expiresAt > now + MAX_GRANT_MS) {
    throw new AppError('connector_qq_config_required');
  }
  const accountId = 'sonetto-qq-pilot-account';
  const exclusivePrefix = `qq-mail:${revision}:`;
  const descriptor = createHash('sha256').update(JSON.stringify([login, expiresAt])).digest('hex').slice(0, 32);
  const connectionId = exclusivePrefix + descriptor;
  const offer = { connectionId, capability: QQ_PILOT_CAPABILITY, purpose: QQ_PILOT_PURPOSE, exclusivePrefix };
  const slot = dependencies?.slot ?? openQqSecretSlot(env.CREDENTIALS_DIRECTORY, accountId, revision);
  const connect = dependencies?.connect ?? qqImapsTransport();
  const acceptance = dependencies?.acceptance;
  let revoked = false;
  const active = () => !revoked && Date.now() < expiresAt && slot.current();
  const broker = new CredentialBroker({ timeoutMs: CALL_MS, store: {
    async read(ref, signal) {
      if (!active()) return null;
      const record = await slot.read(ref, signal);
      return record?.revision === revision && record.kind === 'api_key' && record.accessExpiresAt === null &&
        record.refreshToken === null && active() ? record : null;
    },
    replace: (...args) => slot.replace(...args),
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
      const permitted = () => !signal.aborted && active() && current() && Date.now() < deadline;
      const assertPermitted = () => { if (!permitted()) throw new AppError('connector_credential_unavailable', 409); };
      assertPermitted();
      const taskId = binding.sessionId + ':' + binding.version;
      broker.grant({ principalId: binding.owner, taskId, connectionId, capabilityId: BROKER_CAPABILITY,
        grantRevision: revision, accountId, secretRef: QQ_SECRET_REF, expiresAt });
      const inbox = await broker.use({ principalId: binding.owner, taskId, connectionId, capabilityId: BROKER_CAPABILITY,
        grantRevision: revision, requestId: turnId, deadline }, async (material, brokerSignal) => {
        assertPermitted();
        if (material.kind !== 'api_key') throw new AppError('connector_credential_unavailable');
        const adapter = createQqMailAdapter({ maxMessages: 1, timeoutMs: CALL_MS,
          ...(acceptance ? { onStage: acceptance.onStage, testSubject: acceptance.expectedSubject } : {}), connect: async options => {
          assertPermitted();
          const socket = await connect(options);
          if (!permitted()) { socket.end(); assertPermitted(); }
          return {
            write: line => { assertPermitted(); socket.write(line); },
            end: () => socket.end(),
            onData: listener => socket.onData(listener),
            onClose: listener => socket.onClose(listener),
            onError: listener => socket.onError(listener),
          };
        } });
        try {
          const inbox = await adapter.readInbox({ user: login, authCode: material.value, signal: AbortSignal.any([signal, brokerSignal]) });
          if (acceptance) {
            acceptance.onStage('match');
            const entry = inbox.messages[0];
            if (!entry || !entry.from || !entry.messageId || !entry.date || entry.size <= 0 ||
                inbox.seenBefore === undefined || inbox.seenAfter === undefined) {
              acceptance.onFailure('incomplete_envelope');
              throw new AppError('connector_qq_acceptance_failed');
            }
            const subject = decodeSubject(entry.subject);
            if (subject !== acceptance.expectedSubject) {
              acceptance.onFailure('unexpected_subject');
              throw new AppError('connector_qq_acceptance_failed');
            }
            acceptance.onVerifiedFlags(inbox.seenBefore, inbox.seenAfter);
            return { messages: [{ ...entry, subject }], selection: 'test_message' };
          }
          return inbox;
        } catch (error) {
          if (error instanceof QqMailError) acceptance?.onFailure(error.code);
          throw error;
        }
      });
      assertPermitted();
      return JSON.stringify(inbox);
    },
  };
  return { offer, provider };
}
