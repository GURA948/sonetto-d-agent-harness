export type NudgeSurface = 'PHONE' | 'WATCH';
export type NudgePresentation = 'CARD' | 'SHEET';
export type NudgeOutcome = 'completed' | 'declined' | 'failed' | 'unknown';
export type NudgeDismissReason = 'dismiss_button' | 'message_sent' | 'expired' | 'background'
  | 'agent_approval' | 'preempted' | 'input_blocked';
export type NudgePolicyBlocker = 'completed' | 'max_shows' | 'spacing';

export interface NudgeExpiry {
  readonly visibleForMs: number | bigint;
  readonly dismissOnBackground: boolean;
}

export interface NudgePolicy {
  readonly maxShows: number;
  readonly minDaysBetweenShows: number;
  readonly expiry: NudgeExpiry;
  readonly isCompletionFinal: boolean;
}

// NudgePolicy.java:93–99; ConversationNudgeCoordinator.java:6,99–116.
export const DEFAULT_NUDGE_POLICY: NudgePolicy = Object.freeze({
  maxShows: 1,
  minDaysBetweenShows: 0,
  expiry: Object.freeze({ visibleForMs: 60_000, dismissOnBackground: true }),
  isCompletionFinal: true,
});
export const NUDGE_OUTCOME_TIMEOUT_MS = 300_000;

export interface NudgeRecord {
  readonly count: number;
  readonly lastShownDay: number | null;
  readonly completed: boolean;
}

export interface NudgeHistory {
  readonly lastShownDay: number | null;
  readonly byId: Readonly<Partial<Record<string, NudgeRecord>>>;
}

export interface NudgeHistoryStore {
  read(): NudgeHistory;
  /** Claim this local day and write the per-ID and global history together. */
  shown(id: string, day: number): boolean;
  complete(id: string): void;
  clear(): void;
}

export interface NudgeProvider {
  readonly id: string;
  readonly priority: number;
  readonly surfaces?: readonly NudgeSurface[];
  readonly presentation?: NudgePresentation;
  readonly policy?: Partial<NudgePolicy>;
  isEligible(signal?: AbortSignal): boolean | Promise<boolean>;
  onShown?(): void;
  onDeclined?(): void;
  onReset?(): void;
  logMetadata?(): Readonly<Record<string, unknown>>;
}

export interface NudgeEvaluation {
  readonly surface: NudgeSurface;
  readonly idle: boolean;
  readonly pendingApprovals: boolean;
  readonly requestedCardPending: boolean;
  readonly inputBlocked: boolean;
}

type ActiveNudge = { readonly id: string; readonly token: string; readonly presentation: NudgePresentation };
type Offered = ActiveNudge & { readonly kind: 'offered' };
type Visible = ActiveNudge & { readonly kind: 'visible'; readonly shownAtElapsedMs: number };
type AwaitingOutcome = ActiveNudge & { readonly kind: 'awaitingOutcome'; readonly actionAtElapsedMs: number };
export type NudgeState = { readonly kind: 'idle' } | Offered | Visible | AwaitingOutcome;

export interface NudgeClock {
  day(): number;
  elapsedMs(): number;
  schedule(delayMs: number, callback: () => void): () => void;
}

type Metadata = { id: string; metadata: Readonly<Record<string, unknown>> };
type Hook = 'onShown' | 'onDeclined' | 'onReset';
export type NudgeEvent =
  | { kind: 'skipped'; id: string; reason: 'daily_cap'; day: number }
  | { kind: 'policyBlocked'; id: string; reason: NudgePolicyBlocker }
  | { kind: 'eligibilityFailed'; id: string }
  | { kind: 'hookFailed'; id: string; hook: Hook }
  | { kind: 'historyFailed'; id: string; operation: 'shown' | 'completed' }
  | ({ kind: 'shown'; count: number } & Metadata)
  | ({ kind: 'dismissed'; reason: NudgeDismissReason; visibleMs: number } & Metadata)
  | ({ kind: 'actionTapped'; visibleMs: number } & Metadata)
  | ({ kind: 'outcome'; outcome: NudgeOutcome } & Metadata);

interface NudgeOptions {
  providers: readonly NudgeProvider[];
  history: NudgeHistoryStore;
  clock?: NudgeClock;
  log?: (event: NudgeEvent) => void;
  onEvaluationRequested?: (request: bigint) => void;
}

