import type { OrdinaryEffort } from './config.js';
import type { HarnessNotification, RunResult } from '@deepseek-ai/dsh-sdk-client';
import { randomUUID } from 'node:crypto';
import type { RunInput } from './dsh-host.js';
import { admittedImages, validateImages, type ValidatedImage } from './image-input.js';
import { callKey, parseCommandArgs, type CommandArgs } from './command-service.js';
import { RISK_TEXT, type Risk } from './command-policy.js';
import { DshChatEvents, dshChatOutcome, dshRequestRoute, dshSessionEvent, dshTurnBoundary } from './dsh-chat-events.js';
import { AppError } from './errors.js';
import { textRedactor, type Logger } from './logger.js';
import { StateStore, type ApprovalRecord, type OperationRecord, type TurnAnnotation, type TurnAttachmentRecord, type TurnRecord, type SessionRecord } from './state.js';
import { shortText, type Todo } from './life-state.js';
import { TemporaryModel } from './temporary-model.js';
import { hashBytes } from './safe-archive.js';
import { WakeBook } from './wake.js';
import { HOUYUTING_RISK, houyutingForSyncTurns, houyutingForTurn } from './development-sample.js';
import { MAX_REPLY_PREVIEW_LENGTH, type ReplyPreviewObserver } from './reply-preview.js';
import { classifyApprovalPresentation, projectOperation, type ApprovalAttention } from './approval-presentation.js';
import { quoteReference, quoteReplyPart, storedQuote, withQuoteContext, type ChatQuote, type QuoteReference } from './chat-quote.js';
import { withAttachmentContext } from './message-attachments.js';
import { describePhoneApproval, PHONE_APPROVAL_RISK, type PhoneApprovals } from './phone-approvals.js';
import type { DshForkMode, DshTurnAnchor } from './dsh-fork-boundary.js';
import { inheritedTurnSession } from './branch-history-view.js';
import { BROWSER_VERIFY_COMMAND, type OrdinaryBrowserModel } from './browser/ordinary-browser-model.js';
import type { ConnectorPilot, ConnectorRun } from './connectors/pilot.js';
import { assertConnectorSessionVisible, connectorBinding, hiddenConnectorSessions } from './connectors/session-binding.js';

export interface ConversationHost {
  readonly defaultModel?: string;
  readonly ordinaryEffortModel?: string | undefined;
  run(sessionId: string, message: RunInput, resume: boolean, observer?: (value: HarnessNotification) => void, runtimeId?: string,
    preview?: ReplyPreviewObserver, model?: string, effort?: OrdinaryEffort): Promise<RunResult>;
  fork?(parent: string, child: string, anchor: DshTurnAnchor, mode?: DshForkMode, model?: string, effort?: OrdinaryEffort): Promise<void>;
  inspectFork?(parent: string, child: string, anchor: DshTurnAnchor, mode?: DshForkMode, model?: string, effort?: OrdinaryEffort): Promise<'present' | 'missing'>;
  close(): Promise<void>;
}

function appendByTurn<T>(groups: Map<string, T[]>, turnId: string, row: T): void {
  const group = groups.get(turnId);
  if (group) group.push(row);
  else groups.set(turnId, [row]);
}

function replyWithNotice(text: string | undefined, notice: string): string {
  return text?.trim() ? `${text}\n\n${notice}` : notice;
}

const CANCELLED_REPLY = '工作已停止，已有结果保留；不会自动重跑。';
const INTERRUPTED_REPLY = '本轮已中断；已有操作不会自动重跑，请先核对操作记录。';
const QUOTE_UNAVAILABLE = '原回复已不可用。这条引用消息未发送给助手。';

type OrdinaryApproval = NonNullable<ReturnType<ConversationService['ordinaryApproval']>>;
type PublicTurn = Omit<TurnRecord, 'quoteRef' | 'replyReactionJson'> & {
  quote?: ChatQuote; replyReactions: { part: number; reaction: string } | null; requestId?: string;
  attachments?: TurnAttachmentRecord[];
};
const REPLY_REACTIONS: readonly string[] = ['😊', '👍', '🤗', '❤️', '🎉', '😂', '🥰', '😎', '🤔', '😭', '🙏', '👀'];
function parseReplyReaction(value: string | null | undefined): { part: number; reaction: string } | null {
  if (!value) return null;
  try {
    const result: unknown = JSON.parse(value);
    if (result && typeof result === 'object' && !Array.isArray(result)) {
      const { part, reaction } = result as Record<string, unknown>;
      if (typeof part === 'number' && Number.isSafeInteger(part) && part >= 0 && typeof reaction === 'string' && REPLY_REACTIONS.includes(reaction)) return { part, reaction };
    }
  } catch { return null; }
  return null;
}
type ForkRequest = { requestId: string; sessionId: string; turnId: string; childRuntimeId: string; anchor: string; model: string;
  state: 'creating' | 'ready' | 'failed' | 'stale' | 'unknown'; createdAt: number; mode: 'before' | 'after'; cutUserOnly: number };
function requestForkMode(row: ForkRequest): DshForkMode {
  if (![0, 1].includes(row.cutUserOnly) || (row.cutUserOnly === 1 && row.mode !== 'after')) throw new AppError('fork_unavailable', 409);
  return row.cutUserOnly === 1 ? 'user' : row.mode;
}
function forkExternalKey(value: unknown): string {
  const key = typeof value === 'string' ? value.trim() : '';
  if (!key || key.length > 128 || key.includes('\0')) throw new AppError('invalid_session');
  return key;
}
function projectTurn(turn: PublicTurn, position: string, annotation: TurnAnnotation | undefined, approvals: OrdinaryApproval[],
  operations: ReturnType<typeof projectOperation>[], sample: ReturnType<typeof houyutingForTurn>) {
  const { quote: _, replyReactions: _reaction, requestId: _requestId, ...original } = turn;
  const numericPosition = Number(position);
  return { ...turn, messageVersion: annotation?.version ?? hashBytes(JSON.stringify(original)), editedAt: annotation?.editedAt ?? null,
    deletedAt: annotation?.deletedAt ?? null, position: Number.isSafeInteger(numericPosition) ? numericPosition : position,
    status: turn.status === 'running' && approvals.some((approval) => approval.active && approval.presentation === 'blocking')
      ? 'waiting_approval' as const : turn.status, approvals, operations, sample };
}

/** Local single-user owner. Serialize runs so SDK receipt-to-idle attribution stays unambiguous. */
export class ConversationService {
  private phoneApprovals: PhoneApprovals | undefined;
  attachPhoneApprovals(approvals: PhoneApprovals | undefined): void { this.phoneApprovals = approvals; }
  private tail: Promise<void> = Promise.resolve();
  private readonly forkInflight = new Set<string>();
  private queued = 0;
  private stopping = false;
  private readonly previews = new Map<string, CommandArgs>();
  private readonly replyPreviews = new Map<string, { text: string; contextVersion: string | null; connectorCurrent?: () => boolean }>();
  private readonly toolActivity = new Map<string, number>();
  private readonly redact: (value: string) => string;
  private readonly temporary = new Map<string, {
    session: SessionRecord; turns: TurnRecord[]; controller: AbortController;
    requests: Map<string, { turn: TurnRecord; fingerprint: string }>;
  }>();
  constructor(readonly store: StateStore, private readonly host: ConversationHost, private readonly logger: Logger, secrets: readonly string[] = [],
    private readonly temporaryModel = new TemporaryModel(), private readonly imageInput = false, readonly connector?: ConnectorPilot, private readonly browserModel?: OrdinaryBrowserModel) {
    this.redact = textRedactor(secrets);
    store.life.protect(secrets);
  }

