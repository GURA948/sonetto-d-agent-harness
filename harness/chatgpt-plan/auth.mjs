import { createHash, createPublicKey, randomBytes, randomUUID, timingSafeEqual, verify } from 'node:crypto';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';

export const AUTH = 'https://auth.openai.com';
export const RESOURCE = 'https://api.openai.com/v1';
export const USAGE = 'https://chatgpt.com/settings/usage';
export const SCOPES = 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct';
export const planGranted = scopes => ['resource.invoke', 'chatgpt.tokens.use.direct'].every(scope => scopes.includes(scope));
const TERMINAL = new Set(['invalid_grant', 'invalid_refresh_token', 'token_expired', 'refresh_token_expired',
  'refresh_token_invalidated', 'refresh_token_reused']);
const random = () => randomBytes(32).toString('base64url');

export class PlanError extends Error {
  constructor(kind, details = {}) {
    const messages = {
      quota: 'ChatGPT Plan usage is paused. See ' + USAGE + ' and retry explicitly when ready.',
      unavailable: 'ChatGPT Plan usage is temporarily unavailable. Retry later.',
      permission: 'This ChatGPT account has not granted Plan usage.',
      reauthorize: 'The ChatGPT session is no longer usable. Sign in again.',
      not_signed_in: 'Sign in with ChatGPT first.',
      forbidden: 'OpenAI rejected this account, workspace, or serving region.',
      token_expired: 'The access token expired. Retry after the renewal window or sign in again.',
    };
    super(messages[kind] ?? 'ChatGPT Plan: ' + kind);
    this.name = 'PlanError';
    this.kind = kind;
    Object.assign(this, details);
  }
}

const safe = value => typeof value === 'string' && /^[\w./\-[\]]{1,160}$/.test(value) ? value : undefined;
export function apiError(status, body, requestId, fallback = 'http_error') {
  const code = safe(body?.error?.code ?? body?.error);
  const kind = code === 'subscription_sharing_usage_limit_exceeded' ? 'quota'
    : code === 'subscription_sharing_usage_unavailable' || status === 503 ? 'unavailable'
    : status === 401 ? 'authorization' : status === 403 ? 'forbidden' : fallback;
  return new PlanError(kind, { status, code, requestId: safe(requestId), param: safe(body?.error?.param),
    shape: typeof body?.detail === 'string' ? 'detail' : body?.error ? 'error' : 'unknown' });
}

export async function http(fetcher, url, options, timeout = 20_000) {
  const deadline = AbortSignal.timeout(timeout);
  const signal = options?.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  try { return await fetcher(url, { ...options, signal, redirect: 'error' }); }
  catch {
    throw new PlanError(options?.signal?.aborted ? 'cancelled' : deadline.aborted ? 'timeout' : 'network');
  }
}

async function json(response) {
  try { return await response.json(); } catch { return null; }
}

