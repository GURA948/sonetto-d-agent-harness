/**
 * P0-05d credential broker plane for the hubs preview. The parent constructs the
 * frozen CredentialBroker over a synthetic Store, grants one QQ Mail read binding,
 * and exposes two loopback planes: an agent resolve bridge (agentToken, fixed
 * `resolve` op, fresh host-built context per call) and an owner plane
 * (ownerToken, /revoke + /status). The wrapper only receives the resolve URL/token;
 * the mailbox secret never enters trust JSON or the child environment.
 */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import {
  CredentialBroker, type CredentialRecord, type CredentialStore, type RevocationOutcome, type StoredCredential,
} from '../credentials/broker.js';

export interface PreviewBrokerOptions { secret: string }
export interface PreviewBroker {
  resolveUrl: string; resolveToken: string; ownerUrl: string; ownerToken: string;
  describe(): unknown; revoke(): Promise<RevocationOutcome>;
  close(): Promise<void>;
}
export class PreviewBrokerError extends Error {
  constructor(readonly code: string, message: string) { super(message); this.name = 'PreviewBrokerError'; }
}
const CONNECTION = 'preview-qq-mail', REF = 'preview-qq-ref', REVISION = 1, CAPABILITY = 'qq-mail.read-inbox';
const BODY_LIMIT = 4_096;
const send = (response: ServerResponse, status: number, body: unknown): void => { if (response.headersSent) return; response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); response.end(JSON.stringify(body)); };
const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const codeOf = (error: unknown): string => { const raw = isRecord(error) ? error['code'] : undefined; return typeof raw === 'string' && /^[a-z][a-z0-9_]{1,39}$/.test(raw) ? raw : 'internal_error'; };
function readBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((accept, reject) => {
    let size = 0; let text = '';
    request.setEncoding('utf8');
    request.on('data', (chunk: string) => {
      size += Buffer.byteLength(chunk);
      if (size > BODY_LIMIT) { reject(new PreviewBrokerError('body_too_large', 'request body exceeds 4096 bytes')); request.destroy(); return; }
      text += chunk;
    });
    request.once('error', reject);
    request.once('end', () => {
      try { const value: unknown = JSON.parse(text); if (!isRecord(value)) throw new PreviewBrokerError('invalid_request', 'body must be an object'); accept(value); }
      catch (error) { reject(error instanceof PreviewBrokerError ? error : new PreviewBrokerError('invalid_request', 'body must be JSON')); }
    });
  });
}
async function closeServer(server: Server): Promise<void> { server.closeAllConnections(); await new Promise<void>((accept) => server.close(() => accept())); }
function bearer(server: Server, token: string): { url: string; token: string } {
  const address = server.address();
  if (address === null || typeof address === 'string') throw new PreviewBrokerError('preview_broker_start_failed', 'broker plane did not bind a loopback port');
  return { url: `http://127.0.0.1:${address.port}`, token };
}
function authorize(request: IncomingMessage, token: string): boolean {
  const header = request.headers.authorization;
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return false;
  return timingSafeEqual(createHash('sha256').update(header.slice(7), 'utf8').digest(), createHash('sha256').update(token, 'utf8').digest());
}

