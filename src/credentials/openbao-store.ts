import { randomUUID, X509Certificate } from 'node:crypto';
import { Agent, request } from 'node:https';
import { CredentialError, type CredentialRecord, type CredentialStore, type StoredCredential } from './broker.js';

const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const OPERATION_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const CAS_CONFLICT = 'check-and-set parameter did not match the current version';
const MAX_REPLY_BYTES = 64 * 1024;
const MAX_SECRET_BYTES = 4096;
const REVOKE_ATTEMPTS = 4;

export interface OpenBaoCredentialStoreOptions {
  origin: string;
  ca: string | Buffer;
  token: string;
  mount: string;
  prefix: string;
  requestTimeoutMs?: number;
}

type Active = { schema: 1; state: 'active'; operationId: string } & StoredCredential;
type Tombstone = { schema: 1; state: 'revoked'; operationId: string };
type Value = Active | Tombstone;
type Head = { version: number; value: Value };
type Mutation = { version: number; state: Value['state']; operationId: string };
export type OpenBaoCredentialHead = Mutation & ({ state: 'active'; accountId: string; kind: CredentialRecord['kind'] } |
  { state: 'revoked' });
type Reply = { status: number; body: unknown };

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function boundedText(value: unknown, size: number): value is string {
  return typeof value === 'string' && value.length > 0 && Buffer.byteLength(value) <= size && !/[\u0000-\u001f\u007f]/.test(value);
}

