/**
 * P0-05b parent-side browser plane for the hubs preview. It owns the only
 * BrowserRuntime (lazily constructed on the first owner open), exposes a parent
 * owner control plane on 127.0.0.1:0 (Bearer ownerToken) with exactly open/
 * takeover/hand-back/status, and starts the frozen typed agent bridge. The DSH
 * child only ever receives the bridge agentToken; the owner token stays here and
 * in a 0600 host descriptor, never in logs. No raw CDP, arbitrary URL or second
 * task is accepted: the runtime enforces the loopback allowlist and single task.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { dirname, join } from 'node:path';
import { BrowserRuntime, type BrowserCloseReport } from '../browser/browser-runtime.js';
import { startBrowserBridge, type BrowserBridgeServer, type BridgeTarget, type BrowserStatus } from '../browser/browser-bridge.js';

export interface PreviewBrowserOptions {
  origins: readonly string[]; paths: readonly string[];
  chromePath?: string; ownerTtlMs?: number; closeReportPath: string;
}
export interface PreviewBrowser {
  url: string; agentToken: string; ownerUrl: string; ownerToken: string;
  close(): Promise<void>;
}
export class PreviewBrowserError extends Error {
  constructor(readonly code: string, message: string) { super(message); this.name = 'PreviewBrowserError'; }
}
const BODY_LIMIT = 4_096;
const send = (response: ServerResponse, status: number, body: unknown): void => {
  if (response.headersSent) return;
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  response.end(JSON.stringify(body));
};
const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const codeOf = (error: unknown): string => {
  const raw = isRecord(error) ? error['code'] : undefined;
  return typeof raw === 'string' && /^[a-z][a-z0-9_]{1,39}$/.test(raw) ? raw : 'internal_error';
};
const messageOf = (error: unknown): string => (error instanceof Error ? error.message.slice(0, 300) : codeOf(error));

function readBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((accept, reject) => {
    let size = 0; let text = '';
    request.setEncoding('utf8');
    request.on('data', (chunk: string) => {
      size += Buffer.byteLength(chunk);
      if (size > BODY_LIMIT) { reject(new PreviewBrowserError('body_too_large', 'request body exceeds 4096 bytes')); request.destroy(); return; }
      text += chunk;
    });
    request.once('error', reject);
    request.once('end', () => {
      try {
        const value: unknown = JSON.parse(text);
        if (!isRecord(value)) throw new PreviewBrowserError('invalid_request', 'body must be a JSON object');
        accept(value);
      } catch (error) { reject(error instanceof PreviewBrowserError ? error : new PreviewBrowserError('invalid_request', 'body must be JSON')); }
    });
  });
}
/** Exact keys only: no smuggled task/CDP/token fields beyond the fixed op shape. */
function allowed(body: Record<string, unknown>, keys: readonly string[]): void {
  if (Object.keys(body).some((key) => !keys.includes(key))) throw new PreviewBrowserError('invalid_request', 'unexpected request field');
}
function textField(body: Record<string, unknown>, key: string, max: number): string {
  const value = body[key];
  if (typeof value !== 'string' || value.length === 0 || value.length > max) throw new PreviewBrowserError('invalid_request', `${key} must be a bounded non-empty string`);
  return value;
}
async function closeServer(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((accept) => server.close(() => accept()));
}

