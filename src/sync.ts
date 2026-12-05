import { randomUUID } from 'node:crypto';
import { inheritedHistory } from './branch-history-view.js';
import type { ConversationService } from './conversation.js';
import type { StateStore } from './state.js';
import { AppError } from './errors.js';
import { strictFields } from './timetable-import.js';
import { shortText } from './life-state.js';
import { hashBytes } from './safe-archive.js';
import type { ProjectHarnessChat } from './project-harness-chat.js';
import type { BrowserTakeoverService } from './browser-takeover.js';
import { assertConnectorSessionVisible, hiddenConnectorSessions } from './connectors/session-binding.js';

const LEGACY_WINDOW_SIZE = 100;
const LEGACY_REPLAY_LIMIT = 1000;
const LEGACY_MAX_CURSOR_GAP = 10_000n;
// Reference JarvisProtocol.java:2558 requests 500 replay events per session.
const SESSION_REPLAY_LIMIT = 500;
const MAX_SAFE_SEQUENCE = BigInt(Number.MAX_SAFE_INTEGER);
const CURSOR_PATTERN = /^([0-9a-f-]{36}):(\d{1,19})(:.*)?$/;

type SyncChange = { seq: bigint; entity: string; entityId: string; sessionId: string | null; action: string };

export class SyncService {
  constructor(readonly store: StateStore, readonly chat: ConversationService, private readonly now = Date.now) {}
  editTurn(id: string, raw: unknown, remove = false) {
    const value = strictFields(raw, remove ? ['version', 'decision'] : ['version', 'message']);
    return this.store.atomic(() => {
      const row = this.chat.turn(id);
      if (!row.messageVersion || row.messageVersion !== value.version || ['queued', 'running', 'waiting_approval'].includes(row.status) || row.deletedAt !== null) throw new AppError('message_stale', 409);
      if (remove && value.decision !== 'delete_message') throw new AppError('explicit_deletion_required', 409);
      const message = remove ? '[已删除的消息]' : this.store.life.protectedText(shortText(value.message, 16_384));
      this.store.db.prepare("UPDATE turns SET message=?,reply=NULL,replyReactionJson=NULL,status='interrupted',updatedAt=? WHERE id=?").run(message, this.now(), id);
      const version = randomUUID();
      this.store.db.prepare('INSERT INTO turn_annotations VALUES(?,?,?,?) ON CONFLICT(turnId) DO UPDATE SET version=excluded.version,editedAt=excluded.editedAt,deletedAt=excluded.deletedAt').run(id, version, remove ? null : this.now(), remove ? this.now() : null);
      // A client may already have the quoting message in an older page.
      this.store.db.prepare(`INSERT INTO sync_changes(entity,entityId,sessionId,action)
        SELECT 'turns',t.id,t.sessionId,'upsert' FROM turns t LEFT JOIN turn_annotations a ON a.turnId=t.id
        WHERE t.sessionId=? AND a.deletedAt IS NULL AND CASE WHEN json_valid(t.quoteRef)
          THEN json_extract(t.quoteRef,'$.kind')='turn' AND json_extract(t.quoteRef,'$.id')=? END`).run(row.sessionId, id);
      return { id, deleted: remove, version, message: remove ? '这条消息及其附件入口已移除，重连后会同步到其他页面。长期记忆可单独管理。' : '消息已更正。旧回复已收起，没有自动重新执行工作。' };
    });
  }
  read(sessionId: string, cursor: string | null, windowSize?: number, projectChat?: ProjectHarnessChat, includePhone = true, actor?: string, displayReasoning = false,
    browsers?: Pick<BrowserTakeoverService, 'ownerHandoff'>) {
    return this.store.atomic(() => {
      const hidden = hiddenConnectorSessions(this.store, actor);
      assertConnectorSessionVisible(hidden, sessionId);
      const record = this.store.session(sessionId);
      this.store.expire();
      const epoch = (this.store.db.prepare('SELECT epoch FROM sync_meta WHERE singleton=1').get() as { epoch: string }).epoch;
      const scoped = windowSize !== undefined;
      // The position for loading earlier turns stays independent of this replay watermark.
      const hiddenIds = hidden.size ? JSON.stringify([...hidden].sort()) : undefined;
      const scope = (scoped ? `:${encodeURIComponent(record.id)}` : '') + (hiddenIds ? `:visibility-${hashBytes(hiddenIds)}` : '');
      // Filter before the legacy watermark and replay limit. Scoped reads already select a visible session.
      const visible = !scoped && hiddenIds ? ' AND NOT EXISTS (SELECT 1 FROM json_each(?) WHERE value=sync_changes.sessionId)' : '';
      const visibilityArgs = visible ? [hiddenIds!] : [];
      const highQuery = this.store.db.prepare(`SELECT COALESCE(MAX(seq),0) AS n FROM sync_changes WHERE ${scoped ? 'sessionId=?' : '1'}${visible}`);
      highQuery.setReadBigInts(true);
      const { n: high } = highQuery.get(...(scoped ? [sessionId] : visibilityArgs)) as { n: bigint };
      const match = cursor === null ? null : CURSOR_PATTERN.exec(cursor);
      const seq = match ? BigInt(match[2]!) : -1n;
      const reset = !match || match[1] !== epoch || (match[3] ?? '') !== scope || seq > high || (!scoped && high - seq > LEGACY_MAX_CURSOR_GAP);
      const replayLimit = scoped ? SESSION_REPLAY_LIMIT : LEGACY_REPLAY_LIMIT;
      let replay: SyncChange[] = [];
      if (!reset) {
        const query = this.store.db.prepare(scoped
          ? 'SELECT * FROM sync_changes WHERE seq>? AND sessionId=? ORDER BY seq LIMIT ?'
          : `SELECT * FROM sync_changes WHERE seq>? AND (sessionId=? OR entity='sessions')${visible} ORDER BY seq LIMIT ?`);
        query.setReadBigInts(true);
        replay = query.all(seq, sessionId, ...visibilityArgs, replayLimit + 1) as SyncChange[];
      }
      const resetSnapshot = reset || replay.length > replayLimit;
      const changes = resetSnapshot ? [] : replay.map(({ seq, ...change }) => ({
        seq: seq <= MAX_SAFE_SEQUENCE ? Number(seq) : String(seq), ...change,
      }));
      // The recent window and explicit changes also cover edits/deletions outside the window.
      const ids = [...new Set(changes.filter((row) => row.entity === 'turns').map((row) => row.entityId))];
      const todos = this.store.life.todos().filter((todo) => !hidden.has(todo.sessionId));
      const sessions = this.chat.sessions(todos, hidden);
      const summary = sessions.find((row) => row.id === sessionId);
      const current = summary ? { ...record, carriedContent: summary.carriedContent } : this.chat.sessionRecord(record);
      const { session, changedTurns } = this.chat.syncSession(current, ids, windowSize ?? LEGACY_WINDOW_SIZE, includePhone);
      const assistantProgress = scoped && actor ? projectChat?.assistantProgress(sessionId) : undefined;
      const assistantDisplayReasoning = scoped && actor && displayReasoning ? projectChat?.assistantDisplayReasoning(sessionId) : undefined;
      const projectedSession = projectChat?.chatSession(session) ?? session;
      const completedDisplay = scoped && actor && displayReasoning
        ? projectChat?.completedDisplayReasoningWindow(sessionId,projectedSession.turns.filter(turn=>turn.status==='completed').map(turn=>turn.id))
        : undefined;
      const browserHandoff = scoped && actor && !record.archived ? browsers?.ownerHandoff(sessionId, { owner: actor, hidden }) : undefined;
      return { cursor: `${epoch}:${high}${scope}`, reset: resetSnapshot, changes,
        changedTurns:projectChat ? changedTurns.map(row=>row.deleted ? row : {...row,turn:projectChat.chatTurn(row.turn)}) : changedTurns,
        session:{...projectedSession,...(assistantProgress ? {assistantProgress} : {}),
          ...(assistantDisplayReasoning ? {assistantDisplayReasoning} : {}),
          ...completedDisplay}, todos,
        ...(browserHandoff ? { browserHandoff } : {}),
        sessions:projectChat ? sessions.map(row=>projectChat.chatSummary(row)) : sessions, proposals: this.store.life.proposals(sessionId),
        ...(scoped ? { pendingApprovals: [
          ...this.chat.pendingApprovals(sessionId, includePhone).filter((item) => !hidden.has(item.sessionId)),
          ...(projectChat?.pendingSkillApprovals(sessionId) ?? []),
        ] } : {}),
        memoryRevision: this.store.life.revision(), permissionRevision: this.store.permissions.revision(), syncedAt: this.now() };
    });
  }
  readForHttp(sessionId: string, cursor: string | null, optIn: string | string[] | undefined, windowSize?: number, projectChat?: ProjectHarnessChat, includePhone = true, actor?: string, displayReasoning = false,
    browsers?: Pick<BrowserTakeoverService, 'ownerHandoff'>) {
    const snapshot = this.read(sessionId, cursor, windowSize, projectChat, includePhone, actor, displayReasoning, browsers);
    if (typeof optIn !== 'string' || (optIn !== '1' && (optIn.length !== 67 || !/^v1\.[a-f0-9]{64}$/.test(optIn)))) return snapshot;

    const { cursor: current, session, todos, sessions, proposals, pendingApprovals, memoryRevision, permissionRevision, syncedAt, browserHandoff } = snapshot;
    const snapshotToken = 'v1.' + hashBytes(JSON.stringify({ cursor: current, session, todos, sessions, proposals, memoryRevision, permissionRevision,
      ...(windowSize === undefined ? {} : { windowSize, pendingApprovals }), includePhone, ...(browserHandoff ? { browserHandoff } : {}) }));
    // An omitted cursor starts a full read. An explicitly invalid cursor must still reset.
    if (optIn === snapshotToken && (cursor === null || (cursor === current && !snapshot.reset && !snapshot.changes.length))) {
      return { unchanged: true, snapshotToken, cursor: current, syncedAt };
    }
    return { ...snapshot, snapshotToken };
  }
  inheritedHistory(sessionId: string, before: string | null, limit = 50, revision: string | null = null, projectChat?: ProjectHarnessChat) {
    if (before !== null && (!/^[1-9]\d{0,18}$/.test(before) || BigInt(before) > 9_223_372_036_854_775_807n)) throw new AppError('invalid_history_cursor');
    if (revision !== null && !/^[a-f0-9]{64}$/.test(revision)) throw new AppError('invalid_history_cursor');
    if (before !== null && revision === null) throw new AppError('invalid_history_cursor');
    return this.store.atomic(() => {
      const page = inheritedHistory(this.store, sessionId, before === null ? undefined : BigInt(before), limit, revision ?? undefined);
      return projectChat ? { ...page, turns: page.turns.map(turn => projectChat.inheritedChatTurn(turn)) } : page;
    });
  }
  history(sessionId: string, before: unknown, limit = 50, projectChat?: ProjectHarnessChat, includePhone = true, displayReasoning = false) {
    if (typeof before !== 'string' || !/^[1-9]\d{0,18}$/.test(before)) throw new AppError('invalid_history_cursor');
    const position = BigInt(before);
    if (position > 9_223_372_036_854_775_807n) throw new AppError('invalid_history_cursor');
    return this.store.atomic(() => {
      const page=this.chat.historyPage(sessionId, position, limit, includePhone);
      if (!projectChat) return page;
      const turns=page.turns.map(row=>projectChat.chatTurn(row));
      const completedDisplay=displayReasoning && includePhone
        ? projectChat.completedDisplayReasoningWindow(sessionId,turns.filter(turn=>turn.status==='completed').map(turn=>turn.id))
        : undefined;
      return {...page,turns,...completedDisplay};
    });
  }
}