  /** Metadata is only a candidate until the runtime validates its durable event log. */
  forkSource(sessionId: string, turnId: string): {
    runtimeId: string; contextVersion: string; messageId: string;
    admissionSeq: number; startSeq: number; userSeq: number; endSeq: number;
  } | undefined {
    return this.store.atomic(() => {
      const session = this.store.session(sessionId);
      const turn = this.store.turn(turnId);
      if (session.deletedAt !== null || connectorBinding(this.store, sessionId) || turn.sessionId !== sessionId || turn.status !== 'completed' ||
        this.store.activeTurn(sessionId) || this.approvals(sessionId).some((approval) => approval.active && approval.presentation === 'blocking')) return undefined;
      const annotation = this.store.db.prepare('SELECT editedAt,deletedAt FROM turn_annotations WHERE turnId=?').get(turnId) as
        { editedAt: number | null; deletedAt: number | null } | undefined;
      if (annotation && (annotation.editedAt !== null || annotation.deletedAt !== null)) return undefined;
      try { this.store.permissions.assertTurn(turnId); } catch { return undefined; }
      const row = this.store.db.prepare(`SELECT b.runtimeId,b.contextVersion,b.messageId,b.admissionSeq,b.startSeq,b.userSeq,b.endSeq
        FROM turn_dsh_boundaries b JOIN conversation_runtime r ON r.sessionId=? AND r.runtimeId=b.runtimeId AND r.contextVersion=b.contextVersion
        WHERE b.turnId=?`).get(sessionId, turnId) as { runtimeId: string; contextVersion: string; messageId: string;
          admissionSeq: number; startSeq: number; userSeq: number; endSeq: number } | undefined;
      return row?.contextVersion === this.store.life.contextVersion() ? row : undefined;
    });
  }

  private hasForkReservation(sessionId: string): boolean {
    const row = this.store.db.prepare("SELECT requestId FROM turn_fork_requests WHERE sessionId=? AND state='creating'").get(sessionId) as { requestId: string } | undefined;
    if (!row) return false;
    if (this.forkInflight.has(row.requestId)) return true;
    // The owning process lost the outcome. Never dispatch that request again.
    this.store.db.prepare("UPDATE turn_fork_requests SET state='unknown' WHERE requestId=? AND state='creating'").run(row.requestId);
    return false;
  }