const IDLE = { kind: 'idle' } as const;
const DEFAULT_SURFACES = ['PHONE'] as const;
const MAX_TIMER_DELAY_MS = 2_147_483_647;
const NEVER_EXPIRES = 9_223_372_036_854_775_807n;
let offerSequence = 0n;

export function nudgeLocalDay(date = new Date()): number {
  const midnight = new Date(0);
  midnight.setUTCFullYear(date.getFullYear(), date.getMonth(), date.getDate());
  return Math.floor(midnight.getTime() / 86_400_000);
}

const defaultClock: NudgeClock = {
  day: nudgeLocalDay,
  elapsedMs: () => performance.now(),
  schedule(delayMs, callback) {
    const timer = setTimeout(callback, delayMs);
    return () => clearTimeout(timer);
  },
};

export function nudgePolicyBlocker(
  policy: NudgePolicy, record: NudgeRecord | undefined, day: number,
): NudgePolicyBlocker | null {
  if (record?.completed) return 'completed';
  if ((record?.count ?? 0) >= policy.maxShows) return 'max_shows';
  if (record?.lastShownDay != null && day - record.lastShownDay < policy.minDaysBetweenShows) return 'spacing';
  return null;
}

function policyOf(provider: NudgeProvider): NudgePolicy {
  return { ...DEFAULT_NUDGE_POLICY, ...provider.policy };
}

function historyRecord(history: NudgeHistory, id: string): NudgeRecord | undefined {
  return Object.hasOwn(history.byId, id) ? history.byId[id] : undefined;
}

function visibleDelay(provider: NudgeProvider): number {
  const { visibleForMs } = policyOf(provider).expiry;
  return visibleForMs === NEVER_EXPIRES ? Infinity : Math.max(0, Number(visibleForMs));
}

function isCancelled(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'name' in error
    && (error.name === 'AbortError' || error.name === 'CancellationException');
}

export class ConversationNudgeCoordinator {
  private readonly providers: readonly NudgeProvider[];
  private readonly byId: ReadonlyMap<string, NudgeProvider>;
  private readonly clock: NudgeClock;
  private readonly listeners = new Set<() => void>();
  private readonly skippedToday = new Set<string>();
  private skippedDay: number | null = null;
  private state: NudgeState = IDLE;
  private cancelTimer: (() => void) | undefined;
  private withdrawals = 0;
  private evaluationRequests = 0n;
  private pendingRequests = 0;
  private disposed = false;

  constructor(private readonly options: NudgeOptions) {
    this.providers = [...options.providers];
    this.byId = new Map(this.providers.map((provider) => [provider.id, provider]));
    if (this.byId.size !== this.providers.length) throw new Error('Nudge provider IDs must be unique.');
    this.clock = options.clock ?? defaultClock;
  }

  readonly getState = (): NudgeState => this.state;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  project(blocked: boolean): Exclude<NudgeState, { kind: 'idle' }> | null {
    const state = this.state;
    return state.kind === 'idle' || (blocked && state.kind !== 'awaitingOutcome') ? null : state;
  }

  requestEvaluation(): void {
    if (this.disposed) return;
    this.evaluationRequests++;
    this.options.onEvaluationRequested?.(this.evaluationRequests);
  }

  async evaluate(input: NudgeEvaluation, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (this.disposed || this.state.kind !== 'idle' || this.pendingRequests
      || !input.idle || input.pendingApprovals || input.requestedCardPending || input.inputBlocked) return;
    const withdrawals = this.withdrawals;
    const day = this.clock.day();
    const candidates = this.providers.filter(
      (provider) => (provider.surfaces ?? DEFAULT_SURFACES).includes(input.surface),
    ).sort((a, b) => b.priority - a.priority);
    for (const provider of candidates) {
      if (!this.canOffer(withdrawals)) return;
      const snapshot = this.options.history.read();
      if (this.blockedByPolicy(provider, snapshot, day)) continue;
      try {
        const eligible = await provider.isEligible(signal);
        signal?.throwIfAborted();
        if (!eligible) continue;
      } catch (error) {
        signal?.throwIfAborted();
        if (isCancelled(error)) throw error;
        this.log({ kind: 'eligibilityFailed', id: provider.id });
        continue;
      }
      if (!this.canOffer(withdrawals)) return;
      const offerDay = this.clock.day();
      const latest = this.options.history.read();
      if (this.blockedByPolicy(provider, latest, offerDay)) return;
      if (latest.lastShownDay === offerDay) {
        this.logDailyCap(provider.id, offerDay);
        return;
      }
      this.transition({
        kind: 'offered', id: provider.id, token: String(++offerSequence),
        presentation: provider.presentation ?? 'CARD',
      });
      return;
    }
  }

