/**
 * P0 credential broker core (P0-02a). In-memory only: no OpenBao, HTTP, persistence,
 * real OAuth or production encryption. Trusted host registers grants; model-facing
 * tools pass the frozen call context only, never a secretRef or account id. Secret
 * material is injected only into the trusted adapter callback.
 * Wiring later: CredentialStore -> OpenBao KV v2; CredentialRefresher -> OAuth flow;
 * grants -> authorization request stream/connection lifecycle.
 * Lifecycle dimensions stay separate: connection generation, per-binding lease expiry
 * and credential-record CAS revision. In-process unknown-refresh markers and pending
 * cleanup marks are reconciliation hints only; a real Store/authority must own their
 * durability. Restart loses them and no cross-process atomicity is claimed.
 */
const MAX_TEXT = 200, DEFAULT_SKEW_MS = 30_000, DEFAULT_TIMEOUT_MS = 10_000, SCAN_BUDGET = 512;

export interface CredentialClock { now(): number }
export type CredentialKind = 'api_key' | 'oauth';
/** One trusted binding inside a connection generation; host-created only. */
export interface CredentialGrant {
  principalId: string; taskId: string; connectionId: string; capabilityId: string;
  grantRevision: number; expiresAt: number; accountId: string; secretRef: string;
}
export interface CredentialContext {
  taskId: string; principalId: string; connectionId: string; capabilityId: string;
  requestId: string; grantRevision: number; deadline: number;
}
export interface CredentialRecord {
  accountId: string; revision: number; kind: CredentialKind; secret: string;
  accessExpiresAt: number | null; refreshToken: string | null;
}
export interface StoredCredential {
  accountId: string; kind: CredentialKind; secret: string;
  accessExpiresAt: number | null; refreshToken: string | null;
}
/** Narrow KV seam; `revoke` must authoritatively clear the ref and fence any replace dispatched for an older revision, so a completed cleanup makes that old revision unwritable. Unknown-outcome reconciliation belongs to the real Store, not this in-process broker. */
export interface CredentialStore {
  read(secretRef: string, signal?: AbortSignal): Promise<CredentialRecord | null>;
  replace(secretRef: string, expectedRevision: number, next: StoredCredential, signal?: AbortSignal): Promise<boolean>;
  revoke(secretRef: string, signal?: AbortSignal): Promise<void>;
}
export interface RefreshInput { accountId: string; secretRef: string; revision: number; refreshToken: string }
export interface RefreshResult { secret: string; refreshToken: string | null; accessExpiresAt: number }
export interface CredentialRefresher { refresh(input: RefreshInput, signal?: AbortSignal): Promise<RefreshResult> }
export interface CredentialMaterial { kind: CredentialKind; value: string }
export type CredentialUse<T> = (material: CredentialMaterial, signal: AbortSignal) => Promise<T>;
export interface CredentialBrokerOptions {
  store: CredentialStore; clock?: CredentialClock; refresher?: CredentialRefresher;
  refreshSkewMs?: number; timeoutMs?: number;
}
export interface CredentialStatus {
  connectionId: string; state: 'granted' | 'revoked'; generation: number;
  accountId: string; capabilities: readonly string[]; expiresAt: number;
}
export interface RevocationOutcome { connectionId: string; generation: number | null; cleanup: 'none' | 'complete' | 'pending' }

/** Content-free, fixed-code error. Never carries secret material or a cause. */
export class CredentialError extends Error {
  readonly code: string;
  constructor(code: string) { super(code); this.name = 'CredentialError'; this.code = code; }
}

interface Binding { readonly capabilityId: string; readonly expiresAt: number }
interface Authority {
  readonly connectionId: string; readonly generation: number; readonly accountId: string; readonly secretRef: string;
  readonly bindings: Map<string, Binding>;
}
interface Admission { readonly authority: Authority; readonly binding: Binding; readonly context: Readonly<CredentialContext> }
interface RefreshOutcome { readonly material: CredentialMaterial; readonly secrets: readonly string[] }