  /** Start once per client request; result-unknown requests are never replayed. */
  startFork(sessionId: string, turnId: string, requestId: string, mode: DshForkMode = 'before'): { requestId: string; state: ForkRequest['state']; childRuntimeId?: string } {
    if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(requestId)) throw new AppError('invalid_fork_request');
    if (mode !== 'before' && mode !== 'after' && mode !== 'user') throw new AppError('invalid_fork_request');
    const result = this.store.atomic(() => {
      const existing = this.store.db.prepare('SELECT * FROM turn_fork_requests WHERE requestId=?').get(requestId) as ForkRequest | undefined;
      if (existing) {
        if (existing.sessionId !== sessionId || existing.turnId !== turnId || requestForkMode(existing) !== mode) throw new AppError('fork_request_conflict', 409);
        return { row: existing, created: false };
      }
      if (this.stopping) throw new AppError('service_stopping', 503);
      if (!this.host.fork) throw new AppError('fork_unavailable', 422);
      if (this.queued >= 32) throw new AppError('queue_full', 429);
      if (this.hasForkReservation(sessionId) || new WakeBook(this.store, Date.now).chatReserved(sessionId)) throw new AppError('session_busy', 409);
      if (this.store.db.prepare("SELECT 1 FROM turn_fork_requests WHERE sessionId=? AND turnId=? AND state='unknown'").get(sessionId, turnId)) throw new AppError('fork_result_unknown', 409);
      const anchor = this.forkSource(sessionId, turnId);
      if (!anchor) throw new AppError('fork_unavailable', 409);
      const row: ForkRequest = { requestId, sessionId, turnId, childRuntimeId: randomUUID(), anchor: JSON.stringify(anchor),
        model: 'null', state: 'creating', createdAt: Date.now(),
        mode: mode === 'before' ? 'before' : 'after', cutUserOnly: mode === 'user' ? 1 : 0 };
      this.store.db.prepare('INSERT INTO turn_fork_requests(requestId,sessionId,turnId,childRuntimeId,anchor,model,state,createdAt,mode,cutUserOnly) VALUES(?,?,?,?,?,?,?,?,?,?)').run(
        row.requestId, row.sessionId, row.turnId, row.childRuntimeId, row.anchor, row.model, row.state, row.createdAt, row.mode, row.cutUserOnly);
      return { row, created: true };
    });
    if (!result.created) return this.forkStatus(sessionId, requestId);
    const row = result.row;
    this.forkInflight.add(requestId);
    this.queued++;
    this.tail = this.tail.then(async () => {
      const current = () => {
        const anchor = this.forkSource(sessionId, turnId);
        return anchor && JSON.stringify(anchor) === row.anchor && 'null' === row.model ? anchor : undefined;
      };
      const update = (state: ForkRequest['state']) => this.store.db.prepare("UPDATE turn_fork_requests SET state=? WHERE requestId=? AND state='creating'").run(state, requestId);
      try {
        const anchor = !this.stopping && current();
        if (!anchor) { update('stale'); return; }
        await this.host.fork!(anchor.runtimeId, row.childRuntimeId, anchor, requestForkMode(row), ...this.ordinaryRoute(sessionId));
        update(!this.stopping && current() ? 'ready' : 'stale');
      } catch (error) {
        update(error instanceof Error && error.message === 'fork_unavailable' ? 'failed' : 'unknown');
      } finally {
        this.forkInflight.delete(requestId);
        this.queued--;
      }
    }).catch(() => { this.logger.error('chat.fork_state_failed'); });
    return { requestId, state: 'creating' };
  }

  forkStatus(sessionId: string, requestId: string): { requestId: string; state: ForkRequest['state']; childRuntimeId?: string } {
    return this.store.atomic(() => {
      this.store.session(sessionId);
      const row = this.store.db.prepare('SELECT * FROM turn_fork_requests WHERE requestId=? AND sessionId=?').get(requestId, sessionId) as ForkRequest | undefined;
      if (!row) throw new AppError('fork_request_not_found', 404);
      if (row.state === 'creating' && !this.forkInflight.has(requestId)) {
        this.store.db.prepare("UPDATE turn_fork_requests SET state='unknown' WHERE requestId=? AND state='creating'").run(requestId);
        row.state = 'unknown';
      }
      if (row.state === 'ready') {
        if (this.store.activeTurn(sessionId) || this.approvals(sessionId).some((approval) => approval.active && approval.presentation === 'blocking')) {
          return { requestId, state: row.state };
        }
        const anchor = this.forkSource(sessionId, row.turnId);
        if (!anchor || JSON.stringify(anchor) !== row.anchor || 'null' !== row.model) {
          this.store.db.prepare("UPDATE turn_fork_requests SET state='stale' WHERE requestId=? AND state='ready'").run(requestId);
          row.state = 'stale';
        }
      }
      return { requestId, state: row.state, ...(row.state === 'ready' ? { childRuntimeId: row.childRuntimeId } : {}) };
    });
  }

  /** Inspect after the previous subprocess is reaped; inspection never runs a prompt. */
  reconcileFork(sessionId: string, requestId: string): { requestId: string; state: ForkRequest['state']; childRuntimeId?: string } {
    const row = this.store.atomic(() => {
      const status = this.forkStatus(sessionId, requestId);
      if (status.state !== 'unknown') return undefined;
      if (!this.host.inspectFork || this.stopping) throw new AppError('fork_reconcile_unavailable', 503);
      if (this.queued >= 32) throw new AppError('queue_full', 429);
      if (this.hasForkReservation(sessionId) || new WakeBook(this.store, Date.now).chatReserved(sessionId)) throw new AppError('session_busy', 409);
      const stored = this.store.db.prepare('SELECT * FROM turn_fork_requests WHERE requestId=? AND sessionId=?').get(requestId, sessionId) as ForkRequest;
      const anchor = this.forkSource(sessionId, stored.turnId);
      if (!anchor || JSON.stringify(anchor) !== stored.anchor || 'null' !== stored.model) {
        this.store.db.prepare("UPDATE turn_fork_requests SET state='stale' WHERE requestId=? AND state='unknown'").run(requestId);
        return undefined;
      }
      this.store.db.prepare("UPDATE turn_fork_requests SET state='creating' WHERE requestId=? AND state='unknown'").run(requestId);
      return stored;
    });
    if (!row) return this.forkStatus(sessionId, requestId);
    this.forkInflight.add(requestId);
    this.queued++;
    this.tail = this.tail.then(async () => {
      const update = (state: ForkRequest['state']) => this.store.db.prepare("UPDATE turn_fork_requests SET state=? WHERE requestId=? AND state='creating'").run(state, requestId);
      const current = () => {
        const anchor = this.forkSource(sessionId, row.turnId);
        return anchor && JSON.stringify(anchor) === row.anchor && 'null' === row.model ? anchor : undefined;
      };
      try {
        const anchor = !this.stopping && current();
        if (!anchor) { update('stale'); return; }
        const result = await this.host.inspectFork!(anchor.runtimeId, row.childRuntimeId, anchor, requestForkMode(row), ...this.ordinaryRoute(sessionId));
        update(!this.stopping && current() ? result === 'present' ? 'ready' : 'failed' : 'stale');
      } catch { update('unknown'); }
      finally { this.forkInflight.delete(requestId); this.queued--; }
    }).catch(() => { this.logger.error('chat.fork_reconcile_state_failed'); });
    return { requestId, state: 'creating' };
  }

  bindFork(sessionId: string, requestId: string, rawExternalKey: unknown): SessionRecord {
    const externalKey = forkExternalKey(rawExternalKey);
    return this.store.atomic(() => {
      const row = this.store.db.prepare('SELECT * FROM turn_fork_requests WHERE requestId=? AND sessionId=?').get(requestId, sessionId) as ForkRequest | undefined;
      if (!row) throw new AppError('fork_request_not_found', 404);
      const binding = this.store.db.prepare('SELECT childSessionId,externalKey FROM turn_fork_bindings WHERE requestId=?').get(requestId) as { childSessionId: string; externalKey: string } | undefined;
      if (binding) {
        if (binding.externalKey !== externalKey) throw new AppError('fork_request_conflict', 409);
        return this.store.session(binding.childSessionId);
      }
      requestForkMode(row);
      if (this.store.db.prepare('SELECT 1 FROM external_session_keys WHERE externalKey=?').get(externalKey) || this.store.db.prepare('SELECT 1 FROM turn_fork_bindings WHERE externalKey=?').get(externalKey)) throw new AppError('external_key_conflict', 409);
      const status = this.forkStatus(sessionId, requestId), anchor = this.forkSource(sessionId, row.turnId);
      if (status.state !== 'ready' || !status.childRuntimeId || !anchor || JSON.stringify(anchor) !== row.anchor) throw new AppError('fork_unavailable', 409);
      const parent = this.store.session(sessionId);
      const child = this.store.createSession({ kind: 'side', title: parent.title, sourceSessionId: sessionId, sourceTurnId: row.turnId });
      this.store.db.prepare('INSERT INTO conversation_runtime(sessionId,runtimeId,contextVersion) VALUES(?,?,?)').run(child.id, status.childRuntimeId, anchor.contextVersion);
      this.store.markHistory(child.id);
      this.store.db.prepare('INSERT INTO external_session_keys VALUES(?,?,?)').run(externalKey, child.id, Date.now());
      this.store.db.prepare('INSERT INTO turn_fork_bindings VALUES(?,?,?)').run(requestId, child.id, externalKey);
      this.store.db.prepare('INSERT INTO conversation_branches VALUES(?,?,?,?,?)').run(child.id, sessionId, row.turnId, row.mode === 'after' ? 1 : 0, row.cutUserOnly);
      return this.store.session(child.id);
    });
  }

  forkBinding(sessionId: string, requestId: string, rawExternalKey: unknown): SessionRecord | null {
    const externalKey = forkExternalKey(rawExternalKey);
    return this.store.atomic(() => {
      this.store.session(sessionId);
      if (!this.store.db.prepare('SELECT 1 FROM turn_fork_requests WHERE requestId=? AND sessionId=?').get(requestId, sessionId)) throw new AppError('fork_request_not_found', 404);
      const row = this.store.db.prepare('SELECT childSessionId,externalKey FROM turn_fork_bindings WHERE requestId=?').get(requestId) as { childSessionId: string; externalKey: string } | undefined;
      if (!row) return null;
      if (row.externalKey !== externalKey) throw new AppError('fork_request_conflict', 409);
      return this.store.session(row.childSessionId);
    });
  }

  createSession(body: Record<string, unknown>, actor?: string): SessionRecord {
    if (body.externalKey !== undefined) {
      if (body.kind === 'temporary') throw new AppError('invalid_session');
      const externalKey = forkExternalKey(body.externalKey);
      return this.store.atomic(() => {
        const bound = this.store.db.prepare('SELECT sessionId FROM external_session_keys WHERE externalKey=?').get(externalKey) as { sessionId: string } | undefined;
        if (bound) {
          assertConnectorSessionVisible(hiddenConnectorSessions(this.store, actor), bound.sessionId);
          return this.sessionRecord(this.store.session(bound.sessionId));
        }
        const { externalKey: _, ...rest } = body;
        const session = this.createSession(rest, actor);
        this.store.db.prepare('INSERT INTO external_session_keys VALUES(?,?,?)').run(externalKey, session.id, Date.now());
        return session;
      });
    }
    if (Object.keys(body).some((key) => !['kind', 'title', 'sourceSessionId', 'sourceTurnId', 'carriedContent'].includes(key))) throw new AppError('invalid_session');
    const kind = body.kind;
    if (kind !== undefined && !['main', 'side', 'temporary'].includes(String(kind))) throw new AppError('invalid_session');
    const title = body.title === undefined ? undefined : this.redact(shortText(body.title, 80));
    if (kind === 'temporary') {
      if (body.sourceSessionId !== undefined || body.sourceTurnId !== undefined || body.carriedContent !== undefined) throw new AppError('temporary_source_forbidden');
      if (this.temporary.size >= 20) throw new AppError('temporary_limit', 429);
      const session: SessionRecord = { id: randomUUID(), createdAt: Date.now(), hasHistory: 0, kind: 'temporary', title: '临时聊天',
        archived: 0, deletedAt: null, sourceSessionId: null, sourceTurnId: null, carriedContent: null, version: randomUUID() };
      this.temporary.set(session.id, { session, turns: [], controller: new AbortController(), requests: new Map() });
      return session;
    }
    if (body.sourceTurnId !== undefined || body.sourceSessionId !== undefined || body.carriedContent !== undefined) {
      const { sourceTurnId, sourceSessionId, carriedContent } = body;
      if (kind !== 'side' || typeof sourceTurnId !== 'string' || typeof sourceSessionId !== 'string' || typeof carriedContent !== 'string') throw new AppError('invalid_fork_source');
      return this.store.atomic(() => {
        const source = this.store.turn(sourceTurnId);
        if (hiddenConnectorSessions(this.store).has(source.sessionId)) {
          assertConnectorSessionVisible(hiddenConnectorSessions(this.store, actor), source.sessionId);
          throw new AppError('connector_fork_unavailable', 409);
        }
        if (source.sessionId !== sourceSessionId || !carriedContent.trim() || carriedContent.length > 16_384
          || ![source.message, source.reply ?? ''].some((text) => text.includes(carriedContent))) throw new AppError('invalid_fork_source');
        const content = this.store.life.sanitize(this.redact(carriedContent));
        return this.sessionRecord(this.store.createSession({ kind: 'side', ...(title ? { title } : {}), sourceSessionId: source.sessionId, sourceTurnId: source.id, carriedContent: content }));
      });
    }
    return this.store.atomic(() => this.sessionRecord(this.store.createSession({ ...(kind ? { kind: kind as 'main' | 'side' } : {}), ...(title ? { title } : {}) })));
  }
  sessionRecord(session: SessionRecord): SessionRecord {
    return { ...session, carriedContent: this.store.life.conversationExcerpt(session) };
  }
  sessions(todos?: readonly Todo[], hidden?: ReadonlySet<string>) {
    const sessions = this.store.sessions().filter((session) => !hidden?.has(session.id));
    return this.sessionSummaries(sessions, todos);
  }

  sessionSummaries<T extends SessionRecord>(sessions: readonly T[], todos?: readonly Todo[]) {
    if (!sessions.length) return [];
    const open = new Map<string, number>();
    for (const todo of todos ?? this.store.life.todos()) {
      if (todo.status === 'open') open.set(todo.sessionId, (open.get(todo.sessionId) ?? 0) + 1);
    }
    const active = this.store.activeTurnIds(sessions.map((row) => row.id));
    const excerpts = this.store.life.conversationExcerpts(sessions);
    return sessions.map((session) => ({ ...session, carriedContent: excerpts.get(session.id) ?? null,
      openTodoCount: open.get(session.id) ?? 0, activeTurnId: active.get(session.id) ?? null }));
  }

  get ordinaryEffortModel(): string | undefined { return this.host.ordinaryEffortModel; }

  // A project removed from the current worker configuration still owns its
  // persisted sessions. Its saved level belongs to a different catalog.
  ownsManagedRoute(sessionId: string): boolean {
    const db = this.store.db;
    const owners = [['harness_chats', 'session'], ['harness_project_tasks', 'session'],
      ['harness_workbench_forks', 'child'], ['harness_assistant_sides', 'session']] as const;
    return owners.some(([table, column]) =>
      db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table) !== undefined &&
      db.prepare(`SELECT 1 FROM ${table} WHERE ${column}=?`).get(sessionId) !== undefined);
  }

  private ordinaryRoute(sessionId: string): [string | undefined, OrdinaryEffort | undefined] {
    const managed = this.ownsManagedRoute(sessionId);
    const row = this.store.modelSelection(sessionId, { allowArchived: !managed });
    const model = row?.model ?? this.host.defaultModel;
    const level = row?.level ?? 'default';
    if ((this.ordinaryEffortModel || level !== 'default') && managed) throw new AppError('model_unavailable', 409);
    if (model && model === this.ordinaryEffortModel && (!row || row.provider === 'sonetto')) {
      if (level === 'default') return [model, 'off'];
      if (level === 'low' || level === 'high') return [model, level];
    }
    if (level !== 'default') throw new AppError('model_unavailable', 409);
    return [row?.model, undefined];
  }

  selectedModel(sessionId: string): string | undefined { return this.store.selectedModel(sessionId); }

  messageReceipt(sessionId: string, requestId: string) {
    const temporary = this.temporary.get(sessionId);
    const receipt = temporary ? temporary.requests.get(requestId) : this.store.messageRequest(sessionId, requestId);
    if (receipt?.turn === null) throw new AppError('message_request_gone', 410);
    return { requestId, turn: receipt?.turn ? this.publicTurn(receipt.turn) : null };
  }

  send(sessionId: string, message: unknown, requestId?: string, rawQuote?: unknown, rawAttachments: readonly string[] = [], rawImages?: unknown, connectorActor?: string) {
    if (this.stopping && requestId === undefined) throw new AppError('service_stopping', 503);
    if (typeof message !== 'string' || !message.trim() || Buffer.byteLength(message) > 16_384 || message.includes('\0')) throw new AppError('invalid_message');
    if (!Array.isArray(rawAttachments) || rawAttachments.length > 10 || rawAttachments.some((id) => typeof id !== 'string' ||
      !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)) || new Set(rawAttachments).size !== rawAttachments.length) {
      throw new AppError('invalid_attachments');
    }
    const attachments = [...rawAttachments];
    const temporary = this.temporary.get(sessionId);
    const requestedImages = rawImages !== undefined && !(Array.isArray(rawImages) && rawImages.length === 0);
    if (requestedImages && !this.imageInput) throw new AppError('images_disabled', 403);
    if (requestedImages && temporary) throw new AppError('images_unsupported');
    const images: ValidatedImage[] = rawImages === undefined ? [] : validateImages(rawImages);
    const quote = quoteReference(rawQuote);
    if (rawQuote !== undefined && !quote) throw new AppError('invalid_quote');
    // Empty file lists and empty image lists must keep fingerprints of already accepted requests stable.
    const fingerprintValue: unknown[] = attachments.length
      ? (quote ? [requestId, message, quote, attachments] : [requestId, message, attachments])
      : (quote ? [requestId, message, quote] : [requestId, message]);
    if (images.length) fingerprintValue.push(images.map((image) => ({ sha256: image.sha256, mimeType: image.mimeType, name: image.name })));
    const fingerprintInput = fingerprintValue;
    const request = requestId === undefined ? undefined : { id: requestId, fingerprint: hashBytes(JSON.stringify(fingerprintInput)) };
    const binding = temporary ? undefined : connectorBinding(this.store, sessionId);
    if (binding) {
      if (connectorActor !== binding.owner) throw new AppError('connector_owner_required', 403);
      if (!this.connector?.supports(binding)) throw new AppError('connector_unavailable', 503);
      if (quote || attachments.length || images.length) throw new AppError('connector_text_only', 422);
    }
    let route: [string | undefined, OrdinaryEffort | undefined] = [undefined, undefined];
    const admit = () => {
      if (request) {
        const receipt = temporary ? temporary.requests.get(request.id) : this.store.messageRequest(sessionId, request.id);
        if (receipt) {
          if (!receipt.turn) throw new AppError('message_request_gone', 410);
          if (receipt.fingerprint !== request.fingerprint) throw new AppError('message_request_conflict', 409);
          return { turn: receipt.turn, created: false };
        }
      }
      if (this.stopping) throw new AppError('service_stopping', 503);
      if (this.queued >= 32) throw new AppError('queue_full', 429);
      if (quote && !this.quoteText(sessionId, quote)) throw new AppError('quote_unavailable', 409);
      if (temporary) {
        if (attachments.length) throw new AppError('attachments_unavailable', 422);
        if (temporary.turns.some((row) => ['queued', 'running'].includes(row.status))) throw new AppError('session_busy', 409);
        if (temporary.turns.length >= 100) throw new AppError('temporary_limit', 429);
        const turn: TurnRecord = { id: randomUUID(), sessionId, message: this.redact(message), reply: null,
          status: 'queued', createdAt: Date.now(), updatedAt: Date.now(), ...(quote ? { quoteRef: JSON.stringify(quote) } : {}) };
        temporary.turns.push(turn);
        if (request) temporary.requests.set(request.id, { turn, fingerprint: request.fingerprint });
        return { turn, created: true };
      }
      if (this.hasForkReservation(sessionId) || new WakeBook(this.store, Date.now).chatReserved(sessionId)) throw new AppError('session_busy', 409);
      if (this.approvals(sessionId).some((approval) => approval.active && approval.presentation === 'blocking')) throw new AppError('approval_blocking', 409);
      route = binding ? [this.store.selectedModel(sessionId), undefined] : this.ordinaryRoute(sessionId);
      const turn = this.store.createTurn(sessionId, this.redact(message), request, quote);
      // Same transaction as the turn: a bad file id leaves no accepted message behind.
      for (const fileId of attachments) this.store.linkMessageAttachment(sessionId, turn.id, fileId);
      return { turn, created: true };
    };
    const { turn, created } = temporary ? admit() : this.store.atomic(admit);
    if (!created) return this.publicTurn(turn);
    this.queued++;
    this.tail = this.tail.then(async () => {
      if (this.stopping) return;
      if (temporary) {
        if (turn.status !== 'queued' || temporary.controller.signal.aborted) return;
        turn.status = 'running';
        const signal = temporary.controller.signal;
        const preview = { text: '', contextVersion: null };
        this.replyPreviews.set(turn.id, preview);
        try {
          const excerpt = quote ? this.quoteText(sessionId, quote) : null;
          if (quote && !excerpt) { turn.reply = QUOTE_UNAVAILABLE; turn.status = 'interrupted'; return; }
          const reply = await this.temporaryModel.reply(temporary.turns, signal, (text) => { preview.text = text; }, excerpt);
          if (!signal.aborted) { turn.reply = this.redact(reply); turn.status = 'completed'; }
        } catch { if (!signal.aborted) { turn.reply = '这轮临时聊天未能完成，请稍后再试。'; turn.status = 'failed'; } }
        finally { this.replyPreviews.delete(turn.id); turn.updatedAt = Date.now(); }
        return;
      }
      if (!['queued', 'running'].includes(this.store.turn(turn.id).status)) return;
      const excerpt = quote ? this.quoteText(sessionId, quote) : null;
      if (quote && !excerpt) { this.store.setTurn(turn.id, 'interrupted', QUOTE_UNAVAILABLE); return; }
      this.store.setTurn(turn.id, 'running');
      const memoryRevision = this.store.life.rememberRead(turn.id);
      this.logger.info('chat.started', { sessionId, turnId: turn.id });
      let connectorRun: ConnectorRun | undefined;
      let finishBrowser: (() => void) | undefined;
      try {
        const { runtimeId, version } = this.store.prepareConversationContext(sessionId);
        const session = this.store.session(sessionId);
        const pilot = binding ? this.connector : undefined;
        if (binding && pilot) connectorRun = pilot.begin(binding, runtimeId, turn.id, version);
        const preview = { text: '', contextVersion: version,
          ...(connectorRun ? { connectorCurrent: connectorRun.current } : {}) };
        this.replyPreviews.set(turn.id, preview);
        const events = new DshChatEvents();
        let receivedLivePreview = false;
        let recordedAttachments = images.length === 0;
        // A link added between admission and execution is still visible to this turn.
        const attachments = this.store.messageAttachmentsForTurn(turn.id);
        if (!binding && connectorActor && session.kind === 'main' && !quote && !attachments.length && !images.length && turn.message.trim() === BROWSER_VERIFY_COMMAND) {
          finishBrowser = this.browserModel?.begin({ owner: connectorActor, sessionId, turnId: turn.id, runtimeId, contextVersion: version });
        }
        const text = withAttachmentContext(withQuoteContext(turn.message, excerpt), attachments);
        // Text, including the phone file manifest, stays ahead of newly admitted images.
        const input: RunInput = images.length ? [
          { type: 'text', text },
          ...images.map((image) => ({ type: 'image' as const, data: image.data, mimeType: image.mimeType, name: image.name })),
        ] : text;
        const result = await (pilot?.host ?? this.host).run(sessionId, input, Boolean(session.hasHistory), (value) => {
          if (this.replyPreviews.get(turn.id) !== preview || this.stopping) return;
          const raw = dshSessionEvent(value, sessionId);
          if (!recordedAttachments && raw !== undefined) {
            try {
              const admitted = admittedImages(raw);
              if (admitted?.length === images.length) {
                this.store.recordTurnAttachments(turn.id, admitted);
                recordedAttachments = true;
              }
            } catch { this.logger.error('chat.attachment_metadata_failed'); }
          }
          const event = events.accept(raw);
          if (event?.kind === 'admitted' || event?.kind === 'start') this.store.markHistory(sessionId);
          if (connectorRun && !connectorRun.current()) return;
          if (event?.kind === 'tool' || event?.kind === 'command') this.toolActivity.set(turn.id, (this.toolActivity.get(turn.id) ?? 0) + 1);
          if (!receivedLivePreview && event?.kind === 'assistant' && !event.interrupted && event.text) {
            // Without the private bridge, the SDK can still expose the most recent committed step.
            preview.text = event.text.slice(0, MAX_REPLY_PREVIEW_LENGTH);
          }
          if (event?.kind === 'command') {
            const key = `${sessionId}:${callKey(event.callId)}`;
            if (this.previews.has(key)) return;
            try {
              const args = parseCommandArgs(JSON.parse(event.args));
              this.previews.set(key, { ...args, command: this.redact(args.command) });
            } catch { /* Invalid arguments never become an approvable operation. */ }
          }
          // The durable turn result takes over after the SDK's idle boundary. A pending draft cannot survive an end event.
          if (event?.kind === 'end' && event.reason !== 'completed') preview.text = '';
        }, runtimeId, { turnId: turn.id, update(text) { receivedLivePreview = true; preview.text = text; } }, ...route);
        this.store.atomic(() => {
          if (this.store.turn(turn.id).status !== 'running') return;
          const outcome = result.sessionId === runtimeId || result.sessionId === sessionId
            ? dshChatOutcome(result) : { status: 'interrupted' as const, reason: undefined, text: '' };
          if (outcome.reason) this.store.markHistory(sessionId);
          let authorizationCurrent = connectorRun?.current() ?? true, memoryCurrent = true;
          try { this.store.permissions.assertTurn(turn.id); } catch { authorizationCurrent = false; }
          try { this.store.life.assertCurrent(turn.id); } catch { memoryCurrent = false; }
          const currentRevision = this.store.life.revision();
          const contextChanged = version !== this.store.life.contextVersion();
          const publishContext = authorizationCurrent && memoryCurrent && !contextChanged;
          const contextRejected = !authorizationCurrent || !memoryCurrent || (contextChanged && currentRevision === memoryRevision);
          const status = contextRejected && outcome.status === 'completed' ? 'interrupted' : outcome.status;
          const partial = outcome.status !== 'completed' && publishContext ? this.store.life.protectedPreviewText(outcome.text) : '';
          let reply = outcome.status === 'completed' ? outcome.text
            : outcome.status === 'cancelled' ? replyWithNotice(partial, CANCELLED_REPLY)
            : outcome.status === 'interrupted' ? replyWithNotice(partial, INTERRUPTED_REPLY)
            : outcome.reason === 'max-tokens' ? replyWithNotice(partial, '本轮达到输出长度上限，以上是已生成的部分。')
            : '本轮未能完成，请核对操作记录后再继续。';
          if (!authorizationCurrent) reply = '授权已更新，工作已暂停，未发布旧授权下的结果。请核对权限和在途操作后再继续。';
          else if (!memoryCurrent) reply = `记忆已更新，这轮旧结果没有发布。当前记忆：${this.store.life.memories().map((row) => `${row.key}：${row.value}`).join('；') || '没有有效的长期记忆'}。可以在当前对话继续。`;
          else if (contextChanged && currentRevision === memoryRevision) reply = '聊天资料已更新，这轮旧结果没有发布。可以在当前对话继续。';
          if (status === 'interrupted' || status === 'cancelled') this.store.interruptOperations(turn.id);
          this.store.setTurn(turn.id, status, this.store.life.sanitize(this.redact(reply)));
          // Persist the route the runtime logged, not the caller's selection.
          const route = dshRequestRoute(result);
          if (route) this.store.recordTurnRoute(turn.id, route.provider, route.model);
          if (outcome.text && publishContext) {
            this.store.db.prepare('INSERT OR REPLACE INTO turn_contexts VALUES(?,?)').run(turn.id, version);
          }
          const boundary = status === 'completed' && publishContext && result.sessionId === runtimeId ? dshTurnBoundary(result) : undefined;
          if (boundary) this.store.db.prepare('INSERT INTO turn_dsh_boundaries VALUES(?,?,?,?,?,?,?,?)').run(
            turn.id, runtimeId, version, boundary.messageId, boundary.admissionSeq, boundary.startSeq, boundary.userSeq, boundary.endSeq);
        });
      } catch {
        if (!binding || this.store.turn(turn.id).status === 'running') {
          this.store.interruptOperations(turn.id);
          this.store.setTurn(turn.id, 'interrupted', INTERRUPTED_REPLY);
        }
      } finally {
        finishBrowser?.();
        connectorRun?.finish();
        this.replyPreviews.delete(turn.id);
        this.toolActivity.delete(turn.id);
        for (const key of this.previews.keys()) if (key.startsWith(`${sessionId}:`)) this.previews.delete(key);
        this.logger.info('chat.settled', { sessionId, turnId: turn.id });
      }
    }).catch(() => { this.logger.error('chat.state_failed'); }).finally(() => { this.queued--; });
    return this.publicTurn(turn);
  }

  private quoteText(sessionId: string, source: QuoteReference): string | null {
    const temporary = this.temporary.get(sessionId);
    if (!temporary) return this.store.atomic(() => {
      const own = this.store.life.quoteText(sessionId, source);
      if (own || source.kind !== 'turn') return own;
      try {
        const parent = inheritedTurnSession(this.store, sessionId, source.id);
        return parent ? this.store.life.quoteText(parent, source) : null;
      } catch (error) {
        if (error instanceof AppError && error.code === 'branch_context_unavailable') return null;
        throw error;
      }
    });
    if (source.kind !== 'turn') return null;
    const turn = temporary.turns.find((row) => row.id === source.id && row.status === 'completed');
    return turn?.reply ? quoteReplyPart(turn.reply, source.part) : null;
  }

  private publicTurn(turn: TurnRecord, knownRequestId?: string | null): PublicTurn {
    const { quoteRef, replyReactionJson, ...content } = turn;
    const source = storedQuote(quoteRef);
    const requestId = knownRequestId === undefined && !this.temporary.has(turn.sessionId)
      ? (this.store.db.prepare('SELECT requestId FROM message_requests WHERE sessionId=? AND turnId=?').get(turn.sessionId, turn.id) as { requestId: string } | undefined)?.requestId
      : knownRequestId;
    const imageAttachments = this.temporary.has(turn.sessionId) ? [] : this.store.turnAttachments(turn.id);
    return { ...content, replyReactions: parseReplyReaction(replyReactionJson), ...(requestId ? { requestId } : {}),
      ...(source ? { quote: { source, text: this.quoteText(turn.sessionId, source) } } : {}),
      ...(imageAttachments.length ? { attachments: imageAttachments } : {}) };
  }

  setReplyReaction(sessionId: string, body: Record<string, unknown>) {
    if (Object.keys(body).some(key => !['turnId', 'part', 'reaction'].includes(key)) || typeof body.turnId !== 'string' ||
      typeof body.reaction !== 'string' || !REPLY_REACTIONS.includes(body.reaction)) throw new AppError('invalid_reaction');
    const part = body.part === undefined ? 0 : body.part;
    if (typeof part !== 'number' || !Number.isSafeInteger(part) || part < 0) throw new AppError('invalid_reaction');
    const turnId = body.turnId, reaction = body.reaction;
    return this.store.atomic(() => {
      const session = this.store.session(sessionId), turn = this.store.turn(turnId);
      if (turn.sessionId !== session.id) throw new AppError('turn_not_found', 404);
      const annotation = this.store.db.prepare('SELECT deletedAt FROM turn_annotations WHERE turnId=?').get(turn.id) as { deletedAt: number | null } | undefined;
      if (annotation?.deletedAt != null) throw new AppError('turn_not_found', 404);
      const context = this.store.db.prepare('SELECT version FROM turn_contexts WHERE turnId=?').get(turn.id) as { version: string } | undefined;
      const reply = this.store.life.retainedTurnText(turn, undefined, this.store.life.replyFilter()(context?.version)).reply;
      if (['queued', 'running'].includes(turn.status) || !reply || !turn.reply) throw new AppError('reaction_target_unavailable', 409);
      const count = reply.includes('```') ? 1 : reply.split(/(?:\r?\n){2,}/u).filter(value => value.trim()).length;
      if (part > count) throw new AppError('invalid_reaction');
      this.store.db.prepare('UPDATE turns SET replyReactionJson=? WHERE id=?').run(JSON.stringify({ part, reaction }), turn.id);
      this.store.touchTurn(turn.id);
      return { turnId: turn.id, part, reaction };
    });
  }

  private streamingReply(turn: TurnRecord, annotation?: TurnAnnotation): { streamingReply?: string } {
    const preview = this.replyPreviews.get(turn.id);
    if (this.stopping || turn.status !== 'running' || annotation || !preview?.text) return {};
    try {
      if (preview.connectorCurrent && !preview.connectorCurrent()) return {};
      if (preview.contextVersion !== null) {
        this.store.permissions.assertTurn(turn.id);
        this.store.life.assertCurrent(turn.id);
        if (preview.contextVersion !== this.store.life.contextVersion()) return {};
      }
      const text = this.store.life.protectedPreviewText(preview.text);
      return text ? { streamingReply: text } : {};
    } catch { return {}; }
  }

  toolActivitySeq(id: string): number { return this.toolActivity.get(id) ?? 0; }

  turn(id: string, includePhone = true) {
    for (const entry of this.temporary.values()) {
      const turn = entry.turns.find((row) => row.id === id);
      if (turn) return { ...this.publicTurn(turn), ...this.streamingReply(turn), messageVersion: '', editedAt: null, deletedAt: null,
        position: 0, approvals: [], operations: [], sample: undefined };
    }
    const turn = this.store.turn(id);
    const approvals = this.approvals(turn.sessionId, includePhone).filter((row) => row.turnId === turn.id);
    const annotation = this.store.db.prepare('SELECT version,editedAt,deletedAt FROM turn_annotations WHERE turnId=?').get(id) as TurnAnnotation | undefined;
    const position = (this.store.db.prepare('SELECT CAST(rowid AS TEXT) AS position FROM turns WHERE id=?').get(id) as { position: string }).position;
    return { ...projectTurn(this.publicTurn(turn), position, annotation, approvals, this.projectOperations(this.store.operations(id)), houyutingForTurn(this.store, turn.sessionId, id)),
      ...this.streamingReply(turn, annotation) };
  }
  session(id: string, includePhone = true) {
    const temporary = this.temporary.get(id);
    if (temporary) return { ...temporary.session, turns: temporary.turns.map((row) => this.turn(row.id)), historyBefore: null };
    const turns = this.store.turns(id);
    const recent = turns.map((turn) => this.turn(turn.id, includePhone));
    const first = recent[0];
    const hasOlder = recent.length === 100 && first && this.store.db.prepare(`SELECT 1 FROM turns WHERE sessionId=? AND rowid<?
      AND id NOT IN (SELECT turnId FROM turn_annotations WHERE deletedAt IS NOT NULL)
      AND NOT EXISTS (SELECT 1 FROM turn_supersessions WHERE source=turns.id)
      AND NOT EXISTS (SELECT 1 FROM workspace_rewind_requests WHERE job=turns.id) LIMIT 1`).get(id, BigInt(first.position));
    const session = this.sessionRecord(this.store.session(id));
    const hasInheritedHistory = Boolean(this.store.db.prepare('SELECT 1 FROM conversation_branches WHERE sessionId=?').get(id));
    return { ...session, turns: recent, historyBefore: hasOlder ? String(first.position) : null, hasInheritedHistory };
  }
  /** Read persisted turns for the projected session in the enclosing sync transaction after expiry. */
  syncSession(session: SessionRecord, changedIds: readonly string[], limit = 100, includePhone = true) {
    const { turns, before, changedTurns } = this.readTurnWindow(session.id, changedIds, limit, undefined, includePhone);
    const hasInheritedHistory = Boolean(this.store.db.prepare('SELECT 1 FROM conversation_branches WHERE sessionId=?').get(session.id));
    return { changedTurns, session: { ...session, turns, historyBefore: before, hasInheritedHistory } };
  }
  historyPage(sessionId: string, before: bigint, limit: number, includePhone = true) {
    return this.store.atomic(() => {
      this.store.session(sessionId);
      this.store.expire();
      const { turns, before: next } = this.readTurnWindow(sessionId, [], limit, before, includePhone);
      return { turns, before: next };
    });
  }
  private readTurnWindow(sessionId: string, changedIds: readonly string[], limit: number, before?: bigint, includePhone = true) {
    const rows = this.store.syncTurnRows(sessionId, changedIds, limit, before);
    const window = rows.filter((row) => row.recent);
    const recent = window.slice(0, limit).reverse();
    const byId = new Map(rows.map((row) => [row.id, row]));
    const ids = [...new Set([...changedIds, ...recent.map((row) => row.id)])].filter((id) => byId.has(id));
    const operations = new Map<string, OperationRecord>(), operationsByTurn = new Map<string, OperationRecord[]>();
    const approvalsByTurn = new Map<string, OrdinaryApproval[]>();
    if (ids.length) {
      for (const op of this.store.syncOperations(ids)) {
        operations.set(op.id, op);
        appendByTurn(operationsByTurn, op.turnId, op);
      }
      for (const row of this.store.syncPending(sessionId, ids)) {
        const op = operations.get(row.operationId)!;
        if (!includePhone && op.risk === PHONE_APPROVAL_RISK) continue;
        const approval = this.ordinaryApproval(row, op);
        if (approval) appendByTurn(approvalsByTurn, approval.turnId, approval);
      }
    }
    const samples = ids.length ? houyutingForSyncTurns(this.store, sessionId, ids, operations) : undefined;
    const visibleOperations = new Map([...operationsByTurn].map(([id, rows]) => [id, this.projectOperations(rows)]));
    const projected = new Map(ids.map((id) => {
      const { position, recent: _recent, annotationVersion, editedAt, deletedAt, receiptRequestId, ...turn } = byId.get(id)!;
      // Only the raw turns columns contribute to the original edit version.
      const annotation = annotationVersion === null ? undefined : { version: annotationVersion, editedAt, deletedAt };
      return [id, { ...projectTurn(this.publicTurn(turn, receiptRequestId), position, annotation, approvalsByTurn.get(id) ?? [], visibleOperations.get(id) ?? [], samples?.get(id)),
        ...this.streamingReply(turn, annotation) }];
    }));
    const changedTurns = changedIds.map((id) => {
      const turn = projected.get(id);
      return turn ? { id, deleted: false as const, turn } : { id, deleted: true as const };
    });
    return { changedTurns, turns: recent.map((row) => projected.get(row.id)!),
      before: window.length > limit ? recent[0]!.position : null };
  }
  async cancelTurn(id: string): Promise<void> {
    const turn = this.turn(id);
    const temporary = this.temporary.get(turn.sessionId);
    if (temporary) {
      temporary.controller.abort();
      for (const row of temporary.turns) if (['queued', 'running'].includes(row.status)) {
        row.reply = replyWithNotice(this.streamingReply(row).streamingReply, '临时聊天已停止。');
        row.status = 'cancelled';
        this.replyPreviews.delete(row.id);
      }
      temporary.controller = new AbortController();
      return;
    }
    if (!['queued', 'running', 'waiting_approval'].includes(turn.status)) return;
    const text = turn.streamingReply;
    const version = this.replyPreviews.get(id)?.contextVersion;
    this.replyPreviews.delete(id);
    this.store.atomic(() => {
      this.store.cancelTurn(id, replyWithNotice(text, CANCELLED_REPLY));
      if (text?.trim() && version) this.store.db.prepare('INSERT OR REPLACE INTO turn_contexts VALUES(?,?)').run(id, version);
    });
    if (turn.status !== 'queued') {
      this.browserModel?.cancel(id);
      if (connectorBinding(this.store, turn.sessionId)) this.connector?.cancel(id);
      else await this.host.close();
    }
  }
  async deleteSession(id: string, body: Record<string, unknown>): Promise<void> {
    const temporary = this.temporary.get(id);
    if (temporary) { temporary.controller.abort(); this.temporary.delete(id); return; }
    if (Object.keys(body).some((key) => !['version', 'decision'].includes(key)) || typeof body.version !== 'string') throw new AppError('invalid_deletion');
    const plan = this.store.life.deletionPlan(id);
    const connector = connectorBinding(this.store, id);
    this.store.life.deleteSession(id, body.version, body.decision);
    const running = plan.turns.find((turn) => turn.status === 'running');
    if (running) {
      this.browserModel?.cancel(running.id);
      if (connector) this.connector?.cancel(running.id);
      else await this.host.close();
    }
  }
  approvals(sessionId?: string, includePhone = true) {
    return this.store.pending(sessionId).flatMap((row) => {
      const operation = this.store.operation(row.operationId);
      if (!this.approvalSource(operation)) return [];
      if (!includePhone && operation.risk === PHONE_APPROVAL_RISK) return [];
      const approval = this.ordinaryApproval(row, operation, sessionId ?? row.sessionId);
      return approval?.active ? [approval] : [];
    });
  }
  private approvalSource(operation: OperationRecord): boolean {
    return Boolean(this.store.db.prepare(`SELECT 1 FROM turns t JOIN sessions s ON s.id=t.sessionId
      LEFT JOIN turn_annotations a ON a.turnId=t.id
      WHERE t.id=? AND t.sessionId=? AND s.deletedAt IS NULL AND a.deletedAt IS NULL AND a.editedAt IS NULL`).get(operation.turnId, operation.sessionId));
  }
  private projectOperations(rows: readonly OperationRecord[]) {
    if (!rows.length) return [];
    const commands = Boolean(this.store.permissions.get('command:workspace').granted);
    const development = Boolean(this.store.permissions.get('development:local').granted);
    return rows.map((row) => projectOperation(row, row.risk === HOUYUTING_RISK ? development : row.risk === PHONE_APPROVAL_RISK || commands));
  }
  private ordinaryApproval(row: ApprovalRecord, op: OperationRecord, currentThread = row.sessionId) {
    if (op.risk === HOUYUTING_RISK) return undefined;
    if (op.risk === PHONE_APPROVAL_RISK) {
      const preview = row.status === 'pending' && this.store.phoneApprovalCurrent(op) ? this.phoneApprovals?.preview(op.id) : undefined;
      const active = Boolean(preview);
      const attention = { origin: 'local_hitl', attentionMode: 'foreground', threadId: op.sessionId } as const satisfies ApprovalAttention;
      const text = preview ? describePhoneApproval(preview) : undefined;
      return { ...row, ...attention, presentation: classifyApprovalPresentation(attention, currentThread), active,
        turnId: op.turnId, risk: op.risk, kind: 'phone_approval' as const,
        target: text?.target ?? (row.status === 'pending' ? '手机操作已失效' : '手机操作请求'),
        consequence: text?.consequence ?? '只执行这一次操作；设备或画面变化后需要重新确认。',
        explanation: text?.consequence ?? '只执行这一次操作；设备或画面变化后需要重新确认。',
        command: null, workdir: null, canApprove: active, canDeny: active };
    }
    const active = row.status === 'pending' && this.store.commandApprovalCurrent(op);
    const preview = active ? this.previews.get(`${op.sessionId}:${op.callKey}`) : undefined;
    const attention = { origin: 'local_hitl', attentionMode: 'foreground', threadId: op.sessionId } as const satisfies ApprovalAttention;
    return { ...row, ...attention, presentation: classifyApprovalPresentation(attention, currentThread), active,
      turnId: op.turnId, risk: op.risk, explanation: RISK_TEXT[op.risk as Risk], command: preview?.command ?? null,
      workdir: preview?.workdir ?? '.', canApprove: Boolean(preview), canDeny: active };
  }
  pendingApprovals(currentThread: string, includePhone = true) {
    return this.store.pending(undefined, false).flatMap((row) => {
      const op = this.store.operation(row.operationId);
      if (!this.approvalSource(op)) return [];
      if (!includePhone && op.risk === PHONE_APPROVAL_RISK) return [];
      const approval = op.risk === HOUYUTING_RISK
        ? houyutingForTurn(this.store, op.sessionId, op.turnId)?.approval
        : this.ordinaryApproval(row, op, currentThread);
      return approval && (approval.canApprove || approval.canDeny) ? [approval] : [];
    });
  }
  approvalDetail(id: string, sessionId: string, turnId: string) {
    return this.store.atomic(() => {
      const row = this.store.approval(id), op = this.store.operation(row.operationId);
      if (row.sessionId !== sessionId || op.sessionId !== sessionId || op.turnId !== turnId || !this.approvalSource(op)) throw new AppError('approval_not_found', 404);
      const sample = op.risk === HOUYUTING_RISK ? houyutingForTurn(this.store, sessionId, turnId) : undefined;
      const approval = op.risk === HOUYUTING_RISK ? sample?.approval : this.ordinaryApproval(row, op, sessionId);
      if (approval?.id !== id) throw new AppError('approval_not_found', 404);
      return { approval, operation: this.projectOperations([op])[0], ...(sample ? { sample } : {}) };
    });
  }
  decide(id: string, body: Record<string, unknown>, actor = 'local-owner'): ApprovalRecord {
    const { sessionId, version, decision } = body;
    if (Object.keys(body).some((key) => !['sessionId', 'version', 'decision'].includes(key))
      || typeof sessionId !== 'string' || typeof version !== 'string' || (decision !== 'approve' && decision !== 'deny')) throw new AppError('invalid_decision');
    this.store.expire();
    return this.store.atomic(() => {
      const row = this.store.approval(id), op = this.store.operation(row.operationId);
      if (row.sessionId !== sessionId || op.sessionId !== sessionId || !this.approvalSource(op)) throw new AppError('approval_not_found', 404);
      const phone = op.risk === PHONE_APPROVAL_RISK;
      if (row.version !== version || row.status !== 'pending' || !(phone ? this.store.phoneApprovalCurrent(op) : this.store.commandApprovalCurrent(op))) throw new AppError('approval_stale', 409);
      if (decision === 'approve' && !(phone ? this.phoneApprovals?.preview(op.id) : this.previews.has(`${op.sessionId}:${op.callKey}`))) throw new AppError('approval_preview_unavailable', 409);
      return this.store.decide(id, sessionId, version, decision, actor);
    });
  }
  /** Read the authoritative decision after an uncertain write; never re-decides. */
  reconcileApproval(id: string, body: Record<string, unknown>, actor = 'local-owner') {
    const { sessionId, turnId, version } = body;
    if (Object.keys(body).some((key) => !['sessionId', 'turnId', 'version'].includes(key))
      || typeof sessionId !== 'string' || typeof turnId !== 'string' || typeof version !== 'string') throw new AppError('invalid_decision');
    return this.store.atomic(() => {
      const row = this.store.approval(id), op = this.store.operation(row.operationId);
      if (row.sessionId !== sessionId || op.sessionId !== sessionId || op.turnId !== turnId || !this.approvalSource(op)) throw new AppError('approval_not_found', 404);
      if (row.version !== version) throw new AppError('approval_stale', 409);
      this.store.recordApprovalReconcile(row, actor);
      const approval = this.ordinaryApproval(row, op, sessionId);
      return { approval: approval ?? { ...row, turnId: op.turnId, risk: op.risk },
        ...(op.risk === PHONE_APPROVAL_RISK ? { operation: this.projectOperations([op])[0] } : {}) };
    });
  }
  async settled(): Promise<void> { await this.tail; }
  async close(): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;
    this.browserModel?.cancel();
    await this.host.close();
    for (const entry of this.temporary.values()) entry.controller.abort();
    await this.temporaryModel.close();
    await this.tail;
    this.store.recover();
    this.previews.clear();
    this.replyPreviews.clear();
    this.temporary.clear();
  }
}
