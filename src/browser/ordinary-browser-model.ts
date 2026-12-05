import { timingSafeEqual } from 'node:crypto';
import { createServer, type ServerResponse } from 'node:http';
import { performance } from 'node:perf_hooks';
import { AppError } from '../errors.js';
import { connectorBinding, hiddenConnectorSessions } from '../connectors/session-binding.js';
import type { BrowserTakeoverService } from '../browser-takeover.js';

export const BROWSER_VERIFY_COMMAND = '/browser verify';
const ROUTE = '/verify';
const MAX_WAIT_MS = 45_000;
const TURN_RESERVE_MS = 2_000;

interface BrowserModelClient { origin: string; token: string }
interface Source { owner: string; sessionId: string; turnId: string; runtimeId: string; contextVersion: string }
interface Invocation extends Source { abort: AbortController; deadline: number; sessionVersion: string; called: boolean }

export function browserModelClient(env: NodeJS.ProcessEnv): BrowserModelClient | undefined {
  const { MUSE_INTERNAL_BROWSER_ORIGIN: origin, MUSE_INTERNAL_BROWSER_TOKEN: token } = env;
  if (origin && /^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(origin) && token && /^[A-Za-z0-9_-]{43}$/.test(token)) return { origin, token };
}

export async function verifyOrdinaryBrowser(client: BrowserModelClient, runtimeId: string, turnId: string, callId: string, signal: AbortSignal) {
  const response = await fetch(client.origin + ROUTE, {
    method: 'POST', redirect: 'error', signal,
    headers: { authorization: `Bearer ${client.token}`, 'x-muse-runtime': runtimeId, 'x-muse-turn': turnId, 'x-muse-call': callId },
  });
  const value = await response.json() as { clicks?: unknown; error?: unknown };
  if (!response.ok || value.clicks !== 1) {
    const code = typeof value.error === 'string' && /^[a-z_]{1,60}$/.test(value.error) ? value.error : 'browser_verification_interrupted';
    throw new AppError(code, 409);
  }
  return { verified: true, clicks: 1, message: '已在交还后的同一页面核验一次确认。' };
}

function send(response: ServerResponse, status: number, payload: { clicks: 1 } | { error: string }) {
  if (response.destroyed) return;
  response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(payload));
}

/** The private listener can only consume one live admission from ordinary H's own model run. */
export async function openOrdinaryBrowserModel(browsers: BrowserTakeoverService, owner: string, token: string, turnBudgetMs: number) {
  const secret = Buffer.from(`Bearer ${token}`);
  const { store } = browsers;
  const budget = Math.min(MAX_WAIT_MS, turnBudgetMs - TURN_RESERVE_MS);
  let invocation: Invocation | undefined;
  let host: string;

  function current(run: Invocation) {
    run.abort.signal.throwIfAborted();
    if (performance.now() >= run.deadline) throw new AppError('browser_wait_expired', 409);
    const session = store.session(run.sessionId);
    const turn = store.activeTurn(run.sessionId);
    const runtime = store.runtimeConversation(run.runtimeId);
    if (invocation !== run || session.kind !== 'main' || session.archived || session.version !== run.sessionVersion ||
        turn?.id !== run.turnId || turn.status !== 'running' || turn.message.trim() !== BROWSER_VERIFY_COMMAND ||
        store.latestVisibleTurnId(run.sessionId) !== turn.id || connectorBinding(store, run.sessionId) ||
        runtime?.sessionId !== run.sessionId || runtime.contextVersion !== run.contextVersion || store.life.contextVersion() !== run.contextVersion) {
      throw new AppError('browser_turn_stale', 409);
    }
    store.permissions.assertTurn(run.turnId);
    store.life.assertCurrent(run.turnId);
  }

  const interrupt = (run: Invocation, code = 'browser_verification_interrupted') => run.abort.abort(new AppError(code, 409));
  const server = createServer({ headersTimeout: 5000, requestTimeout: 5000 }, (request, response) => {
    const auth = Buffer.from(request.headers.authorization ?? '');
    if (auth.length !== secret.length || !timingSafeEqual(auth, secret)) return send(response, 401, { error: 'browser_tool_unauthorized' });
    if (request.url !== ROUTE || request.method !== 'POST' || request.headers.host !== host ||
        request.headers['transfer-encoding'] || ![undefined, '0'].includes(request.headers['content-length'])) {
      return send(response, 400, { error: 'invalid_browser_action' });
    }
    const run = invocation;
    const callId = request.headers['x-muse-call'];
    if (!run || request.headers['x-muse-runtime'] !== run.runtimeId || request.headers['x-muse-turn'] !== run.turnId ||
        typeof callId !== 'string' || !/^[A-Za-z0-9_-]{1,160}$/.test(callId)) {
      return send(response, 403, { error: 'explicit_browser_request_required' });
    }
    if (run.called) return send(response, 409, { error: 'browser_call_already_used' });
    run.called = true;
    const connection = new AbortController();
    response.once('close', () => { if (!response.writableEnded) connection.abort(new AppError('browser_verification_interrupted', 409)); });
    const signal = AbortSignal.any([run.abort.signal, connection.signal]);
    const check = () => { signal.throwIfAborted(); current(run); };
    const scope = () => ({ owner: run.owner, hidden: hiddenConnectorSessions(store, run.owner) });
    void browsers.ordinaryModelVerification(run.sessionId, run.turnId, scope, signal, check).then(result => {
      check();
      send(response, 200, result);
    }).catch(error => send(response, error instanceof AppError ? error.status : 409,
      { error: error instanceof AppError ? error.code : 'browser_verification_interrupted' }));
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const { port } = server.address() as { port: number };
  host = `127.0.0.1:${port}`;
  return {
    environment: { MUSE_INTERNAL_BROWSER_ORIGIN: `http://${host}`, MUSE_INTERNAL_BROWSER_TOKEN: token },
    begin(source: Source) {
      if (source.owner !== owner || budget <= 0 || invocation) return;
      const run: Invocation = { ...source, sessionVersion: store.session(source.sessionId).version,
        deadline: performance.now() + budget, abort: new AbortController(), called: false };
      const timer = setTimeout(() => run.abort.abort(new AppError('browser_wait_expired', 409)), budget);
      invocation = run;
      return () => {
        clearTimeout(timer);
        interrupt(run);
        if (invocation === run) invocation = undefined;
      };
    },
    cancel(turnId?: string) {
      if (invocation && (turnId === undefined || invocation.turnId === turnId)) {
        interrupt(invocation, turnId === undefined ? 'session_lost' : 'browser_verification_interrupted');
      }
    },
    close() {
      this.cancel();
      return new Promise<void>((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve());
        server.closeAllConnections();
      });
    },
  };
}

export type OrdinaryBrowserModel = Awaited<ReturnType<typeof openOrdinaryBrowserModel>>;
