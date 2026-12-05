import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type ServerResponse } from 'node:http';
import type { CredentialRecord, CredentialStore } from '../credentials/broker.js';
import { AppError } from '../errors.js';
import { DIDA365_LOCAL_SECRET_REF, openDida365LocalPilot, type Dida365LocalPeer } from './dida365-local.js';

const CALLBACK = '/oauth/dida365/callback';
const SCOPE = 'tasks:read';
const MAX_MS = 300_000;
const MAX_JSON_BYTES = 64 * 1024;

/** Normalized assertions from a trusted verifier, regardless of its proof mechanism. */
export interface VerifiedDida365Access {
  readonly active: boolean;
  readonly iss: string;
  readonly client_id: string;
  readonly sub: string;
  readonly token_type: string;
  readonly scope: string;
  readonly aud: string | readonly string[];
  readonly exp: number;
  readonly nbf?: number;
}

interface TrialConfig {
  readonly issuer: string;
  readonly authorizationEndpoint: string;
  readonly tokenEndpoint: string;
  readonly resource: string;
  readonly clientId: string;
  readonly subject: string;
  readonly accountId: string;
  readonly revision: number;
  readonly callbackPort?: number;
  readonly timeoutMs?: number;
  /** Operator-selected trusted source of verified claims. The trial cannot infer an audience from a token. */
  readonly verifyAccessToken: (token: string, signal: AbortSignal) => Promise<VerifiedDida365Access>;
  readonly connect: (resource: string, token: string, signal: AbortSignal) => Promise<Dida365LocalPeer>;
}

function loopback(value: string): URL {
  const url = new URL(value);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port ||
      url.username || url.password || url.search || url.hash) throw new Error('not loopback');
  return url;
}

function exactAudience(value: unknown, resource: string): boolean {
  return value === resource || (Array.isArray(value) && value.length === 1 && value[0] === resource);
}

function bearer(value: unknown): boolean {
  return typeof value === 'string' && /^bearer$/i.test(value);
}

function positiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function uniqueTopLevelMembers(json: string): boolean {
  // JSON has already been parsed. Walk only structural tokens and complete strings.
  const members = new Set<string>();
  let previous = '', depth = 0;
  for (const [token] of json.matchAll(/"(?:\\.|[^"\\])*"|[{}\[\]:]/gs)) {
    if (token === '{' || token === '[') depth++;
    if (token === '}' || token === ']') depth--;
    if (token === ':' && depth === 1) {
      const key = JSON.parse(previous) as string;
      if (members.has(key)) return false;
      members.add(key);
    }
    previous = token;
  }
  return true;
}

async function postJson(url: URL, fields: URLSearchParams, signal: AbortSignal): Promise<Record<string, unknown>> {
  try {
    const response = await fetch(url, { method: 'POST', body: fields, signal, redirect: 'error',
      headers: { Accept: 'application/json' } });
    if (response.status !== 200 || !/^application\/json(?:;|$)/i.test(response.headers.get('content-type') ?? '') || !response.body) {
      await response.body?.cancel();
      throw new Error();
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let bytes = 0, json = '';
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        bytes += chunk.value.byteLength;
        if (bytes > MAX_JSON_BYTES) throw new Error();
        json += decoder.decode(chunk.value, { stream: true });
      }
      json += decoder.decode();
    } finally {
      await reader.cancel();
    }
    const value: unknown = JSON.parse(json);
    if (value === null || typeof value !== 'object' || Array.isArray(value) ||
        Object.hasOwn(value, 'error') || !uniqueTopLevelMembers(json)) throw new Error();
    return value as Record<string, unknown>;
  } catch {
    throw new AppError('connector_dida_oauth_token_response');
  }
}

function reply(response: ServerResponse, status: number, code: string): void {
  response.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff', Connection: 'close' });
  response.end(code);
}