export async function startPreviewBrowser(options: PreviewBrowserOptions): Promise<PreviewBrowser> {
  const origins = [...options.origins], paths = [...options.paths];
  let runtime: BrowserRuntime | null = null;
  let opening: { sessionId: string; url: string; result: Promise<BrowserStatus> } | null = null;
  let taskId: string | null = null;
  let profileDir: string | null = null;
  let closing: Promise<void> | null = null;
  let closed = false;
  const need = (): BrowserRuntime => {
    if (runtime === null || taskId === null) throw new PreviewBrowserError('task_not_open', 'no task is open on this browser plane');
    return runtime;
  };
  const open = (sessionId: string, url: string): Promise<BrowserStatus> => {
    if (closed) return Promise.reject(new PreviewBrowserError('authority_closed', 'browser plane is closed'));
    if (opening !== null) {
      if (opening.sessionId === sessionId && opening.url === url) return opening.result;
      return Promise.reject(new PreviewBrowserError('single_task_only', 'a different browser open is pending'));
    }
    if (runtime !== null) return runtime.openTask({ taskId: sessionId, url });
    const result = (async () => {
      profileDir ??= mkdtempSync(join(dirname(options.closeReportPath), 'browser-profile-'));
      const created = await BrowserRuntime.open({
        allowlist: { origins, paths }, ownerTaskId: sessionId, profileDir,
        ...(options.chromePath === undefined ? {} : { chromePath: options.chromePath }),
        ...(options.ownerTtlMs === undefined ? {} : { ownerTtlMs: options.ownerTtlMs }),
      });
      runtime = created;
      try {
        const status = await created.openTask({ taskId: sessionId, url });
        if (closed) throw new PreviewBrowserError('authority_closed', 'browser plane is closed');
        taskId = sessionId;
        return status;
      } catch (error) {
        if (!closed) {
          await created.close();
          runtime = null;
          if (profileDir !== null) rmSync(profileDir, { recursive: true, force: true });
          profileDir = null;
        }
        throw error;
      }
    })().finally(() => { opening = null; });
    opening = { sessionId, url, result };
    return result;
  };
  const target: BridgeTarget = {
    openTask: (input) => open(input.taskId, input.url),
    status: (id) => need().status(id), read: (id, args) => need().read(id, args),
    click: (id, args) => need().click(id, args), type: (id, args) => need().type(id, args),
    takeover: (id, args) => need().takeover(id, args), handBack: (id, args) => need().handBack(id, args),
  };
  const ownerToken = randomBytes(32).toString('base64url');
  const ownerDigest = createHash('sha256').update(ownerToken, 'utf8').digest();
  const authorized = (request: IncomingMessage): boolean => {
    const header = request.headers.authorization;
    if (typeof header !== 'string' || !header.startsWith('Bearer ')) return false;
    return timingSafeEqual(createHash('sha256').update(header.slice(7), 'utf8').digest(), ownerDigest);
  };
  const payload = (): Record<string, unknown> => {
    if (runtime === null || taskId === null) return { open: false, taskId: null, chromePid: null, commands: 0, state: 'idle', lostReason: null };
    const snapshot = runtime.status(taskId);
    return { open: true, taskId, chromePid: runtime.chromePid, commands: runtime.commandCount(taskId),
      state: snapshot.state, controlEpoch: snapshot.controlEpoch, lostReason: snapshot.lostReason };
  };
  const ownerServer = createServer((request, response) => { void serveOwner(request, response); });
  async function serveOwner(request: IncomingMessage, response: ServerResponse): Promise<void> {
    try {
      if (!authorized(request)) { send(response, 401, { code: 'unauthorized', message: 'missing or invalid owner bearer token' }); return; }
      const path = new URL(request.url ?? '/', 'http://127.0.0.1').pathname;
      if (request.method === 'GET' && path === '/status') { send(response, 200, payload()); return; }
      if (request.method !== 'POST' || !['/open', '/takeover', '/hand-back'].includes(path)) {
        send(response, 404, { code: 'not_found', message: 'only GET /status and POST /open|/takeover|/hand-back are served' }); return;
      }
      const body = await readBody(request);
      if (path === '/open') {
        allowed(body, ['sessionId', 'url']);
        send(response, 200, await open(textField(body, 'sessionId', 200), textField(body, 'url', 2_000)));
        return;
      }
      const id = taskId;
      if (id === null) throw new PreviewBrowserError('task_not_open', 'no task is open on this browser plane');
      if (path === '/takeover') {
        allowed(body, ['ttlMs']);
        const ttl = body.ttlMs;
        if (ttl !== undefined && (!Number.isSafeInteger(ttl) || (ttl as number) < 1_000 || (ttl as number) > 300_000)) throw new PreviewBrowserError('invalid_request', 'ttlMs must be 1000–300000');
        send(response, 200, await need().takeover(id, { requesterId: 'preview-owner', ...(ttl === undefined ? {} : { ttlMs: ttl as number }) }));
        return;
      }
      allowed(body, ['token']);
      send(response, 200, await need().handBack(id, { token: textField(body, 'token', 200) }));
    } catch (error) { send(response, 400, { code: codeOf(error), message: messageOf(error) }); }
  }
  let bridge: BrowserBridgeServer | null = null;
  let ownerBound = false;
  try {
    await new Promise<void>((accept, reject) => {
      ownerServer.once('error', reject);
      ownerServer.listen(0, '127.0.0.1', () => { ownerBound = true; accept(); });
    });
    bridge = await startBrowserBridge({ runtime: target, requestTimeoutMs: 15_000 });
  } catch (error) {
    if (ownerBound) await closeServer(ownerServer).catch(() => undefined);
    throw new PreviewBrowserError('preview_browser_start_failed', `owner plane or agent bridge failed: ${messageOf(error)}`);
  }
  const ownerAddress = ownerServer.address();
  if (ownerAddress === null || typeof ownerAddress === 'string') throw new PreviewBrowserError('preview_browser_start_failed', 'owner plane did not bind a loopback port');
  const bridgeUrl = bridge.url, agentToken = bridge.agentToken;
  const ownerUrl = `http://127.0.0.1:${ownerAddress.port}`;
  return {
    url: bridgeUrl, agentToken, ownerUrl, ownerToken,
    close(): Promise<void> {
      closing ??= (async () => {
        closed = true;
        await closeServer(ownerServer).catch(() => undefined);
        await bridge?.close().catch(() => undefined);
        await opening?.result.catch(() => undefined);
        const lastCommands = runtime !== null && taskId !== null ? runtime.commandCount(taskId) : 0;
        const chromePid = runtime?.chromePid ?? null;
        let report: BrowserCloseReport | undefined;
        try {
          report = await runtime?.close();
          if (profileDir !== null) rmSync(profileDir, { recursive: true, force: true });
        } finally {
          const profileRemoved = profileDir === null || !existsSync(profileDir);
          try {
            writeFileSync(options.closeReportPath, JSON.stringify({
              at: Date.now(), lastCommandCount: lastCommands, taskId: report?.taskId ?? taskId,
              chromePid: report?.chromePid ?? chromePid, chromeAlive: report?.chromeAlive ?? runtime?.chromeAlive ?? false,
              profileDir, profileRemoved,
            }), { mode: 0o600 });
          } catch { /* evidence only */ }
        }
      })();
      return closing;
    },
  };
}