/** In-memory KV whose revoke clears the ref; replace fences older revisions. */
class MemoryCredentialStore implements CredentialStore {
  #row: { record: StoredCredential; revision: number } | null;
  constructor(secret: string) {
    this.#row = { revision: REVISION, record: { accountId: 'synthetic-qq', kind: 'api_key', secret, accessExpiresAt: null, refreshToken: null } };
  }
  async read(_ref: string): Promise<CredentialRecord | null> {
    return this.#row === null ? null : { ...this.#row.record, revision: this.#row.revision };
  }
  async replace(_ref: string, expectedRevision: number, next: StoredCredential): Promise<boolean> {
    if (this.#row === null || this.#row.revision !== expectedRevision) return false;
    this.#row = { record: { ...next }, revision: expectedRevision + 1 };
    return true;
  }
  async revoke(_ref: string): Promise<void> { this.#row = null; }
}

export async function startPreviewBroker(options: PreviewBrokerOptions): Promise<PreviewBroker> {
  if (typeof options.secret !== 'string' || options.secret.length === 0 || options.secret.length > 512) {
    throw new PreviewBrokerError('preview_broker_invalid', 'broker secret must be a bounded non-empty string');
  }
  const broker = new CredentialBroker({ store: new MemoryCredentialStore(options.secret), timeoutMs: 5_000 });
  broker.grant({ principalId: 'preview-owner', taskId: 'preview-qq', connectionId: CONNECTION, capabilityId: CAPABILITY,
    grantRevision: REVISION, expiresAt: Date.now() + 3_600_000, accountId: 'synthetic-qq', secretRef: REF });
  const resolveToken = randomBytes(32).toString('base64url'), ownerToken = randomBytes(32).toString('base64url');
  let resolveBound = false, ownerBound = false, closing: Promise<void> | null = null;
  const resolveServer = createServer((request, response) => { void serveResolve(request, response); });
  async function serveResolve(request: IncomingMessage, response: ServerResponse): Promise<void> {
    try {
      if (request.method !== 'POST' || new URL(request.url ?? '/', 'http://127.0.0.1').pathname !== '/rpc') { send(response, 404, { code: 'not_found', message: 'only POST /rpc is served' }); return; }
      if (!authorize(request, resolveToken)) { send(response, 401, { code: 'unauthorized', message: 'missing or invalid agent token' }); return; }
      const body = await readBody(request);
      if (Object.keys(body).some((key) => key !== 'op') || body.op !== 'resolve') throw new PreviewBrokerError('invalid_op', 'only resolve is served');
      const context = { taskId: 'preview-qq', principalId: 'preview-owner', connectionId: CONNECTION, capabilityId: CAPABILITY,
        requestId: randomUUID(), grantRevision: REVISION, deadline: Date.now() + 5_000 };
      let captured = '';
      await broker.use(context, async (material) => { captured = material.value; return { ok: true }; });
      send(response, 200, { result: captured });
    } catch (error) { send(response, 400, { code: codeOf(error), message: codeOf(error) }); }
  }
  const ownerServer = createServer((request, response) => { void serveOwner(request, response); });
  const describe = (): unknown => broker.describe(CONNECTION);
  async function serveOwner(request: IncomingMessage, response: ServerResponse): Promise<void> {
    try {
      if (!authorize(request, ownerToken)) { send(response, 401, { code: 'unauthorized', message: 'missing or invalid owner token' }); return; }
      const path = new URL(request.url ?? '/', 'http://127.0.0.1').pathname;
      if (request.method === 'GET' && path === '/status') { send(response, 200, { describe: describe() }); return; }
      if (request.method !== 'POST' || path !== '/revoke') { send(response, 404, { code: 'not_found', message: 'only GET /status and POST /revoke are served' }); return; }
      const body = await readBody(request);
      if (Object.keys(body).length !== 0) throw new PreviewBrokerError('invalid_request', 'revoke takes no fields');
      const outcome = await broker.revokeConnection(CONNECTION);
      send(response, 200, { outcome, describe: describe() });
    } catch (error) { send(response, 400, { code: codeOf(error), message: codeOf(error) }); }
  }
  try {
    await new Promise<void>((accept, reject) => { resolveServer.once('error', reject); resolveServer.listen(0, '127.0.0.1', () => { resolveBound = true; accept(); }); });
    await new Promise<void>((accept, reject) => { ownerServer.once('error', reject); ownerServer.listen(0, '127.0.0.1', () => { ownerBound = true; accept(); }); });
  } catch (error) {
    if (resolveBound) await closeServer(resolveServer).catch(() => undefined);
    if (ownerBound) await closeServer(ownerServer).catch(() => undefined);
    throw new PreviewBrokerError('preview_broker_start_failed', `broker plane failed: ${codeOf(error)}`);
  }
  const resolve = bearer(resolveServer, resolveToken), owner = bearer(ownerServer, ownerToken);
  return {
    resolveUrl: resolve.url, resolveToken, ownerUrl: owner.url, ownerToken,
    describe,
    revoke: () => broker.revokeConnection(CONNECTION),
    close(): Promise<void> {
      closing ??= (async () => {
        await closeServer(resolveServer).catch(() => undefined);
        await closeServer(ownerServer).catch(() => undefined);
      })();
      return closing;
    },
  };
}