export class CredentialBroker {
  readonly #store: CredentialStore;
  readonly #clock: CredentialClock;
  readonly #refresher: CredentialRefresher | undefined;
  readonly #refreshSkewMs: number;
  readonly #timeoutMs: number;
  readonly #authorities = new Map<string, Authority>();
  readonly #revokedThrough = new Map<string, number>();
  readonly #revokedMarks = new Map<string, Omit<CredentialStatus, 'connectionId' | 'state'>>();
  readonly #refBarrier = new Set<string>();
  readonly #refreshing = new Map<string, Promise<RefreshOutcome>>();
  readonly #unknownRefreshes = new Set<string>();
  readonly #revocations = new Map<string, Promise<RevocationOutcome>>();
  readonly #cleanupPending = new Map<string, { generation: number; secretRef: string }>();

  constructor(options: CredentialBrokerOptions) {
    if (!options || typeof options !== 'object' || !options.store) throw new CredentialError('credential_broker_invalid');
    this.#store = options.store;
    this.#clock = options.clock ?? { now: () => Date.now() };
    this.#refresher = options.refresher;
    this.#refreshSkewMs = options.refreshSkewMs ?? DEFAULT_SKEW_MS;
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (!Number.isSafeInteger(this.#refreshSkewMs) || this.#refreshSkewMs < 0) throw new CredentialError('credential_broker_invalid');
    if (!Number.isSafeInteger(this.#timeoutMs) || this.#timeoutMs <= 0) throw new CredentialError('credential_broker_invalid');
  }

  /** Trusted host only. Higher generations supersede; same generation may add bindings. */
  grant(input: CredentialGrant): void {
    if (!input || typeof input !== 'object') throw new CredentialError('credential_grant_invalid');
    const bad = 'credential_grant_invalid';
    const { principalId, taskId, connectionId, capabilityId, accountId, secretRef } = input;
    const text = (value: unknown): string => this.#text(value, bad);
    text(principalId); text(taskId); text(connectionId); text(capabilityId); text(accountId); text(secretRef);
    const grantRevision = this.#int(input.grantRevision, bad, 1);
    const expiresAt = this.#finite(input.expiresAt, bad);
    if (expiresAt <= this.#clock.now()) throw new CredentialError(bad);
    if (grantRevision <= (this.#revokedThrough.get(connectionId) ?? 0)) throw new CredentialError('credential_revoked');
    if (this.#refBarrier.has(secretRef)) throw new CredentialError('credential_secret_ref_unclean');
    const bindingKey = this.#bindingKey(principalId, taskId, capabilityId);
    const binding: Binding = { capabilityId, expiresAt };
    const existing = this.#authorities.get(connectionId);
    if (existing) {
      if (grantRevision < existing.generation) throw new CredentialError('credential_grant_stale');
      if (grantRevision === existing.generation) {
        if (accountId !== existing.accountId || secretRef !== existing.secretRef) throw new CredentialError(bad);
        existing.bindings.set(bindingKey, binding);
        return;
      }
    }
    this.#authorities.set(connectionId, {
      connectionId, generation: grantRevision, accountId, secretRef, bindings: new Map([[bindingKey, binding]]),
    });
  }

  /** Local invalidation happens synchronously; cleanup state is tracked per generation. */
  revokeConnection(connectionId: string): Promise<RevocationOutcome> {
    const key = this.#text(connectionId, 'credential_context_invalid');
    const authority = this.#authorities.get(key);
    if (!authority) {
      const generation = this.#revokedThrough.get(key);
      if (generation === undefined) return Promise.resolve({ connectionId: key, generation: null, cleanup: 'none' });
      const cleanupKey = this.#cleanupKey(key, generation);
      const inFlight = this.#revocations.get(cleanupKey);
      if (inFlight) return inFlight;
      return Promise.resolve(this.#cleanupPending.has(cleanupKey)
        ? { connectionId: key, generation, cleanup: 'pending' }
        : { connectionId: key, generation: null, cleanup: 'none' });
    }
    const generation = authority.generation;
    const cleanupKey = this.#cleanupKey(key, generation);
    const existing = this.#revocations.get(cleanupKey);
    if (existing) return existing;
    this.#authorities.delete(key);
    this.#revokedThrough.set(key, Math.max(this.#revokedThrough.get(key) ?? 0, generation));
    this.#revokedMarks.set(key, {
      generation, accountId: authority.accountId, expiresAt: this.#horizon(authority),
      capabilities: [...new Set([...authority.bindings.values()].map((binding) => binding.capabilityId))],
    });
    const secretRef = authority.secretRef;
    if (this.#refBarrier.has(secretRef)) {
      this.#cleanupPending.set(cleanupKey, { generation, secretRef });
      return Promise.resolve({ connectionId: key, generation, cleanup: 'pending' });
    }
    this.#refBarrier.add(secretRef);
    const operation = this.#cleanup(cleanupKey, key, generation, secretRef);
    this.#revocations.set(cleanupKey, operation);
    const clear = (): void => { if (this.#revocations.get(cleanupKey) === operation) this.#revocations.delete(cleanupKey); };
    operation.then(clear, clear);
    return operation;
  }

  async #cleanup(cleanupKey: string, connectionId: string, generation: number, secretRef: string): Promise<RevocationOutcome> {
    try {
      await this.#bounded((signal) => this.#store.revoke(secretRef, signal));
      this.#refBarrier.delete(secretRef);
      this.#cleanupPending.delete(cleanupKey);
      return { connectionId, generation, cleanup: 'complete' };
    } catch {
      this.#cleanupPending.set(cleanupKey, { generation, secretRef });
      return { connectionId, generation, cleanup: 'pending' };
    }
  }

  /** Secret material is usable only inside the trusted adapter callback. */
  async use<T>(context: CredentialContext, adapter: CredentialUse<T>): Promise<T> {
    if (typeof adapter !== 'function') throw new CredentialError('credential_adapter_invalid');
    const admission = this.#admit(context);
    const record = await this.#read(admission.authority, admission.context.deadline);
    const secrets: string[] = [record.secret];
    if (record.refreshToken) secrets.push(record.refreshToken);
    this.#ensureAdmission(admission);
    if (record.accountId !== admission.authority.accountId) throw new CredentialError('credential_grant_mismatch');
    let material: CredentialMaterial = { kind: record.kind, value: record.secret };
    if (record.kind === 'oauth' && record.accessExpiresAt !== null && record.accessExpiresAt <= this.#clock.now() + this.#refreshSkewMs) {
      const outcome = await this.#refreshFor(admission, record);
      material = outcome.material;
      secrets.push(...outcome.secrets);
    }
    this.#ensureAdmission(admission);
    const remaining = admission.context.deadline - this.#clock.now();
    if (remaining <= 0) throw new CredentialError('credential_deadline_exceeded');
    const dispatchTimeout = Math.max(1, Math.min(this.#timeoutMs, Math.ceil(remaining)));
    let result: unknown;
    try {
      result = await this.#bounded((signal) => adapter(material, signal), dispatchTimeout);
    } catch (error) {
      throw new CredentialError(this.#aborted(error) ? 'credential_dispatch_unknown' : 'credential_adapter_failed');
    }
    if (this.#invalidated(admission)) throw new CredentialError('credential_dispatched_result_withheld');
    try {
      return this.#projectResult(result, secrets) as T;
    } catch (error) {
      if (error instanceof CredentialError) throw error;
      throw new CredentialError('credential_result_invalid');
    }
  }

  /** Metadata only: no secret, no secretRef, no refresh token, no task ids. */
  describe(connectionId: string): CredentialStatus | null {
    const authority = this.#authorities.get(connectionId);
    if (authority) {
      return {
        connectionId, state: 'granted', generation: authority.generation, accountId: authority.accountId,
        capabilities: [...new Set([...authority.bindings.values()].map((binding) => binding.capabilityId))],
        expiresAt: this.#horizon(authority),
      };
    }
    const mark = this.#revokedMarks.get(connectionId);
    return mark ? { connectionId, state: 'revoked', ...mark } : null;
  }

  #admit(context: CredentialContext): Admission {
    if (!context || typeof context !== 'object') throw new CredentialError('credential_context_invalid');
    const bad = 'credential_context_invalid';
    const text = (value: unknown): string => this.#text(value, bad);
    const taskId = text(context.taskId), principalId = text(context.principalId);
    const connectionId = text(context.connectionId), capabilityId = text(context.capabilityId);
    text(context.requestId);
    const grantRevision = this.#int(context.grantRevision, bad, 1), deadline = this.#finite(context.deadline, bad);
    if (this.#clock.now() >= deadline) throw new CredentialError('credential_deadline_exceeded');
    if (grantRevision <= (this.#revokedThrough.get(connectionId) ?? 0)) throw new CredentialError('credential_revoked');
    const authority = this.#authorities.get(connectionId);
    if (!authority) throw new CredentialError('credential_grant_missing');
    if (authority.generation !== grantRevision) throw new CredentialError('credential_grant_mismatch');
    const binding = authority.bindings.get(this.#bindingKey(principalId, taskId, capabilityId));
    if (!binding) throw new CredentialError('credential_grant_mismatch');
    if (binding.expiresAt <= this.#clock.now()) throw new CredentialError('credential_grant_expired');
    return { authority, binding, context: Object.freeze({ taskId, principalId, connectionId, capabilityId, requestId: context.requestId, grantRevision, deadline }) };
  }

  #ensureAdmission(admission: Admission): void {
    const { authority, binding, context } = admission;
    if (context.grantRevision <= (this.#revokedThrough.get(context.connectionId) ?? 0)) throw new CredentialError('credential_revoked');
    if (this.#authorities.get(context.connectionId) !== authority) throw new CredentialError('credential_grant_mismatch');
    if (this.#clock.now() >= context.deadline) throw new CredentialError('credential_deadline_exceeded');
    if (binding.expiresAt <= this.#clock.now()) throw new CredentialError('credential_grant_expired');
  }

  /** Shared refresh gate: no caller deadline, so a short caller cannot poison others. */
  #ensureAuthority(authority: Authority): void {
    if (authority.generation <= (this.#revokedThrough.get(authority.connectionId) ?? 0)) throw new CredentialError('credential_revoked');
    if (this.#authorities.get(authority.connectionId) !== authority) throw new CredentialError('credential_grant_mismatch');
  }

  async #read(authority: Authority, deadline: number): Promise<CredentialRecord> {
    const remaining = deadline - this.#clock.now();
    if (remaining <= 0) throw new CredentialError('credential_deadline_exceeded');
    const bound = Math.max(1, Math.ceil(remaining));
    const deadlineBound = bound <= this.#timeoutMs;
    let record: CredentialRecord | null;
    try {
      record = await this.#bounded((signal) => this.#store.read(authority.secretRef, signal), Math.min(this.#timeoutMs, bound));
    } catch (error) {
      if (this.#aborted(error) && deadlineBound) throw new CredentialError('credential_deadline_exceeded');
      throw new CredentialError('credential_unavailable');
    }
    if (!record || typeof record !== 'object' || typeof record.secret !== 'string' || record.secret.length === 0
      || (record.kind !== 'api_key' && record.kind !== 'oauth') || !Number.isSafeInteger(record.revision) || record.revision < 1
      || (record.accessExpiresAt !== null && !Number.isFinite(record.accessExpiresAt))
      || (record.refreshToken !== null && typeof record.refreshToken !== 'string')) {
      throw new CredentialError('credential_unavailable');
    }
    return record;
  }

  #refreshFor(admission: Admission, record: CredentialRecord): Promise<RefreshOutcome> {
    const shared = this.#refresh(admission.authority, record);
    const remaining = admission.context.deadline - this.#clock.now();
    if (remaining <= 0) return Promise.reject(new CredentialError('credential_deadline_exceeded'));
    return this.#raceDeadline(shared, remaining);
  }

  async #raceDeadline<T>(promise: Promise<T>, remaining: number): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new CredentialError('credential_deadline_exceeded')), remaining); }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  #refresh(authority: Authority, record: CredentialRecord): Promise<RefreshOutcome> {
    const recordKey = this.#recordKey(authority, record);
    if (this.#unknownRefreshes.has(recordKey)) return Promise.reject(new CredentialError('credential_refresh_unknown'));
    const key = `${authority.connectionId}\u0000${authority.generation}\u0000${recordKey}`;
    const current = this.#refreshing.get(key);
    if (current) return current;
    const operation = this.#performRefresh(authority, record);
    this.#refreshing.set(key, operation);
    const clear = (): void => { if (this.#refreshing.get(key) === operation) this.#refreshing.delete(key); };
    operation.then(clear, clear);
    return operation;
  }

  async #performRefresh(authority: Authority, record: CredentialRecord): Promise<RefreshOutcome> {
    const refresher = this.#refresher;
    if (!refresher) throw new CredentialError('credential_refresh_unavailable');
    const refreshToken = record.refreshToken;
    if (typeof refreshToken !== 'string' || refreshToken.length === 0) throw new CredentialError('credential_reauth_required');
    let next: RefreshResult;
    try {
      next = await this.#bounded((signal) => refresher.refresh({
        accountId: authority.accountId, secretRef: authority.secretRef, revision: record.revision, refreshToken,
      }, signal));
    } catch (error) {
      if (!this.#aborted(error)) throw new CredentialError('credential_refresh_failed');
      this.#unknownRefreshes.add(this.#recordKey(authority, record));
      throw new CredentialError('credential_refresh_unknown');
    }
    if (!next || typeof next !== 'object' || typeof next.secret !== 'string' || next.secret.length === 0
      || !Number.isFinite(next.accessExpiresAt) || next.accessExpiresAt <= this.#clock.now()
      || (next.refreshToken !== null && (typeof next.refreshToken !== 'string' || next.refreshToken.length === 0))) {
      throw new CredentialError('credential_refresh_failed');
    }
    this.#ensureAuthority(authority);
    const nextToken = typeof next.refreshToken === 'string' && next.refreshToken.length > 0 ? next.refreshToken : refreshToken;
    const stored: StoredCredential = {
      accountId: authority.accountId, kind: 'oauth', secret: next.secret, accessExpiresAt: next.accessExpiresAt, refreshToken: nextToken,
    };
    let replaced: boolean;
    try {
      replaced = await this.#bounded((signal) => this.#store.replace(authority.secretRef, record.revision, stored, signal));
    } catch {
      this.#unknownRefreshes.add(this.#recordKey(authority, record));
      throw new CredentialError('credential_refresh_unknown');
    }
    if (!replaced) throw new CredentialError('credential_refresh_conflict');
    this.#ensureAuthority(authority);
    return { material: { kind: 'oauth', value: next.secret }, secrets: [next.secret, nextToken] };
  }

  async #bounded<T>(run: (signal: AbortSignal) => Promise<T>, timeoutMs = this.#timeoutMs): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await Promise.race([
        run(controller.signal),
        new Promise<never>((_, reject) => {
          controller.signal.addEventListener('abort', () => reject(new CredentialError('credential_timeout')), { once: true });
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  #aborted(error: unknown): boolean {
    if (error instanceof CredentialError && error.code === 'credential_timeout') return true;
    return typeof error === 'object' && error !== null && (error as { name?: unknown }).name === 'AbortError';
  }

  /**
   * Builds an independent finite JSON projection (never invokes getters/toJSON),
   * scans allowed keys/values for this call's known credentials, and returns the
   * projection instead of the adapter's object. This is echo detection for known
   * secrets only, not general redaction; callers still apply field allowlists.
   */
  #projectResult(value: unknown, secrets: readonly string[]): unknown {
    const budget = { left: SCAN_BUDGET };
    const visit = (node: unknown): unknown => {
      if (budget.left <= 0) throw new CredentialError('credential_result_invalid');
      budget.left -= 1;
      if (node === null || typeof node === 'boolean') return node;
      if (typeof node === 'number') {
        if (!Number.isFinite(node)) throw new CredentialError('credential_result_invalid');
        return node;
      }
      if (typeof node === 'string') { this.#assertNoSecret(node, secrets); return node; }
      if (Array.isArray(node)) {
        if (Object.keys(node).length !== node.length) throw new CredentialError('credential_result_invalid');
        const out: unknown[] = [];
        for (let index = 0; index < node.length; index += 1) {
          const descriptor = Object.getOwnPropertyDescriptor(node, String(index));
          if (!descriptor || !('value' in descriptor)) throw new CredentialError('credential_result_invalid');
          out.push(visit(descriptor.value));
        }
        return out;
      }
      if (typeof node === 'object') {
        const proto = Object.getPrototypeOf(node);
        if (proto !== Object.prototype && proto !== null) throw new CredentialError('credential_result_invalid');
        if (Object.getOwnPropertySymbols(node).length > 0) throw new CredentialError('credential_result_invalid');
        const out: Record<string, unknown> = {};
        for (const key of Object.keys(node)) {
          const descriptor = Object.getOwnPropertyDescriptor(node, key);
          if (!descriptor || !('value' in descriptor)) throw new CredentialError('credential_result_invalid');
          this.#assertNoSecret(key, secrets);
          out[key] = visit(descriptor.value);
        }
        return out;
      }
      throw new CredentialError('credential_result_invalid');
    };
    return visit(value);
  }

  #assertNoSecret(text: string, secrets: readonly string[]): void {
    for (const secret of secrets) {
      if (secret.length > 0 && text.includes(secret)) throw new CredentialError('credential_echo_rejected');
    }
  }

  #cleanupKey(connectionId: string, generation: number): string {
    return `${connectionId}\u0000${generation}`;
  }

  #recordKey(authority: Authority, record: CredentialRecord): string {
    return `${authority.secretRef}\u0000${record.revision}`;
  }

  #horizon(authority: Authority): number {
    let max = 0;
    for (const binding of authority.bindings.values()) max = Math.max(max, binding.expiresAt);
    return max;
  }

  /** A dispatched call whose result arrived after invalidation is withheld, not replayed. */
  #invalidated(admission: Admission): boolean {
    const { authority, binding, context } = admission;
    return authority.generation <= (this.#revokedThrough.get(authority.connectionId) ?? 0)
      || this.#authorities.get(authority.connectionId) !== authority
      || binding.expiresAt <= this.#clock.now()
      || this.#clock.now() >= context.deadline;
  }

  #bindingKey(principalId: string, taskId: string, capabilityId: string): string {
    return `${principalId}\u0000${taskId}\u0000${capabilityId}`;
  }

  #text(value: unknown, code: string): string {
    if (typeof value !== 'string' || value.length === 0 || value.length > MAX_TEXT || value.includes('\u0000')) throw new CredentialError(code);
    return value;
  }

  #int(value: unknown, code: string, min: number): number {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min) throw new CredentialError(code);
    return value;
  }

  #finite(value: unknown, code: string): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) throw new CredentialError(code);
    return value;
  }
}
