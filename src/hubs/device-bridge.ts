/**
 * P0-05c loopback agent bridge for the device plane. It exposes exactly
 * status/read/write over one POST /rpc, authenticated by the agent token, and
 * resolves the session -> node binding itself. The model/child cannot name a
 * node, epoch or another task; unknown args are rejected before any dispatch.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';

export type DeviceOp = 'status' | 'read' | 'write';
export interface DeviceBridgeTarget {
  resolveBinding(sessionId: string): string | undefined;
  status(nodeId: string): unknown;
  read(nodeId: string, sessionId: string): Promise<unknown>;
  write(nodeId: string, sessionId: string): Promise<{ requestKey: string; state: string }>;
}
export interface DeviceBridgeServer { readonly url: string; readonly agentToken: string; close(): Promise<void> }
export class DeviceBridgeError extends Error {
  constructor(readonly code: string, message: string) { super(message); this.name = 'DeviceBridgeError'; }
}
const OPS: readonly DeviceOp[] = ['status', 'read', 'write'];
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
      if (size > BODY_LIMIT) { reject(new DeviceBridgeError('body_too_large', 'request body exceeds 4096 bytes')); request.destroy(); return; }
      text += chunk;
    });
    request.once('error', reject);
    request.once('end', () => {
      try { const value: unknown = JSON.parse(text); if (!isRecord(value)) throw new DeviceBridgeError('invalid_request', 'body must be an object'); accept(value); }
      catch (error) { reject(error instanceof DeviceBridgeError ? error : new DeviceBridgeError('invalid_request', 'body must be JSON')); }
    });
  });
}
async function closeServer(server: import('node:http').Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((accept) => server.close(() => accept()));
}

export async function startDeviceBridge(target: DeviceBridgeTarget): Promise<DeviceBridgeServer> {
  const agentToken = randomBytes(32).toString('base64url');
  const digest = createHash('sha256').update(agentToken, 'utf8').digest();
  const authorized = (request: IncomingMessage): boolean => {
    const header = request.headers.authorization;
    if (typeof header !== 'string' || !header.startsWith('Bearer ')) return false;
    return timingSafeEqual(createHash('sha256').update(header.slice(7), 'utf8').digest(), digest);
  };
  const server = createServer((request, response) => { void serve(request, response); });
  async function serve(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const timer = setTimeout(() => send(response, 504, { code: 'timeout', message: 'device bridge request timed out' }), 15_000);
    try {
      if (request.method !== 'POST' || new URL(request.url ?? '/', 'http://127.0.0.1').pathname !== '/rpc') {
        send(response, 404, { code: 'not_found', message: 'only POST /rpc is served' }); return;
      }
      if (!authorized(request)) { send(response, 401, { code: 'unauthorized', message: 'missing or invalid agent bearer token' }); return; }
      const body = await readBody(request);
      if (Object.keys(body).some((key) => !['op', 'taskId', 'args'].includes(key))) throw new DeviceBridgeError('invalid_request', 'unexpected request field');
      const op = body.op, taskId = body.taskId, args = body.args;
      if (typeof op !== 'string' || !OPS.includes(op as DeviceOp)) throw new DeviceBridgeError('invalid_op', 'only status/read/write are served');
      if (typeof taskId !== 'string' || taskId.length === 0 || taskId.length > 200) throw new DeviceBridgeError('invalid_request', 'taskId is required');
      if (args !== undefined && (!isRecord(args) || Object.keys(args).length !== 0)) throw new DeviceBridgeError('invalid_request', 'args must be empty');
      const nodeId = target.resolveBinding(taskId);
      if (nodeId === undefined) throw new DeviceBridgeError('task_not_bound', 'session has no device binding');
      let result: unknown;
      if (op === 'status') result = target.status(nodeId);
      else if (op === 'read') result = await target.read(nodeId, taskId);
      else result = await target.write(nodeId, taskId);
      send(response, 200, { result });
    } catch (error) { send(response, 400, { code: codeOf(error), message: error instanceof Error ? error.message.slice(0, 300) : codeOf(error) }); }
    finally { clearTimeout(timer); }
  }
  await new Promise<void>((accept, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { accept(); });
  });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new DeviceBridgeError('bridge_bind_failed', 'device bridge did not bind a loopback port');
  return {
    url: `http://127.0.0.1:${address.port}/rpc`, agentToken,
    close: () => closeServer(server),
  };
}
