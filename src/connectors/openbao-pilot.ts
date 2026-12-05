import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import type { AppConfig } from '../config.js';
import { CredentialBroker, CredentialError } from '../credentials/broker.js';
import { OpenBaoCredentialStore, type OpenBaoCredentialHead } from '../credentials/openbao-store.js';
import { openOpenBaoTokenFile } from '../credentials/openbao-token-file.js';
import { AppError } from '../errors.js';
import type { StateStore } from '../state.js';
import { inside } from '../workspace.js';
import type { ConnectorOffer } from './connector-offer.js';
import { advanceOpenBaoGrant, openBaoGrant, pendingOpenBaoGrant, type OpenBaoGrant, type OpenBaoSource } from './openbao-journal.js';
import type { PilotProvider } from './pilot.js';
import { PILOT_CAPABILITY } from './pilot-contract.js';
import type { ConnectorBinding } from './session-binding.js';

export const OPENBAO_PILOT_COMMAND = `[[runtime-call:${PILOT_CAPABILITY}]]`;
const PURPOSE = '通过本机凭据服务读取一条固定的合成笔记，仅用于隔离试点。';
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const MAX_NOTE_BYTES = 8192;

function required(input: string | undefined, syntax: RegExp): string {
  if (!input || !syntax.test(input)) throw new Error();
  return input;
}

function positive(input: string | undefined): number {
  const value = Number(required(input, /^[1-9][0-9]{0,15}$/));
  if (!Number.isSafeInteger(value) || value >= Number.MAX_SAFE_INTEGER) throw new Error();
  return value;
}

function readTrust(file: string | undefined): Buffer {
  if (!file || !isAbsolute(file) || realpathSync(file) !== file) throw new Error();
  const original = lstatSync(file);
  const uid = process.geteuid?.();
  if (!original.isFile() || original.size < 1 || original.size > 64 * 1024 ||
      (original.uid !== 0 && original.uid !== uid) || (original.mode & 0o022) !== 0) throw new Error();
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(fd);
    if (opened.dev !== original.dev || opened.ino !== original.ino || opened.ctimeMs !== original.ctimeMs) throw new Error();
    const data = Buffer.alloc(original.size + 1);
    if (readSync(fd, data, 0, data.length, 0) !== original.size || fstatSync(fd).ctimeMs !== original.ctimeMs) throw new Error();
    return data.subarray(0, original.size);
  } finally {
    closeSync(fd);
  }
}

function activeHead(head: OpenBaoCredentialHead | null, source: OpenBaoSource, operation?: string): head is OpenBaoCredentialHead & { state: 'active' } {
  return head?.state === 'active' && head.version === source.credentialRevision && head.accountId === source.accountId &&
    head.kind === 'api_key' && (operation === undefined || head.operationId === operation);
}

async function readSyntheticNote(origin: string, key: string, signal: AbortSignal): Promise<string> {
  const response = await fetch(origin + '/v1/synthetic-note', {
    method: 'GET', headers: { authorization: `Bearer ${required(key, /^[!-~]{1,512}$/)}`, accept: 'application/json' },
    redirect: 'error', signal,
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error();
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.length;
      if (size > MAX_NOTE_BYTES) throw new Error();
      chunks.push(chunk.value);
    }
  } finally {
    await reader.cancel();
  }
  const body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))) as { note?: unknown } | null;
  if (!body || Object.keys(body).length !== 1 || typeof body.note !== 'string' || !body.note.trim() ||
      body.note.length > 4000 || /[\u0000-\u001f\u007f]/.test(body.note)) throw new Error();
  return body.note;
}

class OpenBaoPilot implements PilotProvider {
  readonly #lifetime = new AbortController();
  #poll?: NodeJS.Timeout;
  #reconciling: Promise<void> | undefined;

  constructor(private readonly state: StateStore, private readonly vault: OpenBaoCredentialStore,
    private readonly source: OpenBaoSource, private readonly providerOrigin: string, private readonly slotCurrent: () => boolean) {}

  current(): boolean {
    return !this.#lifetime.signal.aborted && this.slotCurrent() && Date.now() < this.source.expiresAt;
  }

  async approve(): Promise<string> {
    if (this.current()) {
      try {
        const head = await this.vault.inspect(this.source.secretRef, this.#lifetime.signal);
        if (this.current() && activeHead(head, this.source)) return head.operationId;
      } catch { /* Only the local offer status crosses the consent boundary. */ }
    }
    throw new AppError('connector_credential_unavailable', 409);
  }

  #allows(row: OpenBaoGrant | undefined, binding: ConnectorBinding): row is OpenBaoGrant {
    return this.current() && row?.phase === 'approved' && row.approvedVersion === binding.version &&
      row.owner === binding.owner && row.connectionId === binding.connectionId && row.sourceId === this.source.sourceId &&
      row.trustId === this.source.trustId && row.generation === this.source.generation && row.secretRef === this.source.secretRef &&
      row.accountId === this.source.accountId && row.expiresAt === this.source.expiresAt &&
      row.credentialRevision === this.source.credentialRevision;
  }

