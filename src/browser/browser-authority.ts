import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { CdpError, isAllowedNavigation, type CdpPage, type NavigationPolicy } from './cdp-chromium.js';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });

/** Mirrors H's control states (agent <- running); waiting_user stays in H's approval layer and never reaches this authority. */
export type AuthorityState = 'agent' | 'pausing' | 'user_control' | 'rechecking' | 'session_lost' | 'closed';

export class AuthorityError extends Error {
  constructor(readonly code: string, message: string, readonly detail: Record<string, unknown> = {}) {
    super(message);
    this.name = 'AuthorityError';
  }
}

export interface AgentOperationRequest { taskId: string; tool: string; epoch: string; controlEpoch: number; tabId?: string; }
export interface TakeoverRequest { taskId: string; requesterId: string; tabId?: string; ttlMs?: number; }
export interface OwnerGrant { token: string; taskId: string; tabId: string; runtimeEpoch: string; controlEpoch: number; expiresAt: number; observedAt: number; }
export interface HandBackRequest { token: string; taskId: string; }
export interface BrowserMarker { marker: string; href: string; observedAt: number }

export interface AuthorityOptions {
  page: CdpPage;
  ownerTaskId: string;
  navigation: NavigationPolicy;
  now?: () => number;
  drainTimeoutMs?: number;
  ownerTtlMs?: number;
  observationFreshMs?: number;
  observationTimeoutMs?: number;
}

interface Lease { digest: string; taskId: string; requesterId: string; tabId: string; runtimeEpoch: string; controlEpoch: number; expiresAt: number; }

export interface AuthoritySnapshot {
  browserSessionId: string;
  tabId: string;
  runtimeEpoch: string;
  controlEpoch: number;
  state: AuthorityState;
  active: number;
  queued: number;
  lease: { taskId: string; requesterId: string; tabId: string; controlEpoch: number; expiresAt: number } | null;
  lostReason: string | null;
}

function digestToken(token: string): string { return createHash('sha256').update(token, 'utf8').digest('hex'); }

function safeEqualToken(token: string, digestHex: string): boolean {
  const expected = Buffer.from(digestHex, 'hex');
  const candidate = createHash('sha256').update(token, 'utf8').digest();
  return expected.length === candidate.length && timingSafeEqual(expected, candidate);
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 300) throw new AuthorityError('invalid_request', `${field} must be a bounded non-empty string`);
  return value;
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => { reject(new AuthorityError('observation_timeout', `observation exceeded ${timeoutMs}ms`, { timeoutMs })); }, timeoutMs);
    promise.then((value) => { clearTimeout(timer); resolve(value); }, (error) => { clearTimeout(timer); reject(error); });
  });
}

/**
 * Process-level single command authority for one tab. Agents reach the page only through runAgentOp()
 * after task/epoch/controlEpoch are rechecked inside the serial queue; the owner's short-TTL token is
 * the only route to user control.
 */
export class BrowserAuthority {
  readonly browserSessionId = randomUUID();
  readonly runtimeEpoch = randomBytes(16).toString('hex');
  readonly tabId: string;
  readonly #page: CdpPage;
  readonly #ownerTaskId: string;
  readonly #navigation: NavigationPolicy;
  readonly #now: () => number;
  readonly #drainTimeoutMs: number;
  readonly #ownerTtlMs: number;
  readonly #observationFreshMs: number;
  readonly #observationTimeoutMs: number;
  #state: AuthorityState = 'agent';
  #controlEpoch = 0;
  #lease: Lease | null = null;
  #queueTail: Promise<void> = Promise.resolve();
  #active = 0;
  #queued = 0;
  #takeoverPending = false;
  #lostReason: string | null = null;

