import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';

export const BRIDGE_OPS = ['status', 'read', 'click', 'type', 'takeover', 'handBack', 'open'] as const;
export type BridgeOp = (typeof BRIDGE_OPS)[number];

export interface BrowserStatus {
  taskId: string;
  browserSessionId: string;
  tabId: string;
  runtimeEpoch: string;
  controlEpoch: number;
  state: string;
  active: number;
  queued: number;
  lease: { taskId: string; requesterId: string; tabId: string; controlEpoch: number; expiresAt: number } | null;
  lostReason: string | null;
}
export interface ReadArgs { selector: string; as?: 'text' | 'value'; epoch: string; controlEpoch: number; }
export interface ClickArgs { selector: string; epoch: string; controlEpoch: number; }
export interface TypeArgs { selector: string; text: string; epoch: string; controlEpoch: number; }
export interface TakeoverArgs { requesterId: string; ttlMs?: number; }
export interface OwnerGrant { token: string; taskId: string; tabId: string; runtimeEpoch: string; controlEpoch: number; expiresAt: number; observedAt: number; }
export interface HandBack { ok: true; controlEpoch: number; observedAt: number; }
export interface Point { x: number; y: number; }

/** The subset of the parent runtime the bridge may call; the client module never imports the runtime. */
export interface BridgeTarget {
  openTask(input: { taskId: string; url: string }): Promise<BrowserStatus>;
  status(taskId: string): BrowserStatus;
  read(taskId: string, args: ReadArgs): Promise<string>;
  click(taskId: string, args: ClickArgs): Promise<Point>;
  type(taskId: string, args: TypeArgs): Promise<{ ok: true }>;
  takeover(taskId: string, args: TakeoverArgs): Promise<OwnerGrant>;
  handBack(taskId: string, args: { token: string }): Promise<HandBack>;
}

export interface BrowserBridgeOptions {
  runtime: BridgeTarget;
  requestTimeoutMs?: number;
  maxConcurrent?: number;
  maxBodyBytes?: number;
}
/** Two separate secrets: the DSH child process must only ever receive agentToken; ownerToken stays in the parent HTTP/UI plane. */
export interface BrowserBridgeServer { readonly url: string; readonly agentToken: string; readonly ownerToken: string; close(): Promise<void>; }

type TokenRole = 'agent' | 'owner';
const ROLE_OPS: Record<TokenRole, readonly BridgeOp[]> = {
  agent: ['status', 'read', 'click', 'type'],
  owner: ['status', 'open', 'takeover', 'handBack'],
};

const ARG_ALLOWLIST: Record<BridgeOp, readonly string[]> = {
  status: [], open: ['url'], read: ['selector', 'as', 'epoch', 'controlEpoch'],
  click: ['selector', 'epoch', 'controlEpoch'], type: ['selector', 'text', 'epoch', 'controlEpoch'],
  takeover: ['requesterId', 'ttlMs'], handBack: ['token'],
};
const TOP_LEVEL = new Set(['op', 'taskId', 'args']);

class Rejection extends Error {
  constructor(readonly code: string, message: string, readonly status: number) { super(message); this.name = 'Rejection'; }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function send(response: ServerResponse, status: number, payload: Record<string, unknown>): void {
  if (response.writableEnded || response.destroyed) return;
  response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  response.end(JSON.stringify(payload));
}

function readBody(request: IncomingMessage, limit: number): Promise<{ kind: 'ok'; text: string } | { kind: 'too_large' }> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = false;
    request.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        tooLarge = true;
        chunks.length = 0;
        if (size > limit + 65_536) request.destroy();
      } else {
        chunks.push(chunk);
      }
    });
    request.on('end', () => { resolve(tooLarge ? { kind: 'too_large' } : { kind: 'ok', text: Buffer.concat(chunks).toString('utf8') }); });
    request.on('error', (error) => { reject(error); });
  });
}

function parseEnvelope(text: string): { op: BridgeOp; taskId: string; args: Record<string, unknown> } {
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { throw new Rejection('invalid_json', 'request body is not valid JSON', 400); }
  if (!isRecord(parsed)) throw new Rejection('invalid_request', 'request body must be a JSON object', 400);
  for (const key of Object.keys(parsed)) if (!TOP_LEVEL.has(key)) throw new Rejection('invalid_request', `unexpected field ${key}`, 400);
  const op = parsed['op'];
  if (typeof op !== 'string' || !(BRIDGE_OPS as readonly string[]).includes(op)) throw new Rejection('unknown_op', 'op is not in the bridge allowlist', 400);
  const bridgeOp = op as BridgeOp;
  const taskId = parsed['taskId'];
  if (typeof taskId !== 'string' || taskId.length === 0 || taskId.length > 300) throw new Rejection('invalid_request', 'taskId must be a bounded non-empty string', 400);
  const args = parsed['args'] ?? {};
  if (!isRecord(args)) throw new Rejection('invalid_request', 'args must be an object', 400);
  return { op: bridgeOp, taskId, args };
}

