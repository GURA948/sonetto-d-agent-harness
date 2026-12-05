/**
 * P0-05c parent-side device plane for the hubs preview. It opens the real
 * PhoneNodeTransport on its own data root (it takes its own ControllerLease),
 * serves /phone/ws on 127.0.0.1:0, and exposes a parent owner plane that pairs
 * synthetic clients and binds a session to one connected node with read/write
 * grants. The model never supplies a node id, epoch or action target; the agent
 * bridge resolves the session binding and calls dispatchRead/dispatchWrite.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { openPhoneNodeTransport, type PhoneNodeTransport, type WriteOutcome } from '../device/phone-node-transport.js';
import { startDeviceBridge, type DeviceBridgeServer } from './device-bridge.js';

export interface PreviewDeviceOptions { root: string; commandTimeoutMs?: number }
export interface PreviewDevice {
  url: string; agentToken: string; ownerUrl: string; ownerToken: string; close(): Promise<void>;
}
export class PreviewDeviceError extends Error {
  constructor(readonly code: string, message: string) { super(message); this.name = 'PreviewDeviceError'; }
}
const BODY_LIMIT = 4_096;
const send = (response: ServerResponse, status: number, body: unknown): void => { if (response.headersSent) return; response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); response.end(JSON.stringify(body)); };
const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const codeOf = (error: unknown): string => { const raw = isRecord(error) ? error['code'] : undefined; return typeof raw === 'string' && /^[a-z][a-z0-9_]{1,39}$/.test(raw) ? raw : 'internal_error'; };
const messageOf = (error: unknown): string => (error instanceof Error ? error.message.slice(0, 300) : codeOf(error));
function readBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((accept, reject) => {
    let size = 0; let text = '';
    request.setEncoding('utf8');
    request.on('data', (chunk: string) => {
      size += Buffer.byteLength(chunk);
      if (size > BODY_LIMIT) { reject(new PreviewDeviceError('body_too_large', 'request body exceeds 4096 bytes')); request.destroy(); return; }
      text += chunk;
    });
    request.once('error', reject);
    request.once('end', () => {
      try {
        const value: unknown = JSON.parse(text);
        if (!isRecord(value)) throw new PreviewDeviceError('invalid_request', 'body must be a JSON object');
        accept(value);
      } catch (error) { reject(error instanceof PreviewDeviceError ? error : new PreviewDeviceError('invalid_request', 'body must be JSON')); }
    });
  });
}
const allowed = (body: Record<string, unknown>, keys: readonly string[]): void => {
  if (Object.keys(body).some((key) => !keys.includes(key))) throw new PreviewDeviceError('invalid_request', 'unexpected request field');
};
const textField = (body: Record<string, unknown>, key: string, max: number): string => {
  const value = body[key];
  if (typeof value !== 'string' || value.length === 0 || value.length > max) throw new PreviewDeviceError('invalid_request', `${key} must be a bounded non-empty string`);
  return value;
};
async function closeServer(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((accept) => server.close(() => accept()));
}

export async function startPreviewDevice(options: PreviewDeviceOptions): Promise<PreviewDevice> {
  const outcomes = new Map<string, { resolve: (state: string) => void; timer: NodeJS.Timeout }>();
  const onWriteOutcome = (outcome: WriteOutcome): void => {
    const waiter = outcomes.get(outcome.requestKey);
    if (waiter === undefined) return;
    outcomes.delete(outcome.requestKey);
    clearTimeout(waiter.timer);
    waiter.resolve(outcome.state);
  };
  const transport: PhoneNodeTransport = await openPhoneNodeTransport({
    dataDir: join(options.root, 'data', 'device'), onWriteOutcome,
    ...(options.commandTimeoutMs === undefined ? {} : { commandTimeoutMs: options.commandTimeoutMs }),
  });
  type Binding = { nodeId: string; read: boolean; write: boolean; requestKeys: Set<string> };
  const bindings = new Map<string, Binding>();
  const kinds = ['read', 'write'] as const;
  const nodeOwners = new Map<string, string>();
  function release(sessionId: string, binding: Binding): void {
    for (const kind of kinds) transport.revokeFixtureCapability(binding.nodeId, kind);
    nodeOwners.delete(binding.nodeId);
    bindings.delete(sessionId);
  }
  function requireCurrent(sessionId: string, binding: Binding | undefined): void {
    if (!binding || bindings.get(sessionId) !== binding) {
      throw new PreviewDeviceError('binding_changed', 'device binding changed during the request');
    }
  }
  const waitOutcome = (requestKey: string, ms: number): Promise<string> => new Promise((resolve) => {
    const timer = setTimeout(() => { outcomes.delete(requestKey); resolve('pending'); }, ms);
    outcomes.set(requestKey, { resolve, timer });
  });
  let bridge: DeviceBridgeServer | null = null;
  let ownerBound = false;
  let closing: Promise<void> | null = null;
  const ownerToken = randomBytes(32).toString('base64url');
  const ownerDigest = createHash('sha256').update(ownerToken, 'utf8').digest();
  const authorized = (request: IncomingMessage): boolean => {
    const header = request.headers.authorization;
    if (typeof header !== 'string' || !header.startsWith('Bearer ')) return false;
    return timingSafeEqual(createHash('sha256').update(header.slice(7), 'utf8').digest(), ownerDigest);
  };
  const ownerServer = createServer((request, response) => { void serveOwner(request, response); });
  async function serveOwner(request: IncomingMessage, response: ServerResponse): Promise<void> {
    try {
      if (!authorized(request)) { send(response, 401, { code: 'unauthorized', message: 'missing or invalid owner bearer token' }); return; }
      const path = new URL(request.url ?? '/', 'http://127.0.0.1').pathname;
      if (request.method === 'GET' && path === '/status') {
        send(response, 200, { wsPort: transport.port, bindings: Object.fromEntries(Array.from(bindings, ([id, binding]) => [id, binding.nodeId])), writes: transport.records() }); return;
      }
      if (request.method !== 'POST' || !['/pair', '/bind', '/unbind'].includes(path)) {
        send(response, 404, { code: 'not_found', message: 'only GET /status and POST /pair|/bind|/unbind are served' }); return;
      }
      const body = await readBody(request);
      if (path === '/pair') {
        allowed(body, []);
        const installation = transport.installations.provision();
        send(response, 200, { installationId: installation.id, credential: installation.credential, wsUrl: `ws://127.0.0.1:${transport.port}/phone/ws` });
        return;
      }
      if (path === '/bind') {
        allowed(body, ['sessionId', 'nodeId', 'read', 'write']);
        const sessionId = textField(body, 'sessionId', 200), nodeId = textField(body, 'nodeId', 128);
        if (body.read !== undefined && typeof body.read !== 'boolean') throw new PreviewDeviceError('invalid_request', 'read must be boolean');
        if (body.write !== undefined && typeof body.write !== 'boolean') throw new PreviewDeviceError('invalid_request', 'write must be boolean');
        const owner = nodeOwners.get(nodeId);
        if (owner !== undefined && owner !== sessionId) throw new PreviewDeviceError('node_already_bound', 'node is already bound to another session');
        const prior = bindings.get(sessionId);
        const sameNode = prior?.nodeId === nodeId;
        const next: Binding = { nodeId, read: body.read !== false, write: body.write !== false,
          requestKeys: sameNode ? prior.requestKeys : new Set() };
        if (!sameNode || prior.read !== next.read || prior.write !== next.write) {
          const added = kinds.filter(kind => next[kind] && !(sameNode && prior[kind]));
          for (const kind of added) {
            if (!transport.approveFixtureCapability(nodeId, kind) || !transport.grantFixtureTask(sessionId, nodeId, kind)) {
              for (const rollback of added) transport.revokeFixtureCapability(nodeId, rollback);
              throw new PreviewDeviceError('binding_failed', 'device capability could not be granted');
            }
          }
          if (prior && !sameNode) release(sessionId, prior);
          for (const kind of kinds) if (!next[kind]) transport.revokeFixtureCapability(nodeId, kind);
          bindings.set(sessionId, next);
          nodeOwners.set(nodeId, sessionId);
        }
        send(response, 200, { sessionId, nodeId }); return;
      }
      allowed(body, ['sessionId']);
      const sessionId = textField(body, 'sessionId', 200);
      const binding = bindings.get(sessionId);
      if (binding) release(sessionId, binding);
      send(response, 200, { sessionId, nodeId: binding?.nodeId ?? null });
    } catch (error) { send(response, 400, { code: codeOf(error), message: messageOf(error) }); }
  }
  try {
    await new Promise<void>((accept, reject) => {
      ownerServer.once('error', reject);
      ownerServer.listen(0, '127.0.0.1', () => { ownerBound = true; accept(); });
    });
    bridge = await startDeviceBridge({
      resolveBinding: (sessionId) => bindings.get(sessionId)?.nodeId,
      status: (nodeId) => {
        const sessionId = nodeOwners.get(nodeId);
        const binding = sessionId === undefined ? undefined : bindings.get(sessionId);
        return { nodeId, writes: transport.records().filter(record => binding?.requestKeys.has(record.requestKey)) };
      },
      read: async (nodeId, sessionId) => {
        const binding = bindings.get(sessionId);
        const result = await transport.dispatchRead(sessionId, nodeId);
        requireCurrent(sessionId, binding);
        return result;
      },
      write: async (nodeId, sessionId) => {
        const binding = bindings.get(sessionId)!;
        const result = transport.dispatchWrite(sessionId, nodeId);
        if (!result.ok) throw new PreviewDeviceError(result.reason, result.reason);
        binding.requestKeys.add(result.requestKey);
        const state = await waitOutcome(result.requestKey, 10_000);
        requireCurrent(sessionId, binding);
        return { requestKey: result.requestKey, state };
      },
    });
  } catch (error) {
    if (ownerBound) await closeServer(ownerServer).catch(() => undefined);
    throw new PreviewDeviceError('preview_device_start_failed', `owner plane or device bridge failed: ${messageOf(error)}`);
  }
  const address = ownerServer.address();
  if (address === null || typeof address === 'string') throw new PreviewDeviceError('preview_device_start_failed', 'owner plane did not bind a loopback port');
  return {
    url: bridge.url, agentToken: bridge.agentToken, ownerUrl: `http://127.0.0.1:${address.port}`, ownerToken,
    close(): Promise<void> {
      closing ??= (async () => {
        await closeServer(ownerServer).catch(() => undefined);
        await bridge?.close().catch(() => undefined);
        await transport.close().catch(() => undefined);
        for (const waiter of [...outcomes.values()]) { clearTimeout(waiter.timer); waiter.resolve('pending'); }
        outcomes.clear(); bindings.clear(); nodeOwners.clear();
      })();
      return closing;
    },
  };
}