  constructor(options: AuthorityOptions) {
    this.#page = options.page;
    this.#ownerTaskId = requireString(options.ownerTaskId, 'ownerTaskId');
    this.#navigation = options.navigation;
    this.#now = options.now ?? Date.now;
    this.#drainTimeoutMs = options.drainTimeoutMs ?? 5_000;
    this.#ownerTtlMs = options.ownerTtlMs ?? 30_000;
    this.#observationFreshMs = options.observationFreshMs ?? 2_000;
    this.#observationTimeoutMs = options.observationTimeoutMs ?? 2_500;
    this.tabId = options.page.targetId;
    this.#page.onSessionLost = (reason) => { this.#sessionLost(reason); };
  }

  snapshot(): AuthoritySnapshot {
    this.#expireLease();
    const lease = this.#lease;
    return {
      browserSessionId: this.browserSessionId, tabId: this.tabId, runtimeEpoch: this.runtimeEpoch, controlEpoch: this.#controlEpoch,
      state: this.#state, active: this.#active, queued: this.#queued, lostReason: this.#lostReason,
      lease: lease === null ? null : { taskId: lease.taskId, requesterId: lease.requesterId, tabId: lease.tabId, controlEpoch: lease.controlEpoch, expiresAt: lease.expiresAt },
    };
  }