/** Explicit, single-run loopback acceptance entry. It has no production call site. */
export async function startDida365OAuthTrial(config: TrialConfig) {
  const selected = { ...config };
  const { issuer, resource, clientId, subject, accountId, revision, connect, verifyAccessToken,
    callbackPort = 0, timeoutMs = MAX_MS } = selected;
  let authorize: URL, token: URL;
  try {
    if (loopback(issuer).origin !== issuer || loopback(resource).href !== resource ||
        !/^[A-Za-z0-9._-]{1,128}$/.test(clientId) || !/^[A-Za-z0-9._-]{1,80}$/.test(accountId) ||
        !/^[!-~]{1,160}$/.test(subject) || !positiveInteger(revision) ||
        typeof verifyAccessToken !== 'function' || typeof connect !== 'function' ||
        !positiveInteger(timeoutMs) || timeoutMs > MAX_MS ||
        !Number.isSafeInteger(callbackPort) || callbackPort < 0 || callbackPort > 65535) throw new Error();
    authorize = loopback(selected.authorizationEndpoint);
    token = loopback(selected.tokenEndpoint);
  } catch {
    throw new AppError('connector_dida_oauth_trial_config');
  }

  const state = randomBytes(32).toString('base64url');
  let verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const control = new AbortController();
  const result = Promise.withResolvers<ReturnType<typeof openDida365LocalPilot>>();
  void result.promise.catch(() => { /* The operator may attach after a callback. */ });
  const deadline = performance.now() + timeoutMs;
  let redirect: URL | undefined, consumed = false, credential: CredentialRecord | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined, slotExpiry: ReturnType<typeof setTimeout> | undefined;
  let closing: Promise<void> | undefined;
  const clear = () => { credential = null; clearTimeout(slotExpiry); };
  const current = () => credential !== null && credential.accessExpiresAt !== null && Date.now() < credential.accessExpiresAt;
  const slot: CredentialStore & { current(): boolean } = {
    current,
    async read(ref, signal) { return ref === DIDA365_LOCAL_SECRET_REF && !signal?.aborted && current() ? credential : null; },
    async replace() { return false; },
    async revoke(ref) { if (ref === DIDA365_LOCAL_SECRET_REF) clear(); },
  };

  function stopCallback(): Promise<void> {
    clearTimeout(timer);
    return closing ??= new Promise(resolve => {
      server.close(() => resolve());
      server.closeIdleConnections();
    });
  }

  const expired = () => control.signal.aborted || performance.now() >= deadline;

  async function exchange(code: string, codeVerifier: string, redirectUri: string): Promise<void> {
    const exchangedAt = Date.now();
    const body = await postJson(token, new URLSearchParams({ grant_type: 'authorization_code', code,
      client_id: clientId, redirect_uri: redirectUri, code_verifier: codeVerifier, resource }), control.signal);
    const access = body.access_token, seconds = body.expires_in;
    if (typeof access !== 'string' || access.length > 8192 || !/^[A-Za-z0-9._~+/-]+=*$/.test(access) ||
        !bearer(body.token_type) || body.scope !== SCOPE || !positiveInteger(seconds) ||
        seconds > Math.floor((Number.MAX_SAFE_INTEGER - exchangedAt) / 1000) || Object.hasOwn(body, 'refresh_token')) {
      throw new AppError('connector_dida_oauth_token_invalid');
    }
    const exchangeExpiry = exchangedAt + seconds * 1000;
    if (expired() || exchangeExpiry <= Date.now()) throw new AppError('connector_dida_oauth_expired');

    let claims: unknown;
    try { claims = await verifyAccessToken(access, control.signal); }
    catch { throw new AppError('connector_dida_oauth_binding_unverified'); }
    if (claims === null || typeof claims !== 'object' || Array.isArray(claims)) {
      throw new AppError('connector_dida_oauth_binding_unverified');
    }
    const verified = claims as Record<string, unknown>;
    const now = Date.now(), exp = verified.exp, nbf = verified.nbf;
    if (verified.active !== true || verified.iss !== issuer || verified.client_id !== clientId || verified.sub !== subject ||
        !bearer(verified.token_type) || verified.scope !== SCOPE || !exactAudience(verified.aud, resource) ||
        !positiveInteger(exp) || exp > Math.floor(Number.MAX_SAFE_INTEGER / 1000) || exp * 1000 <= now ||
        (nbf !== undefined && (!positiveInteger(nbf) || nbf > Math.floor(now / 1000)))) {
      throw new AppError('connector_dida_oauth_binding_unverified');
    }
    const expiresAt = Math.min(exchangeExpiry, exp * 1000, now + MAX_MS);
    if (expired() || expiresAt <= now) throw new AppError('connector_dida_oauth_expired');
    const pilot = openDida365LocalPilot({ accountId, revision, expiresAt, slot,
      connect: (secret, signal) => connect(resource, secret, signal) });
    credential = { accountId, revision, kind: 'oauth', secret: access, accessExpiresAt: expiresAt, refreshToken: null };
    slotExpiry = setTimeout(clear, expiresAt - now).unref();
    result.resolve({ ...pilot, provider: { ...pilot.provider, revoke() {
      pilot.provider.revoke?.();
      clear();
    } } });
  }

  const server = createServer({ maxHeaderSize: 16_384, requestTimeout: 5000 }, (request, response) => {
    const raw = request.url;
    if (!redirect || request.method !== 'GET' || request.headers.host !== redirect.host ||
        !raw || raw.length > 8192 || !(raw === CALLBACK || raw.startsWith(CALLBACK + '?')) || raw.includes('#')) {
      return reply(response, 404, 'oauth_callback_unavailable');
    }
    const params = new URL(raw, redirect).searchParams;
    const states = params.getAll('state'), supplied = Buffer.from(states[0] ?? ''), expected = Buffer.from(state);
    if (states.length !== 1 || supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      return reply(response, 400, 'oauth_state_invalid');
    }
    if (consumed) return reply(response, 409, 'oauth_state_consumed');

    consumed = true;
    const codeVerifier = verifier;
    verifier = '';
    const reject = (status: number, errorCode: string) => {
      reply(response, status, errorCode);
      result.reject(new AppError(errorCode));
      void stopCallback();
    };
    const codes = params.getAll('code'), issuers = params.getAll('iss');
    const code = codes[0];
    if (expired()) return reject(410, 'connector_dida_oauth_expired');
    if (params.has('error') || issuers.length !== 1 || issuers[0] !== issuer ||
        codes.length !== 1 || code === undefined || !/^[!-~]{1,2048}$/.test(code)) {
      return reject(400, 'connector_dida_oauth_callback_invalid');
    }
    reply(response, 202, 'oauth_callback_received');
    void exchange(code, codeVerifier, redirect.href).catch(error => {
      clear();
      result.reject(expired() ? new AppError('connector_dida_oauth_expired') : error);
    }).finally(stopCallback);
  });

  const listening = once(server, 'listening');
  server.listen(callbackPort, '127.0.0.1');
  await listening;
  const address = server.address();
  if (!address || typeof address === 'string') {
    await stopCallback();
    throw new AppError('connector_dida_oauth_trial_config');
  }
  redirect = new URL('http://127.0.0.1:' + address.port + CALLBACK);
  authorize.search = new URLSearchParams({ response_type: 'code', client_id: clientId,
    redirect_uri: redirect.href, state, code_challenge: challenge, code_challenge_method: 'S256', scope: SCOPE, resource }).toString();
  timer = setTimeout(() => {
    verifier = '';
    control.abort();
    result.reject(new AppError('connector_dida_oauth_expired'));
    void stopCallback();
  }, Math.max(0, deadline - performance.now())).unref();

  return { authorizationUrl: authorize.href, result: result.promise,
    async close() {
      verifier = '';
      control.abort();
      clear();
      result.reject(new AppError('connector_dida_oauth_closed'));
      await stopCallback();
    },
  };
}