export function listenForCode(state, signal = AbortSignal.timeout(300_000)) {
  return new Promise((ready, fail) => {
    let resolve, reject;
    const callback = new Promise((ok, bad) => { resolve = ok; reject = bad; });
    callback.catch(() => {});
    const server = createServer((req, res) => {
      let url;
      try { url = new URL(req.url ?? '/', 'http://127.0.0.1'); }
      catch { res.writeHead(400).end(); return; }
      const received = Buffer.from(url.searchParams.get('state') ?? '');
      const expected = Buffer.from(state);
      const route = req.method === 'GET' && req.headers.host === '127.0.0.1:' + server.address()?.port
        && url.pathname === '/auth/callback';
      const matched = received.length === expected.length && timingSafeEqual(received, expected);
      if (!route || !matched || url.searchParams.getAll('state').length !== 1) {
        res.writeHead(400, { 'Cache-Control': 'no-store' }).end('Invalid authorization callback.');
        return;
      }
      res.writeHead(200, { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', Connection: 'close' })
        .end('Return to Sonetto to see the sign-in result.');
      close();
      resolve(url.searchParams);
    });
    function abort() { reject(new PlanError('sign_in_expired')); close(); }
    function close() { signal.removeEventListener('abort', abort); server.close(); server.closeIdleConnections(); }
    server.once('error', error => { fail(error); reject(error); close(); });
    server.listen(0, '127.0.0.1', () => {
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
      ready({ redirect: 'http://127.0.0.1:' + server.address()?.port + '/auth/callback', callback, close });
    });
  });
}

function validateId(token, keys, client, nonce) {
  try {
    const parts = token.split('.');
    if (parts.length !== 3 || parts.some(part => !/^[\w-]+$/.test(part))) throw Error();
    const [header, claims] = parts.slice(0, 2).map(part => JSON.parse(Buffer.from(part, 'base64url')));
    const key = keys.find(key => key.kid === header.kid && key.kty === 'RSA' && (!key.alg || key.alg === 'RS256'));
    const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (header.alg !== 'RS256' || typeof header.kid !== 'string' || !key
      || !verify('RSA-SHA256', Buffer.from(parts.slice(0, 2).join('.')),
        createPublicKey({ format: 'jwk', key }), Buffer.from(parts[2], 'base64url'))
      || claims.iss !== AUTH || !audience.includes(client)
      || ((audience.length > 1 || claims.azp !== undefined) && claims.azp !== client)
      || !Number.isFinite(claims.exp) || claims.exp * 1000 <= Date.now()
      || claims.nonce !== nonce || typeof claims.sub !== 'string' || !claims.sub) throw Error();
    return { subject: claims.sub, email: typeof claims.email === 'string' ? claims.email : null };
  } catch { throw new PlanError('invalid_id_token'); }
}

function tokenSet(body, prior, now = Date.now()) {
  if (!body || typeof body.access_token !== 'string' || !body.access_token || !/^bearer$/i.test(body.token_type)
    || !Number.isFinite(body.expires_in) || body.expires_in <= 0
    || (body.refresh_token !== undefined && (typeof body.refresh_token !== 'string' || !body.refresh_token))
    || (prior && !body.refresh_token)) throw new PlanError('invalid_token_response');
  const scopes = typeof body.scope === 'string' ? body.scope.trim().split(/\s+/).filter(Boolean) : prior?.scopes ?? [];
  const earliest = body.earliest_refresh_at;
  const renewAfter = typeof earliest === 'number' ? earliest * 1000 : Date.parse(earliest);
  return { access: body.access_token, refresh: body.refresh_token ?? null, idToken: prior?.idToken ?? body.id_token,
    expires: now + body.expires_in * 1000, renewAfter: Number.isFinite(renewAfter) ? renewAfter : 0, scopes };
}

export class Accounts {
  constructor(vault, fetcher = fetch) { this.vault = vault; this.fetch = fetcher; this.controllers = new Map(); }
  async discovery(key) {
    const response = await http(this.fetch, AUTH + '/.well-known/openid-configuration');
    const body = await json(response);
    if (!response.ok || body?.issuer !== AUTH || typeof body[key] !== 'string'
      || new URL(body[key]).origin !== AUTH) throw new PlanError('invalid_discovery');
    return body[key];
  }
  async token(fields) {
    const response = await http(this.fetch, AUTH + '/api/accounts/oauth/token', {
      method: 'POST', body: new URLSearchParams({ ...fields, resource: RESOURCE }),
    });
    const body = await json(response);
    if (!response.ok) throw apiError(response.status, body, response.headers.get('x-request-id'), 'oauth_error');
    return body;
  }
  async signIn({ id, consent = false, openBrowser, signal }, issued = null) {
    const { host, previous } = await this.vault.transaction(state => ({ host: state.host, previous: id ? selected(state, id) : null }));
    const state = random(), nonce = random(), verifier = random();
    const flow = await listenForCode(state, signal);
    try {
      const authorize = new URL(AUTH + '/api/accounts/authorize');
      const knownClient = previous?.client ?? issued;
      authorize.search = new URLSearchParams({ client_id: knownClient ?? 'dynamic_agent_client',
        ...(knownClient ? {} : { agent_name_hint: 'Sonetto' }), ext_agent_host_id: host, state, nonce,
        response_type: 'code', redirect_uri: flow.redirect, resource: RESOURCE, scope: SCOPES,
        code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url'),
        ...(consent ? { prompt: 'consent' } : {}),
        ...(previous?.tokens?.idToken ? { id_token_hint: previous.tokens.idToken } : {}),
        ...(previous?.email ? { login_hint: previous.email } : {}),
      });
      await openBrowser(authorize.href);
      const params = await flow.callback;
      if (params.has('error')) throw new PlanError('access_denied');
      const client = params.get('client_id') ?? knownClient;
      const code = params.get('code');
      if (!code || !/^[\w.-]{1,160}$/.test(client ?? '') || client === 'dynamic_agent_client' || (knownClient && knownClient !== client)
        || params.getAll('client_id').length > 1 || params.getAll('code').length !== 1) throw new PlanError('invalid_registration');
      let raw;
      try {
        raw = await this.token({ grant_type: 'authorization_code', code, client_id: client,
          code_verifier: verifier, redirect_uri: flow.redirect });
      } catch (error) {
        if (error.code !== 'invalid_grant' || issued) throw error;
        return await this.signIn({ id, consent, openBrowser, signal }, client);
      }
      const tokens = tokenSet(raw);
      const jwks = await http(this.fetch, await this.discovery('jwks_uri'));
      const keys = await json(jwks);
      if (!jwks.ok || !Array.isArray(keys?.keys)) throw new PlanError('invalid_jwks');
      const identity = validateId(tokens.idToken, keys.keys, client, nonce);
      if (previous && previous.subject !== identity.subject) throw new PlanError('account_mismatch');
      return await this.vault.transaction(db => {
        const existing = Object.values(db.accounts).find(record => record.client === client);
        if (existing && (existing.subject !== identity.subject || existing.revision !== previous?.revision)) {
          throw new PlanError('account_changed');
        }
        const record = { ...identity, id: previous?.id ?? randomUUID(), client, tokens, revision: randomUUID(), status: null };
        db.accounts[record.id] = record;
        db.active = record.id;
        return profile(record);
      });
    } finally { flow.close(); }
  }
  async list() {
    return this.vault.transaction(db => ({ active: db.active, accounts: Object.values(db.accounts).map(profile) }));
  }
  async activate(id) {
    return this.vault.transaction(db => { const record = selected(db, id); db.active = id; return profile(record); });
  }
  async current(id, recovery = null) {
    const result = await this.vault.transaction(async db => {
      const record = selected(db, id);
      const old = record.tokens;
      if (!old) return { error: new PlanError(record.status === 'revoked' ? 'reauthorize' : 'not_signed_in') };
      if (!planGranted(old.scopes)) return { error: new PlanError('permission') };
      if (recovery && recovery.revision !== record.revision) return { error: new PlanError('account_changed') };
      const now = Date.now();
      const force = recovery?.access === old.access;
      if (!force && (old.expires > now + 60_000 || (old.expires > now && old.renewAfter > now))) return { record };
      if (!old.refresh) return { error: new PlanError('reauthorize') };
      if (old.renewAfter > now) return { error: new PlanError(force ? 'authorization' : 'token_expired') };
      try {
        record.tokens = tokenSet(await this.token({ grant_type: 'refresh_token', client_id: record.client,
          refresh_token: old.refresh }), old);
        return planGranted(record.tokens.scopes) ? { record } : { error: new PlanError('permission') };
      } catch (error) {
        if (TERMINAL.has(error.code)) {
          record.tokens = null;
          record.status = 'revoked';
          return { error: new PlanError('reauthorize', { code: error.code }) };
        }
        return { error };
      }
    });
    if (result.error) throw result.error;
    return result.record;
  }
  async status(id, revision, status, retry) {
    await this.vault.transaction(db => {
      const record = db.accounts[id];
      if (record?.revision === revision && record.tokens && (record.status !== 'quota' || retry)) record.status = status;
    });
  }
  async signOut(id) {
    return this.vault.transaction(async db => {
      const record = selected(db, id);
      this.controllers.get(record.id)?.abort();
      this.controllers.delete(record.id);
      const refresh = record.tokens?.refresh;
      let revoked = null;
      if (refresh) {
        revoked = false;
        try {
          const endpoint = await this.discovery('revocation_endpoint');
          for (let attempt = 0; attempt < 2; attempt++) {
            try {
              const res = await http(this.fetch, endpoint, { method: 'POST', body: new URLSearchParams({
                token: refresh, token_type_hint: 'refresh_token', client_id: record.client,
              }) }, 8_000);
              revoked = res.status === 200;
              if (res.status < 500) break;
            } catch (error) { if (!['network','timeout'].includes(error.kind)) break; }
            if (!attempt) await delay(250);
          }
        } catch { /* Always sign out locally. */ }
      }
      record.tokens = null;
      record.status = revoked ? 'revoked' : 'signed_out';
      record.revision = randomUUID();
      if (db.active === record.id) db.active = null;
      return { revoked, settings: 'https://chatgpt.com/settings' };
    });
  }
  abortSignal(id) {
    if (!this.controllers.has(id)) this.controllers.set(id, new AbortController());
    return this.controllers.get(id).signal;
  }
}

export function selected(db, id) {
  const key = id ?? db.active;
  if (typeof key !== 'string' || !Object.hasOwn(db.accounts, key)) throw new PlanError('not_signed_in');
  return db.accounts[key];
}

function profile(record) {
  const { id, email, tokens } = record;
  return { id, email, signedIn: Boolean(tokens), plan: Boolean(tokens && planGranted(tokens.scopes)),
    expired: Boolean(tokens && tokens.expires <= Date.now()), status: record.status ?? 'unverified', usage: USAGE };
}