  async runAgentOp<T>(request: AgentOperationRequest, run: (page: CdpPage) => Promise<T>): Promise<T> {
    this.#validateAgentRequest(request);
    if (typeof run !== 'function') throw new AuthorityError('invalid_request', 'run must be a function');
    this.#authorize(request);
    this.#queued += 1;
    let release!: () => void;
    const previous = this.#queueTail;
    this.#queueTail = new Promise<void>((resolve) => { release = resolve; });
    try {
      await previous;
      this.#queued -= 1;
      this.#authorize(request);
      this.#active += 1;
      try { return await run(this.#page); } finally { this.#active -= 1; }
    } finally {
      release();
    }
  }

  async requestTakeover(request: TakeoverRequest, authorize?: () => void): Promise<OwnerGrant> {
    const taskId = requireString(request?.taskId, 'taskId');
    const requesterId = requireString(request?.requesterId, 'requesterId');
    if (request.tabId !== undefined && request.tabId !== this.tabId) throw new AuthorityError('tab_mismatch', 'takeover targets a different tab', { tabId: request.tabId });
    if (taskId !== this.#ownerTaskId) throw new AuthorityError('task_mismatch', 'takeover belongs to a different task', {});
    const ttlMs = this.#normalizeTtl(request.ttlMs);
    this.#assertNotLost();
    this.#expireLease();
    if (this.#takeoverPending || this.#state === 'pausing') throw new AuthorityError('takeover_in_progress', 'another takeover is already draining this tab', { state: this.#state });
    if (this.#state === 'user_control') throw new AuthorityError('user_in_control', 'the owner already holds this tab', {});
    const restoreState: 'agent' | 'rechecking' = this.#state === 'rechecking' ? 'rechecking' : 'agent';
    this.#takeoverPending = true;
    this.#state = 'pausing';
    try {
      authorize?.();
      const drained = await this.#drain();
      if (!drained.ok) {
        this.#assertNotLost();
        this.#state = restoreState;
        throw new AuthorityError('drain_timeout', `in-flight agent operations did not drain within ${this.#drainTimeoutMs}ms`, { inflight: drained.inflight, timeoutMs: this.#drainTimeoutMs });
      }
      authorize?.();
      const observation = await this.#observe('takeover');
      this.#assertNotLost();
      authorize?.();
      this.#controlEpoch += 1;
      const token = randomBytes(32).toString('base64url');
      this.#lease = {
        digest: digestToken(token), taskId, requesterId, tabId: this.tabId,
        runtimeEpoch: this.runtimeEpoch, controlEpoch: this.#controlEpoch, expiresAt: this.#now() + ttlMs,
      };
      this.#state = 'user_control';
      return {
        token, taskId, tabId: this.tabId, runtimeEpoch: this.runtimeEpoch, controlEpoch: this.#controlEpoch,
        expiresAt: this.#lease.expiresAt, observedAt: observation.observedAt,
      };
    } catch (error) {
      if (this.#state === 'pausing') this.#state = restoreState;
      throw error;
    } finally {
      this.#takeoverPending = false;
    }
  }

  #ownerLease(request: HandBackRequest): Lease {
    const token = requireString(request?.token, 'token');
    const taskId = requireString(request?.taskId, 'taskId');
    this.#assertNotLost();
    const lease = this.#lease;
    if (lease === null || this.#state !== 'user_control') throw new AuthorityError('browser_control_invalid', 'no active owner lease to hand back', { state: this.#state });
    if (taskId !== lease.taskId) throw new AuthorityError('task_mismatch', 'hand-back belongs to a different task', {});
    if (lease.runtimeEpoch !== this.runtimeEpoch) throw new AuthorityError('stale_epoch', 'lease predates the current browser session', {});
    if (lease.tabId !== this.tabId) throw new AuthorityError('tab_mismatch', 'lease is bound to another tab', { tabId: lease.tabId });
    if (lease.controlEpoch !== this.#controlEpoch) throw new AuthorityError('browser_control_invalid', 'lease was superseded by a newer control epoch', { reason: 'superseded' });
    if (!safeEqualToken(token, lease.digest)) throw new AuthorityError('browser_control_invalid', 'owner token does not match the active lease', { reason: 'token_mismatch' });
    if (this.#expireLease()) {
      throw new AuthorityError('browser_control_invalid', 'owner token expired; control is not handed back silently', { reason: 'token_expired' });
    }
    return lease;
  }

  async runOwnerOp<T>(request: HandBackRequest, authorize: () => void, run: (page: CdpPage, check: () => void) => Promise<T>): Promise<T> {
    const check = () => { this.#ownerLease(request); authorize(); };
    check();
    const result = await run(this.#page, check);
    check();
    return result;
  }

  revokeOwner(request: HandBackRequest): void {
    this.#ownerLease(request);
    this.#lease = null;
    this.#state = 'rechecking';
    this.#controlEpoch += 1;
  }

  async handBack(request: HandBackRequest, authorize?: () => void, verify?: (marker: BrowserMarker) => void): Promise<{ ok: true; controlEpoch: number; observedAt: number }> {
    this.#ownerLease(request);
    authorize?.();
    this.#lease = null;
    this.#state = 'rechecking';
    this.#takeoverPending = true;
    try {
      const observation = await this.#observe('handback');
      this.#assertNotLost();
      authorize?.();
      verify?.(observation);
      this.#controlEpoch += 1;
      this.#state = 'agent';
      return { ok: true, controlEpoch: this.#controlEpoch, observedAt: observation.observedAt };
    } finally {
      this.#takeoverPending = false;
    }
  }

  close(): void {
    this.#state = 'closed';
    this.#lease = null;
  }

  #validateAgentRequest(request: AgentOperationRequest): void {
    if (request === null || typeof request !== 'object') throw new AuthorityError('invalid_request', 'agent operation request is required');
    requireString(request.taskId, 'taskId');
    requireString(request.tool, 'tool');
    requireString(request.epoch, 'epoch');
    if (!Number.isSafeInteger(request.controlEpoch) || request.controlEpoch < 0) throw new AuthorityError('invalid_request', 'controlEpoch must be a non-negative integer');
    if (request.tabId !== undefined) requireString(request.tabId, 'tabId');
  }

  #expireLease(): boolean {
    if (!this.#lease || this.#now() < this.#lease.expiresAt) return false;
    this.#lease = null;
    this.#state = 'rechecking';
    return true;
  }

  #authorize(request: AgentOperationRequest): void {
    this.#expireLease();
    switch (this.#state) {
      case 'agent': break;
      case 'pausing':
      case 'rechecking': throw new AuthorityError('browser_automation_paused', `agent operations are paused (${this.#state})`, { state: this.#state });
      case 'user_control': throw new AuthorityError('user_in_control', 'the owner controls this tab; agent input and observation are blocked', {});
      case 'session_lost': throw new AuthorityError('session_lost', 'the browser session is gone; no operation is replayed', { reason: this.#lostReason });
      case 'closed': throw new AuthorityError('authority_closed', 'authority is closed', {});
    }
    if (!this.#page.alive) {
      this.#sessionLost('page_not_alive');
      throw new AuthorityError('session_lost', 'the browser session is gone; no operation is replayed', { reason: this.#lostReason });
    }
    if (request.epoch !== this.runtimeEpoch) throw new AuthorityError('stale_epoch', 'runtime epoch does not match the live browser session', {});
    if (request.controlEpoch !== this.#controlEpoch) throw new AuthorityError('stale_control_epoch', 'control epoch is not current', { expected: this.#controlEpoch });
    if (request.taskId !== this.#ownerTaskId) throw new AuthorityError('task_mismatch', 'operation belongs to a different task', {});
    if (request.tabId !== undefined && request.tabId !== this.tabId) throw new AuthorityError('tab_mismatch', 'operation targets another tab', { tabId: request.tabId });
  }

  async #drain(): Promise<{ ok: boolean; inflight: number }> {
    const stop = this.#now() + this.#drainTimeoutMs;
    for (;;) {
      const inflight = this.#active + this.#queued;
      if (inflight === 0) return { ok: true, inflight: 0 };
      if (this.#now() > stop) return { ok: false, inflight };
      await sleep(10);
    }
  }

  async #observe(phase: 'takeover' | 'handback'): Promise<BrowserMarker> {
    let raw: { marker: string | null; href: string; pageTime: number };
    try {
      raw = await withTimeout(this.#page.readMarker(), this.#observationTimeoutMs);
    } catch (error) {
      if (!this.#page.alive || (error instanceof CdpError && error.code === 'session_lost')) {
        this.#sessionLost('observation_session_lost');
        throw new AuthorityError('session_lost', 'browser session was lost during fresh observation', { phase });
      }
      const timeout = (error instanceof CdpError && error.code === 'cdp_timeout') || (error instanceof AuthorityError && error.code === 'observation_timeout');
      throw new AuthorityError('reconfirm_failed', 'no fresh observation was available', {
        phase, reason: timeout ? 'observation_timeout' : 'observation_failed',
        cause: error instanceof CdpError || error instanceof AuthorityError ? error.code : String(error),
      });
    }
    const observedAt = this.#now();
    if (typeof raw.marker !== 'string' || raw.marker.length === 0) throw new AuthorityError('reconfirm_failed', 'the target tab did not expose the synthetic marker', { phase, reason: 'marker_missing' });
    if (!Number.isFinite(raw.pageTime) || Math.abs(observedAt - raw.pageTime) > this.#observationFreshMs) {
      throw new AuthorityError('reconfirm_failed', 'marker timestamp is outside the freshness window', { phase, reason: 'stale_observation' });
    }
    if (!isAllowedNavigation(raw.href, this.#navigation)) throw new AuthorityError('reconfirm_failed', 'current page is outside the controlled navigation set', { phase, reason: 'navigation_outside_control_set' });
    return { observedAt, href: raw.href, marker: raw.marker };
  }

  #normalizeTtl(value: number | undefined): number {
    const ttl = value ?? this.#ownerTtlMs;
    if (!Number.isSafeInteger(ttl) || ttl < 100 || ttl > 120_000) throw new AuthorityError('invalid_ttl', 'ttlMs must be an integer between 100 and 120000');
    return ttl;
  }

  #assertNotLost(): void {
    if (this.#state === 'session_lost') throw new AuthorityError('session_lost', 'the browser session is gone; all leases are void', { reason: this.#lostReason });
    if (this.#state === 'closed') throw new AuthorityError('authority_closed', 'authority is closed', {});
  }

  #sessionLost(reason: string): void {
    if (this.#state === 'closed') return;
    this.#lostReason = reason;
    this.#lease = null;
    this.#state = 'session_lost';
  }
}