  onShown(token: string): boolean {
    const state = this.state;
    if (state.kind !== 'offered' || state.token !== token) return false;
    const provider = this.byId.get(state.id)!;
    let count: number;
    try {
      const day = this.clock.day();
      const snapshot = this.options.history.read();
      // Recheck against the display day before the host paints the card.
      if (this.blockedByPolicy(provider, snapshot, day)) {
        this.transition(IDLE);
        return false;
      }
      if (snapshot.lastShownDay === day || !this.options.history.shown(state.id, day)) {
        if (this.options.history.read().lastShownDay === day) this.logDailyCap(state.id, day);
        this.transition(IDLE);
        return false;
      }
      count = (historyRecord(snapshot, state.id)?.count ?? 0) + 1;
    } catch {
      this.log({ kind: 'historyFailed', id: state.id, operation: 'shown' });
      this.transition(IDLE);
      return false;
    }
    const shownAtElapsedMs = this.clock.elapsedMs();
    this.transition(
      { ...state, kind: 'visible', shownAtElapsedMs },
      shownAtElapsedMs + visibleDelay(provider), () => this.dismissVisible(token, 'expired'),
    );
    // The display has already been accounted for even if the hook fails.
    this.log({ kind: 'shown', ...this.metadata(provider), count });
    this.callHook(provider, 'onShown');
    return true;
  }

  onActionTapped(token: string): boolean {
    const state = this.state;
    if (state.kind !== 'visible' || state.token !== token) return false;
    const provider = this.byId.get(state.id)!;
    const actionAtElapsedMs = this.clock.elapsedMs();
    const visibleMs = actionAtElapsedMs - state.shownAtElapsedMs;
    if (visibleMs >= visibleDelay(provider)) {
      this.dismissVisible(token, 'expired');
      return false;
    }
    this.transition(
      { ...state, kind: 'awaitingOutcome', actionAtElapsedMs },
      actionAtElapsedMs + NUDGE_OUTCOME_TIMEOUT_MS, () => this.finishOutcome(token, 'unknown'),
    );
    this.log({ kind: 'actionTapped', ...this.metadata(provider), visibleMs });
    return true;
  }

  onOutcome(token: string, outcome: NudgeOutcome): boolean {
    const state = this.state;
    if (state.kind !== 'awaitingOutcome' || state.token !== token) return false;
    if (outcome !== 'completed' && outcome !== 'declined' && outcome !== 'failed' && outcome !== 'unknown') return false;
    if (this.clock.elapsedMs() - state.actionAtElapsedMs >= NUDGE_OUTCOME_TIMEOUT_MS) {
      this.finishOutcome(token, 'unknown');
      return false;
    }
    return this.finishOutcome(token, outcome);
  }

  dismiss(token: string): boolean {
    const state = this.state;
    if (state.kind !== 'visible' || state.token !== token) return false;
    const provider = this.byId.get(state.id)!;
    if (!this.dismissVisible(token, 'dismiss_button')) return false;
    this.callHook(provider, 'onDeclined');
    return true;
  }

  withdraw(reason: NudgeDismissReason): void {
    this.withdrawals++;
    const state = this.state;
    if (state.kind === 'visible') this.dismissVisible(state.token, reason);
    if (state.kind === 'offered') this.transition(IDLE);
  }

  onBackground(): void {
    const state = this.state;
    if (state.kind === 'visible' && policyOf(this.byId.get(state.id)!).expiry.dismissOnBackground) {
      this.dismissVisible(state.token, 'background');
    }
  }

  reset(): void {
    if (this.disposed) return;
    this.withdrawals++;
    try {
      this.options.history.clear();
    } finally {
      this.transition(IDLE);
    }
    this.skippedDay = null;
    this.skippedToday.clear();
    for (const provider of this.providers) this.callHook(provider, 'onReset');
    this.requestEvaluation();
  }