/** Runs only after the token role accepted the op, so wrong-role calls are uniformly 403 regardless of args. */
function validateArgs(op: BridgeOp, args: Record<string, unknown>): void {
  const allowed = ARG_ALLOWLIST[op];
  for (const key of Object.keys(args)) if (!allowed.includes(key)) throw new Rejection('invalid_request', `unexpected args.${key}`, 400);
}

function str(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  if (typeof value !== 'string' || value.length === 0 || value.length > 1_000) throw new Rejection('invalid_request', `${key} must be a bounded non-empty string`, 400);
  return value;
}

function count(args: Record<string, unknown>, key: string): number {
  const value = args[key];
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new Rejection('invalid_request', `${key} must be a non-negative integer`, 400);
  return value;
}

function epochs(args: Record<string, unknown>): { epoch: string; controlEpoch: number } {
  return { epoch: str(args, 'epoch'), controlEpoch: count(args, 'controlEpoch') };
}

function dispatch(runtime: BridgeTarget, op: BridgeOp, taskId: string, args: Record<string, unknown>): Promise<unknown> {
  switch (op) {
    case 'status': return Promise.resolve(runtime.status(taskId));
    case 'open': return runtime.openTask({ taskId, url: str(args, 'url') });
    case 'read': {
      const mode = args['as'];
      if (mode !== undefined && mode !== 'text' && mode !== 'value') throw new Rejection('invalid_request', 'as must be text or value', 400);
      return runtime.read(taskId, { selector: str(args, 'selector'), ...(mode === undefined ? {} : { as: mode }), ...epochs(args) });
    }
    case 'click': return runtime.click(taskId, { selector: str(args, 'selector'), ...epochs(args) });
    case 'type': return runtime.type(taskId, { selector: str(args, 'selector'), text: str(args, 'text'), ...epochs(args) });
    case 'takeover': {
      const ttlMs = args['ttlMs'];
      return runtime.takeover(taskId, { requesterId: str(args, 'requesterId'), ...(ttlMs === undefined ? {} : { ttlMs: count(args, 'ttlMs') }) });
    }
    case 'handBack': return runtime.handBack(taskId, { token: str(args, 'token') });
  }
}

function errorPayload(error: unknown): { code: string; message: string } {
  const record = isRecord(error) ? error : {};
  const raw = record['code'];
  const code = typeof raw === 'string' && /^[a-z][a-z0-9_]{1,39}$/.test(raw) ? raw : 'internal_error';
  const named = error instanceof Error && error.name === 'AuthorityError';
  return { code, message: named ? error.message.slice(0, 300) : code === 'internal_error' ? 'operation failed' : code };
}

/**
 * Loopback-only typed bridge: one POST /rpc, two bearer secrets, fixed op/argument allowlists and bounded everything.
 * The op table is split by token role before any runtime call: a model-facing child process holding only the
 * agentToken can observe and drive input, but cannot open pages, take over or hand back control; those owner ops
 * are refused with 403 forbidden_op before dispatch, so a future wiring mistake cannot turn a tool into a controller.
 */
export async function startBrowserBridge(options: BrowserBridgeOptions): Promise<BrowserBridgeServer> {
  const runtime = options.runtime;
  const requestTimeoutMs = Math.min(Math.max(options.requestTimeoutMs ?? 15_000, 100), 15_000);
  const maxConcurrent = Math.min(Math.max(options.maxConcurrent ?? 8, 1), 8);
  const maxBodyBytes = Math.min(Math.max(options.maxBodyBytes ?? 16_384, 1), 16_384);
  const agentToken = randomBytes(32).toString('base64url');
  let ownerToken = randomBytes(32).toString('base64url');
  while (ownerToken === agentToken) ownerToken = randomBytes(32).toString('base64url');
  const digests: Record<TokenRole, Buffer> = {
    agent: createHash('sha256').update(agentToken, 'utf8').digest(),
    owner: createHash('sha256').update(ownerToken, 'utf8').digest(),
  };
  const inFlight = new Set<ServerResponse>();

  const roleOf = (request: IncomingMessage): TokenRole | null => {
    const header = request.headers.authorization;
    if (typeof header !== 'string' || !header.startsWith('Bearer ')) return null;
    const candidate = createHash('sha256').update(header.slice(7), 'utf8').digest();
    if (timingSafeEqual(candidate, digests.agent)) return 'agent';
    if (timingSafeEqual(candidate, digests.owner)) return 'owner';
    return null;
  };
  const requestPath = (request: IncomingMessage): string => {
    try { return new URL(request.url ?? '/', 'http://127.0.0.1').pathname; } catch { return ''; }
  };

  const server = createServer((request, response) => { void serve(request, response); });
  async function serve(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const timer = setTimeout(() => { send(response, 504, { code: 'timeout', message: `request exceeded ${requestTimeoutMs}ms` }); }, requestTimeoutMs);
    try {
      if (request.method !== 'POST' || requestPath(request) !== '/rpc') {
        send(response, 404, { code: 'not_found', message: 'only POST /rpc is served' });
        return;
      }
      const role = roleOf(request);
      if (role === null) {
        send(response, 401, { code: 'unauthorized', message: 'missing or invalid bearer token' });
        return;
      }
      if (inFlight.size >= maxConcurrent) {
        send(response, 429, { code: 'busy', message: 'bridge concurrency limit reached' });
        return;
      }
      inFlight.add(response);
      response.once('close', () => { inFlight.delete(response); });
      const body = await readBody(request, maxBodyBytes);
      if (body.kind === 'too_large') throw new Rejection('body_too_large', `request body exceeds ${maxBodyBytes} bytes`, 413);
      const call = parseEnvelope(body.text);
      if (!ROLE_OPS[role].includes(call.op)) throw new Rejection('forbidden_op', `${role} token may not call ${call.op}`, 403);
      validateArgs(call.op, call.args);
      send(response, 200, { result: await dispatch(runtime, call.op, call.taskId, call.args) });
    } catch (error) {
      if (error instanceof Rejection) send(response, error.status, { code: error.code, message: error.message });
      else send(response, 400, errorPayload(error));
    } finally {
      clearTimeout(timer);
      inFlight.delete(response);
    }
  }

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { resolve(); });
  });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('bridge failed to bind a loopback port');
  return {
    url: `http://127.0.0.1:${address.port}/rpc`,
    agentToken,
    ownerToken,
    async close(): Promise<void> {
      server.closeAllConnections();
      await new Promise<void>((resolve) => { server.close(() => { resolve(); }); });
    },
  };
}