function revision(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function credential(value: unknown): StoredCredential | undefined {
  const row = object(value);
  if (!row) return;
  const { accountId, kind, secret, accessExpiresAt, refreshToken } = row;
  if (!boundedText(accountId, 200) || !boundedText(secret, MAX_SECRET_BYTES) || (kind !== 'api_key' && kind !== 'oauth') ||
      (accessExpiresAt !== null && !revision(accessExpiresAt)) || (kind === 'oauth' && accessExpiresAt === null) ||
      (refreshToken !== null && (kind !== 'oauth' || !boundedText(refreshToken, MAX_SECRET_BYTES)))) return;
  return { accountId, kind, secret, accessExpiresAt, refreshToken };
}

function parseValue(value: unknown): Value | undefined {
  const row = object(value);
  if (!row || row.schema !== 1 || typeof row.operationId !== 'string' || !OPERATION_ID.test(row.operationId)) return;
  const identity = { schema: 1 as const, operationId: row.operationId };
  if (row.state === 'revoked' && Object.keys(row).length === 3) return { ...identity, state: 'revoked' };
  const active = credential(row);
  if (row.state === 'active' && Object.keys(row).length === 8 && active) return { ...identity, state: 'active', ...active };
}

function hasError(body: unknown, message: string): boolean {
  const errors = object(body)?.errors;
  return Array.isArray(errors) && errors.length === 1 && errors[0] === message;
}

function sealed(reply: Reply): boolean {
  return reply.status === 503 && (hasError(reply.body, 'Vault is sealed') || hasError(reply.body, 'OpenBao is sealed'));
}

function rejectReply(reply: Reply): never {
  if (reply.status >= 300 && reply.status < 400) throw new CredentialError('credential_store_redirect');
  if (reply.status === 401 || reply.status === 403) throw new CredentialError('credential_store_denied');
  if (sealed(reply)) throw new CredentialError('credential_store_sealed');
  throw new CredentialError('credential_store_unavailable');
}

/** Latest-version KV v2 access for a trusted H host. Provisioning and the durable H grant journal are separate. */
export class OpenBaoCredentialStore implements CredentialStore {
  readonly #origin: string;
  readonly #base: string;
  readonly #token: string;
  readonly #agent: Agent;
  readonly #timeout: number;
  // Fail closed in this process until receipt or tombstone. Host-level intent survives process loss.
  readonly #uncertain = new Map<string, Mutation>();

  constructor(options: OpenBaoCredentialStoreOptions) {
    try {
      const origin = new URL(options.origin);
      const timeout = options.requestTimeoutMs ?? 2000;
      if ((options.origin !== origin.origin && options.origin !== `${origin.origin}/`) || origin.protocol !== 'https:' ||
          typeof options.mount !== 'string' || !SEGMENT.test(options.mount) || typeof options.prefix !== 'string' ||
          !SEGMENT.test(options.prefix) || typeof options.token !== 'string' ||
          !/^[!-~]{1,1024}$/.test(options.token) || !Number.isSafeInteger(timeout) || timeout < 1 || timeout > 10_000) throw new Error();
      const ca = Buffer.from(options.ca);
      new X509Certificate(ca);
      this.#origin = origin.origin;
      this.#base = `/v1/${options.mount}/data/${options.prefix}/`;
      this.#token = options.token;
      this.#agent = new Agent({ ca, rejectUnauthorized: true, keepAlive: false });
      this.#timeout = timeout;
    } catch {
      throw new CredentialError('credential_store_invalid');
    }
  }

  async read(ref: string, signal?: AbortSignal): Promise<CredentialRecord | null> {
    return this.#record(await this.#readUsable(this.#path(ref), signal));
  }

  /** Pin a trusted grant to the exact active principal record from approval. */
  async readExpected(ref: string, version: number, operationId: string, signal?: AbortSignal): Promise<CredentialRecord | null> {
    const head = await this.#readUsable(this.#path(ref), signal);
    return this.#matches(head, { version, operationId, state: 'active' }) ? this.#record(head) : null;
  }

  /** The durable host journal gets latest-only identity, never credential material. */
  async inspect(ref: string, signal?: AbortSignal): Promise<OpenBaoCredentialHead | null> {
    const head = await this.#head(this.#path(ref), signal);
    if (!head) return null;
    const { value, version } = head;
    const operationId = value.operationId;
    return value.state === 'revoked' ? { version, operationId, state: 'revoked' } :
      { version, operationId, state: 'active', accountId: value.accountId, kind: value.kind };
  }

  /** A host journal owns sequencing, exact old-head verification and crash recovery. */
  revokeAt(ref: string, expectedRevision: number, operationId: string, signal?: AbortSignal): Promise<boolean> {
    if (!revision(expectedRevision) || expectedRevision >= Number.MAX_SAFE_INTEGER || !OPERATION_ID.test(operationId)) {
      throw new CredentialError('credential_store_invalid');
    }
    return this.#write(this.#path(ref), expectedRevision, { schema: 1, state: 'revoked', operationId }, signal);
  }

  #record(head: Head | null): CredentialRecord | null {
    if (!head || head.value.state === 'revoked') return null;
    const { accountId, kind, secret, accessExpiresAt, refreshToken } = head.value;
    return { revision: head.version, accountId, kind, secret, accessExpiresAt, refreshToken };
  }

  async replace(ref: string, expectedRevision: number, next: StoredCredential, signal?: AbortSignal): Promise<boolean> {
    const path = this.#path(ref);
    const active = credential(next);
    if (!active || !revision(expectedRevision) || expectedRevision >= Number.MAX_SAFE_INTEGER) {
      throw new CredentialError('credential_store_invalid');
    }
    const head = await this.#readUsable(path, signal);
    if (!head || head.value.state === 'revoked' || head.version !== expectedRevision) return false;
    if (active.accountId !== head.value.accountId || active.kind !== head.value.kind) throw new CredentialError('credential_store_invalid');
    return this.#write(path, expectedRevision, { schema: 1, state: 'active', operationId: randomUUID(), ...active }, signal);
  }

  async revoke(ref: string, signal?: AbortSignal): Promise<void> {
    const path = this.#path(ref);
    for (let attempt = 0; attempt < REVOKE_ATTEMPTS; attempt++) {
      const head = await this.#head(path, signal);
      if (head?.value.state === 'revoked') {
        this.#uncertain.delete(path);
        return;
      }
      const pending = this.#uncertain.get(path);
      if (pending?.state === 'revoked' && (head?.version ?? 0) < pending.version) {
        throw new CredentialError('credential_store_write_unknown');
      }
      if (head?.version === Number.MAX_SAFE_INTEGER) throw new CredentialError('credential_store_unavailable');
      if (await this.#write(path, head?.version ?? 0, { schema: 1, state: 'revoked', operationId: randomUUID() }, signal)) {
        this.#uncertain.delete(path);
        return;
      }
    }
    throw new CredentialError('credential_store_conflict');
  }

  #path(ref: string): string {
    if (typeof ref !== 'string' || !SEGMENT.test(ref)) throw new CredentialError('credential_store_invalid');
    return this.#base + ref;
  }

  async #head(path: string, signal?: AbortSignal): Promise<Head | null> {
    const reply = await this.#request(path, 'GET', undefined, signal);
    const raw = object(reply.body);
    if (reply.status === 404 && Array.isArray(raw?.errors) && raw.errors.length === 0 && !Object.hasOwn(raw, 'data')) return null;
    if (reply.status !== 200) rejectReply(reply);
    const data = object(raw?.data), meta = object(data?.metadata);
    const value = parseValue(data?.data);
    if (!value || !revision(meta?.version) || meta.destroyed !== false || meta.deletion_time !== '') {
      throw new CredentialError('credential_store_unavailable');
    }
    return { version: meta.version, value };
  }

  async #readUsable(path: string, signal?: AbortSignal): Promise<Head | null> {
    const head = await this.#head(path, signal);
    const pending = this.#uncertain.get(path);
    if (pending) {
      if (head?.value.state !== 'revoked' && !this.#matches(head, pending)) throw new CredentialError('credential_store_write_unknown');
      this.#uncertain.delete(path);
    }
    return head;
  }

  #matches(head: Head | null, mutation: Mutation): boolean {
    return head?.version === mutation.version && head.value.state === mutation.state && head.value.operationId === mutation.operationId;
  }

  async #write(path: string, expected: number, value: Value, signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) throw new CredentialError('credential_store_cancelled');
    const mutation = { version: expected + 1, state: value.state, operationId: value.operationId };
    let reply: Reply | undefined;
    try { reply = await this.#request(path, 'POST', { options: { cas: expected }, data: value }, signal); }
    catch { /* A released request can still commit. Only an exact receipt can settle it. */ }
    if (reply?.status === 200 && object(object(reply.body)?.data)?.version === mutation.version) return true;
    if (reply?.status === 400 && hasError(reply.body, CAS_CONFLICT)) return false;
    if (reply && ((reply.status >= 300 && reply.status <= 404) || sealed(reply))) rejectReply(reply);

    this.#uncertain.set(path, mutation);
    try {
      if (this.#matches(await this.#head(path, signal), mutation)) {
        if (this.#uncertain.get(path) === mutation) this.#uncertain.delete(path);
        return true;
      }
    } catch { /* Keep the original outcome uncertain. */ }
    throw new CredentialError('credential_store_write_unknown');
  }

  #request(path: string, method: 'GET' | 'POST', body: unknown, signal?: AbortSignal): Promise<Reply> {
    const timeout = AbortSignal.timeout(this.#timeout);
    const lifetime = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const data = body === undefined ? undefined : JSON.stringify(body);
    return new Promise((resolve, reject) => {
      const fail = () => reject(new CredentialError(signal?.aborted ? 'credential_store_cancelled' : 'credential_store_unavailable'));
      const req = request(this.#origin + path, {
        method, signal: lifetime, agent: this.#agent,
        headers: { 'X-Vault-Token': this.#token, Accept: 'application/json', ...(data === undefined ? {} : {
          'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data),
        }) },
      }, response => {
        const chunks: Buffer[] = [];
        let bytes = 0;
        response.on('error', fail);
        response.on('data', (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > MAX_REPLY_BYTES) { fail(); response.destroy(); }
          else chunks.push(chunk);
        });
        response.on('end', () => {
          if (!response.complete || lifetime.aborted) { fail(); return; }
          let payload: unknown;
          try { payload = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))) as unknown; }
          catch { /* A mutation response can be incomplete or malformed after commit. */ }
          resolve({ status: response.statusCode ?? 0, body: payload });
        });
      });
      req.on('error', fail);
      req.end(data);
    });
  }
}