  dispose(): void {
    this.disposed = true;
    this.withdrawals++;
    this.listeners.clear();
    this.transition(IDLE);
  }

  async awaitOnDemand<T>(
    id: string,
    windowMs: number,
    request: (provider: NudgeProvider, windowMs: number, signal?: AbortSignal) => Promise<{ result: T; outcome?: NudgeOutcome }>,
    signal?: AbortSignal,
  ): Promise<T | 'UNAVAILABLE' | 'FAILED'> {
    const provider = this.byId.get(id);
    if (!provider || this.disposed) return 'UNAVAILABLE';
    signal?.throwIfAborted();
    this.pendingRequests++;
    this.withdraw('preempted');
    try {
      const { result, outcome } = await request(provider, windowMs, signal);
      signal?.throwIfAborted();
      if (outcome) this.log({ kind: 'outcome', id, outcome, metadata: {} });
      return outcome === 'failed' ? 'FAILED' : result;
    } finally {
      this.pendingRequests--;
      if (this.pendingRequests === 0) this.requestEvaluation();
    }
  }

  private canOffer(withdrawals: number): boolean {
    return !this.disposed && this.state.kind === 'idle' && this.withdrawals === withdrawals;
  }

  private transition(state: NudgeState, deadline?: number, onDeadline?: () => void): void {
    this.cancelTimer?.();
    this.cancelTimer = undefined;
    const changed = this.state !== state;
    this.state = state;
    if (deadline !== undefined && Number.isFinite(deadline) && onDeadline) {
      const tick = () => {
        if (this.state !== state) return;
        const remaining = deadline - this.clock.elapsedMs();
        if (remaining > 0) this.cancelTimer = this.clock.schedule(Math.min(remaining, MAX_TIMER_DELAY_MS), tick);
        else {
          this.cancelTimer = undefined;
          onDeadline();
        }
      };
      const delay = Math.max(0, Math.min(deadline - this.clock.elapsedMs(), MAX_TIMER_DELAY_MS));
      this.cancelTimer = this.clock.schedule(delay, tick);
    }
    if (changed) for (const listener of this.listeners) listener();
  }

  private finishOutcome(token: string, outcome: NudgeOutcome): boolean {
    const state = this.state;
    if (state.kind !== 'awaitingOutcome' || state.token !== token) return false;
    const provider = this.byId.get(state.id)!;
    if (outcome === 'completed' && policyOf(provider).isCompletionFinal) {
      try {
        this.options.history.complete(state.id);
      } catch {
        this.log({ kind: 'historyFailed', id: state.id, operation: 'completed' });
      }
    }
    this.transition(IDLE);
    this.log({ kind: 'outcome', ...this.metadata(provider), outcome });
    return true;
  }

  private dismissVisible(token: string, reason: NudgeDismissReason): boolean {
    const state = this.state;
    if (state.kind !== 'visible' || state.token !== token) return false;
    const visibleMs = this.clock.elapsedMs() - state.shownAtElapsedMs;
    this.transition(IDLE);
    this.log({ kind: 'dismissed', ...this.metadata(this.byId.get(state.id)!), reason, visibleMs });
    return true;
  }

  private logDailyCap(id: string, day: number): void {
    if (this.skippedDay !== day) {
      this.skippedDay = day;
      this.skippedToday.clear();
    }
    if (this.skippedToday.has(id)) return;
    this.skippedToday.add(id);
    this.log({ kind: 'skipped', id, reason: 'daily_cap', day });
  }

  private blockedByPolicy(provider: NudgeProvider, snapshot: NudgeHistory, day: number): boolean {
    const reason = nudgePolicyBlocker(policyOf(provider), historyRecord(snapshot, provider.id), day);
    if (reason) this.log({ kind: 'policyBlocked', id: provider.id, reason });
    return reason !== null;
  }

  private metadata(provider: NudgeProvider): Metadata {
    try {
      return { id: provider.id, metadata: provider.logMetadata?.() ?? {} };
    } catch {
      return { id: provider.id, metadata: {} };
    }
  }

  private callHook(provider: NudgeProvider, hook: Hook): void {
    try {
      provider[hook]?.();
    } catch {
      this.log({ kind: 'hookFailed', id: provider.id, hook });
    }
  }

  private log(event: NudgeEvent): void {
    try {
      this.options.log?.(event);
    } catch {
      // Diagnostics must not prevent a transition.
    }
  }
}