export class BrowserBridgeError extends Error {
  constructor(readonly code: string, message: string) { super(message); this.name = 'BrowserBridgeError'; }
}

export interface BrowserBridgeClientOptions { url: string; token: string; timeoutMs?: number; }
export interface BrowserBridgeClient {
  status(taskId: string): Promise<BrowserStatus>;
  open(input: { taskId: string; url: string }): Promise<BrowserStatus>;
  read(input: { taskId: string; selector: string; as?: 'text' | 'value'; epoch: string; controlEpoch: number }): Promise<string>;
  click(input: { taskId: string; selector: string; epoch: string; controlEpoch: number }): Promise<Point>;
  type(input: { taskId: string; selector: string; text: string; epoch: string; controlEpoch: number }): Promise<{ ok: true }>;
  takeover(input: { taskId: string; requesterId: string; ttlMs?: number }): Promise<OwnerGrant>;
  handBack(input: { taskId: string; token: string }): Promise<HandBack>;
}

/**
 * Client factory: one token, no role inference. The caller's process decides whether it hands the child the
 * agentToken (normal DSH tool subprocess) or the ownerToken (parent-side UI/HTTP control), and the server
 * enforces the role on every call, so a client cannot promote itself by choosing different ops.
 */
export function createBrowserBridgeClient(options: BrowserBridgeClientOptions): BrowserBridgeClient {
  const endpoint = options.url;
  const token = options.token;
  const timeoutMs = Math.min(Math.max(options.timeoutMs ?? 15_000, 100), 15_000);

  async function rpc<T>(op: BridgeOp, taskId: string, args: Record<string, unknown>): Promise<T> {
    let response: Awaited<ReturnType<typeof fetch>>;
    try {
      response = await fetch(endpoint, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ op, taskId, args }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      const timedOut = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
      throw new BrowserBridgeError(timedOut ? 'timeout' : 'bridge_unreachable', timedOut ? `bridge request exceeded ${timeoutMs}ms` : 'bridge is unreachable');
    }
    let payload: unknown = null;
    try { payload = await response.json(); } catch { payload = null; }
    if (!response.ok) {
      const code = isRecord(payload) && typeof payload['code'] === 'string' ? payload['code'] : 'bridge_error';
      const message = isRecord(payload) && typeof payload['message'] === 'string' ? payload['message'] : `bridge returned HTTP ${response.status}`;
      throw new BrowserBridgeError(code, message);
    }
    if (!isRecord(payload) || !('result' in payload)) throw new BrowserBridgeError('invalid_response', 'bridge returned an unexpected payload');
    return payload['result'] as T;
  }

  return {
    status: (taskId) => rpc<BrowserStatus>('status', taskId, {}),
    open: (input) => rpc<BrowserStatus>('open', input.taskId, { url: input.url }),
    read: (input) => rpc<string>('read', input.taskId, {
      selector: input.selector, ...(input.as === undefined ? {} : { as: input.as }), epoch: input.epoch, controlEpoch: input.controlEpoch,
    }),
    click: (input) => rpc<Point>('click', input.taskId, { selector: input.selector, epoch: input.epoch, controlEpoch: input.controlEpoch }),
    type: (input) => rpc<{ ok: true }>('type', input.taskId, { selector: input.selector, text: input.text, epoch: input.epoch, controlEpoch: input.controlEpoch }),
    takeover: (input) => rpc<OwnerGrant>('takeover', input.taskId, { requesterId: input.requesterId, ...(input.ttlMs === undefined ? {} : { ttlMs: input.ttlMs }) }),
    handBack: (input) => rpc<HandBack>('handBack', input.taskId, { token: input.token }),
  };
}