  async available(binding: ConnectorBinding): Promise<boolean> {
    const row = openBaoGrant(this.state, binding.sessionId);
    if (!this.#allows(row, binding)) return false;
    try {
      const head = await this.vault.inspect(row.secretRef, this.#lifetime.signal);
      return activeHead(head, row, row.credentialOperation) && this.#allows(openBaoGrant(this.state, binding.sessionId), binding);
    } catch {
      return false;
    }
  }

  async read(signal: AbortSignal, binding: ConnectorBinding, turnId: string, current: () => boolean): Promise<string> {
    const row = openBaoGrant(this.state, binding.sessionId);
    const reject = () => new CredentialError('credential_unavailable');
    if (signal.aborted || !current() || !this.#allows(row, binding)) throw reject();
    const allowed = () => !signal.aborted && current() && this.#allows(openBaoGrant(this.state, binding.sessionId), binding);
    const broker = new CredentialBroker({ store: {
      read: (ref, storeSignal) => ref === row.secretRef && allowed()
        ? this.vault.readExpected(row.secretRef, row.credentialRevision, row.credentialOperation,
          storeSignal ? AbortSignal.any([signal, storeSignal]) : signal)
        : Promise.resolve(null),
      replace: async () => false,
      revoke: async () => { throw reject(); },
    }, timeoutMs: 4000 });
    const subject = { principalId: binding.owner, taskId: turnId, connectionId: binding.connectionId,
      capabilityId: binding.capability, grantRevision: row.generation };
    broker.grant({ ...subject, expiresAt: row.expiresAt, accountId: row.accountId, secretRef: row.secretRef });
    return broker.use({ ...subject, requestId: turnId, deadline: Math.min(row.expiresAt, Date.now() + 4000) }, async (material, providerSignal) => {
      if (!allowed() || material.kind !== 'api_key') throw reject();
      const result = await readSyntheticNote(this.providerOrigin, material.value, AbortSignal.any([signal, providerSignal]));
      if (!allowed()) throw reject();
      return result;
    });
  }

  start(): void {
    this.#poll = setInterval(() => this.reconcile(), 500).unref();
    this.reconcile();
  }

  reconcile(): void {
    if (this.#reconciling || this.#lifetime.signal.aborted || !this.slotCurrent()) return;
    this.#reconciling = this.#drain().catch(() => { /* Keep the durable phase to reconcile on the next poll. */ })
      .finally(() => { this.#reconciling = undefined; });
  }

  async #drain(): Promise<void> {
    const row = pendingOpenBaoGrant(this.state, this.source);
    const signal = this.#lifetime.signal;
    if (!row?.operationId) return;
    const head = await this.vault.inspect(row.secretRef, signal);
    if (signal.aborted || !this.slotCurrent()) return;
    if (row.phase === 'armed') {
      if (head?.state === 'revoked' && head.version === row.credentialRevision + 1 && head.operationId === row.operationId) {
        advanceOpenBaoGrant(this.state, row, 'armed', 'complete');
      }
      return;
    }
    if (!activeHead(head, row, row.credentialOperation) || !advanceOpenBaoGrant(this.state, row, 'pending', 'armed')) return;
    try {
      if (await this.vault.revokeAt(row.secretRef, row.credentialRevision, row.operationId, signal)) {
        advanceOpenBaoGrant(this.state, row, 'armed', 'complete');
      }
    } catch (error) {
      // A sealed authority explicitly rejected this POST. Transport failures stay armed.
      if (error instanceof CredentialError && error.code === 'credential_store_sealed') {
        advanceOpenBaoGrant(this.state, row, 'armed', 'pending');
      }
    }
  }

  async close(): Promise<void> {
    clearInterval(this.#poll);
    this.#lifetime.abort();
    await this.#reconciling;
  }
}

export function openOpenBaoPilot(config: AppConfig, state: StateStore, env: NodeJS.ProcessEnv):
  { offer: ConnectorOffer; provider: OpenBaoPilot } | undefined {
  try {
    if (state.db.prepare("SELECT 1 FROM recovery_settings WHERE key='application'").get()) return;
    const directory = env.CREDENTIALS_DIRECTORY;
    if (!directory) return;
    const workspace = realpathSync(config.workspaceDir);
    if (inside(workspace, directory) || inside(directory, workspace)) return;
    const slot = openOpenBaoTokenFile(directory);
    const origin = required(env.MUSE_CONNECTOR_OPENBAO_ORIGIN, /^https:\/\//);
    if (new URL(origin).origin !== origin) return;
    const mount = required(env.MUSE_CONNECTOR_OPENBAO_MOUNT, IDENTIFIER);
    const prefix = required(env.MUSE_CONNECTOR_OPENBAO_PREFIX, IDENTIFIER);
    const providerOrigin = required(env.MUSE_CONNECTOR_OPENBAO_SYNTHETIC_ORIGIN, /^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/);
    if (new URL(providerOrigin).origin !== providerOrigin) return;
    const ca = readTrust(env.MUSE_CONNECTOR_OPENBAO_CA_FILE);
    const digest = (values: string[]) => createHash('sha256').update(JSON.stringify(values)).digest('hex');
    const source = {
      sourceId: digest([origin, mount, prefix]), trustId: createHash('sha256').update(ca).digest('hex'),
      secretRef: required(env.MUSE_CONNECTOR_OPENBAO_REF, IDENTIFIER),
      accountId: required(env.MUSE_CONNECTOR_OPENBAO_ACCOUNT, IDENTIFIER),
      generation: positive(env.MUSE_CONNECTOR_OPENBAO_GENERATION), expiresAt: positive(env.MUSE_CONNECTOR_OPENBAO_EXPIRES_AT),
      credentialRevision: positive(env.MUSE_CONNECTOR_OPENBAO_REVISION),
    };
    const connectionId = `openbao-synthetic:${digest([source.sourceId, source.trustId, source.secretRef, providerOrigin])}:${source.generation}`;
    const vault = new OpenBaoCredentialStore({ origin, ca, token: slot.token, mount, prefix });
    return { offer: { connectionId, capability: PILOT_CAPABILITY, purpose: PURPOSE, openBao: source },
      provider: new OpenBaoPilot(state, vault, source, providerOrigin, slot.current) };
  } catch {
    return;
  }
}
