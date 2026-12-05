import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, openSync, closeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { AppError } from './errors.js';
import type { MorningBriefing } from './briefing.js';
import { LifeState } from './life-state.js';
import { initializeCampus } from './campus-schema.js';
import { DeliveryState, SIMULATED_DEVICE } from './delivery.js';
import { initializeFollowup } from './followup-schema.js';
import { initializeDevelopment } from './development-schema.js';
import { initializePortability } from './portability-schema.js';
import { PermissionService } from './permissions.js';
import { initializeWake } from './wake.js';
import { HOUYUTING_RISK } from './development-sample.js';
import type { QuoteReference } from './chat-quote.js';

export interface SessionRecord {
  id: string; createdAt: number; hasHistory: number; kind: 'main' | 'side' | 'temporary'; title: string;
  archived: number; deletedAt: number | null; sourceSessionId: string | null; sourceTurnId: string | null;
  carriedContent: string | null; version: string;
}
export type TurnStatus = 'queued' | 'running' | 'completed' | 'failed' | 'interrupted' | 'cancelled';
export interface TurnRecord {
  id: string; sessionId: string; status: TurnStatus; message: string; reply: string | null;
  createdAt: number; updatedAt: number;
  quoteRef?: string | null;
  replyReactionJson?: string | null;
  /** Route the SDK actually requested, reconstructed from request/header events. */
  provider?: string | null;
  model?: string | null;
}
export interface MessageAttachmentRecord {
  id: string; sessionId: string; turnId: string; fileId: string; ordinal: number; createdAt: number;
  name: string; kind: string; version: string; size: number;
}
export interface TurnAnnotation {
  version: string; editedAt: number | null; deletedAt: number | null;
}
/** Durable metadata for one admitted input image; never contains base64 or the original file path. */
export interface TurnAttachmentRecord {
  turnId: string; ordinal: number; attachmentId: string; name: string; mediaType: string;
  width: number; height: number; bytes: number; createdAt: number;
}
interface SyncTurnRow extends TurnRecord {
  position: string; recent: number; annotationVersion: string | null; editedAt: number | null; deletedAt: number | null; receiptRequestId: string | null;
}
interface MessageRequest {
  turn: TurnRecord | null;
  fingerprint: string | null;
}
export type OperationStatus = 'checking' | 'waiting_approval' | 'running' | 'succeeded' | 'failed' | 'timed_out' | 'denied' | 'expired' | 'cancelled' | 'invalidated' | 'blocked' | 'unknown';
export interface OperationRecord {
  id: string; sessionId: string; turnId: string; callKey: string; risk: string;
  status: OperationStatus; createdAt: number; updatedAt: number;
}
export interface ApprovalRecord {
  id: string; operationId: string; sessionId: string; version: string;
  status: 'pending' | 'approved' | 'denied' | 'expired' | 'consumed' | 'cancelled';
  expiresAt: number; createdAt: number;
}

/** Shared only by the HTTP owner and its DSH plugin. No commands/output in audit tables. */
export class StateStore {
  /** Internal repositories share one transaction owner; never exposed over HTTP. */
  readonly db: DatabaseSync;
  readonly life: LifeState;
  readonly delivery: DeliveryState;
  readonly permissions: PermissionService;
  private inAtomic = false;
  constructor(readonly dataDir: string, private readonly now: () => number = Date.now) {
    const path = join(dataDir, 'control', 'state.sqlite');
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    closeSync(openSync(path, 'a', 0o600));
    chmodSync(path, 0o600);
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;');
    const version = this.one<{ user_version: number }>('PRAGMA user_version')!.user_version;
    if (![0, 1, 2, 3, 4, 5, 6, 7].includes(version)) { this.close(); throw new AppError('unsupported_state_version', 503); }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, createdAt INTEGER NOT NULL, hasHistory INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS turns (
        id TEXT PRIMARY KEY, sessionId TEXT NOT NULL REFERENCES sessions(id), status TEXT NOT NULL,
        message TEXT NOT NULL, reply TEXT, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS turns_session ON turns(sessionId, createdAt);
      CREATE INDEX IF NOT EXISTS turns_session_position ON turns(sessionId);
      CREATE UNIQUE INDEX IF NOT EXISTS turns_active ON turns(sessionId) WHERE status IN ('queued','running');
      CREATE TABLE IF NOT EXISTS connector_session_bindings (
        sessionId TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
        owner TEXT NOT NULL, connectionId TEXT NOT NULL, capability TEXT NOT NULL,
        version TEXT NOT NULL, state TEXT NOT NULL CHECK (state IN ('approved','revoked')), approvedPurpose TEXT
      );
      CREATE TABLE IF NOT EXISTS connector_openbao_grants (
        sessionId TEXT PRIMARY KEY, owner TEXT NOT NULL, connectionId TEXT NOT NULL,
        approvedVersion TEXT NOT NULL, revokedVersion TEXT, sourceId TEXT NOT NULL, trustId TEXT NOT NULL, secretRef TEXT NOT NULL,
        generation INTEGER NOT NULL, accountId TEXT NOT NULL, expiresAt INTEGER NOT NULL,
        credentialRevision INTEGER NOT NULL, credentialOperation TEXT NOT NULL,
        operationId TEXT, phase TEXT NOT NULL CHECK (phase IN ('approved','pending','armed','complete')),
        UNIQUE(sourceId,secretRef)
      );
      CREATE TABLE IF NOT EXISTS operations (
        id TEXT PRIMARY KEY, sessionId TEXT NOT NULL REFERENCES sessions(id), turnId TEXT NOT NULL REFERENCES turns(id),
        callKey TEXT NOT NULL, risk TEXT NOT NULL, status TEXT NOT NULL, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS approvals (
        id TEXT PRIMARY KEY, operationId TEXT NOT NULL UNIQUE REFERENCES operations(id), sessionId TEXT NOT NULL,
        version TEXT NOT NULL, status TEXT NOT NULL, expiresAt INTEGER NOT NULL, createdAt INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS operations_turn ON operations(turnId);
      CREATE INDEX IF NOT EXISTS approvals_pending_session ON approvals(sessionId) WHERE status='pending';
      CREATE INDEX IF NOT EXISTS approvals_expiring ON approvals(expiresAt) WHERE status IN ('pending','approved');
      CREATE TABLE IF NOT EXISTS audit (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, sessionId TEXT NOT NULL,
        operationId TEXT NOT NULL, event TEXT NOT NULL, risk TEXT NOT NULL, status TEXT NOT NULL,
        actor TEXT NOT NULL DEFAULT 'system');
      CREATE TABLE IF NOT EXISTS session_model_selections (
        sessionId TEXT PRIMARY KEY REFERENCES sessions(id), version TEXT NOT NULL,
        provider TEXT NOT NULL, model TEXT NOT NULL, level TEXT, updatedAt INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS morning_briefings (
        localDate TEXT PRIMARY KEY, id TEXT NOT NULL UNIQUE, generatedAt INTEGER NOT NULL, payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS turn_dsh_boundaries (
        turnId TEXT PRIMARY KEY REFERENCES turns(id), runtimeId TEXT NOT NULL, contextVersion TEXT NOT NULL,
        messageId TEXT NOT NULL, admissionSeq INTEGER NOT NULL, startSeq INTEGER NOT NULL,
        userSeq INTEGER NOT NULL, endSeq INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS turn_fork_requests (
        requestId TEXT PRIMARY KEY, sessionId TEXT NOT NULL REFERENCES sessions(id), turnId TEXT NOT NULL REFERENCES turns(id),
        childRuntimeId TEXT NOT NULL UNIQUE, anchor TEXT NOT NULL, model TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('creating','ready','failed','stale','unknown')), createdAt INTEGER NOT NULL,
        mode TEXT NOT NULL DEFAULT 'before' CHECK(mode IN ('before','after')), cutUserOnly INTEGER NOT NULL DEFAULT 0 CHECK(cutUserOnly IN (0,1)));
      CREATE UNIQUE INDEX IF NOT EXISTS turn_fork_requests_active ON turn_fork_requests(sessionId) WHERE state='creating';
      CREATE TABLE IF NOT EXISTS turn_fork_bindings (
        requestId TEXT PRIMARY KEY REFERENCES turn_fork_requests(requestId),
        childSessionId TEXT NOT NULL UNIQUE REFERENCES sessions(id), externalKey TEXT NOT NULL UNIQUE);
      CREATE TABLE IF NOT EXISTS external_session_keys (
        externalKey TEXT PRIMARY KEY, sessionId TEXT NOT NULL REFERENCES sessions(id), createdAt INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS conversation_branches (
        sessionId TEXT PRIMARY KEY REFERENCES sessions(id), parentSessionId TEXT NOT NULL REFERENCES sessions(id),
        beforeTurnId TEXT NOT NULL, includeCut INTEGER NOT NULL DEFAULT 0 CHECK(includeCut IN (0,1)),
        cutUserOnly INTEGER NOT NULL DEFAULT 0 CHECK(cutUserOnly IN (0,1)));
      CREATE TABLE IF NOT EXISTS turn_attachments (
        turnId TEXT NOT NULL REFERENCES turns(id), ordinal INTEGER NOT NULL, attachmentId TEXT NOT NULL,
        name TEXT NOT NULL, mediaType TEXT NOT NULL, width INTEGER NOT NULL, height INTEGER NOT NULL,
        bytes INTEGER NOT NULL, createdAt INTEGER NOT NULL, PRIMARY KEY(turnId, ordinal));
      CREATE INDEX IF NOT EXISTS turn_attachments_id ON turn_attachments(attachmentId);
    `);
    if (version < 3) this.atomic(() => {
      const columns = new Set(this.all<{ name: string }>('PRAGMA table_info(sessions)').map((row) => row.name));
      for (const [name, type] of Object.entries({ kind: "TEXT NOT NULL DEFAULT 'side'", title: "TEXT NOT NULL DEFAULT '侧聊'",
        archived: 'INTEGER NOT NULL DEFAULT 0', deletedAt: 'INTEGER', sourceSessionId: 'TEXT', sourceTurnId: 'TEXT', carriedContent: 'TEXT', version: "TEXT NOT NULL DEFAULT ''" })) {
        if (!columns.has(name)) this.db.exec(`ALTER TABLE sessions ADD COLUMN ${name} ${type}`);
      }
      if (!columns.has('kind')) this.db.exec("UPDATE sessions SET kind='main',title='主对话' WHERE id=(SELECT id FROM sessions ORDER BY createdAt,rowid LIMIT 1)");
      this.db.exec(`
        UPDATE sessions SET version=lower(hex(randomblob(16))) WHERE version='';
        CREATE UNIQUE INDEX IF NOT EXISTS sessions_main ON sessions(kind) WHERE kind='main' AND deletedAt IS NULL;
        PRAGMA user_version=3;
      `);
    });
    this.life = new LifeState(this, now);
    initializeCampus(this);
    this.delivery = new DeliveryState(this, now);
    initializeFollowup(this);
    initializeDevelopment(this);
    initializeWake(this);
    initializePortability(this);
    this.atomic(() => {
      if (!this.one("SELECT 1 FROM pragma_table_info('connector_session_bindings') WHERE name='approvedPurpose'"))
        this.db.exec('ALTER TABLE connector_session_bindings ADD COLUMN approvedPurpose TEXT');
      if (!this.one("SELECT 1 FROM pragma_table_info('turns') WHERE name='quoteRef'")) {
        this.db.exec('ALTER TABLE turns ADD COLUMN quoteRef TEXT');
      }
      if (!this.one("SELECT 1 FROM pragma_table_info('turns') WHERE name='replyReactionJson'")) {
        this.db.exec('ALTER TABLE turns ADD COLUMN replyReactionJson TEXT');
      }
      // Schema 7 stays additive for pre-audit databases and pre-model-selection backups.
      if (!this.one("SELECT 1 FROM pragma_table_info('audit') WHERE name='actor'")) {
        this.db.exec("ALTER TABLE audit ADD COLUMN actor TEXT NOT NULL DEFAULT 'system'");
      }
      // Additive schema 7: the route observed on the last real request, not the
      // model the caller merely asked for. Older rows stay NULL.
      if (!this.one("SELECT 1 FROM pragma_table_info('turns') WHERE name='provider'")) {
        this.db.exec('ALTER TABLE turns ADD COLUMN provider TEXT');
      }
      if (!this.one("SELECT 1 FROM pragma_table_info('turns') WHERE name='model'")) {
        this.db.exec('ALTER TABLE turns ADD COLUMN model TEXT');
      }
    });
    this.permissions = new PermissionService(this, now);
  }

  private one<T>(sql: string, ...args: SQLInputValue[]): T | undefined {
    return this.db.prepare(sql).get(...args) as T | undefined;
  }
  private all<T>(sql: string, ...args: SQLInputValue[]): T[] { return this.db.prepare(sql).all(...args) as T[]; }
  atomic<T>(task: () => T): T {
    if (this.inAtomic) return task();
    this.db.exec('BEGIN IMMEDIATE');
    this.inAtomic = true;
    try { const value = task(); this.db.exec('COMMIT'); return value; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
    finally { this.inAtomic = false; }
  }
  private audit(op: OperationRecord, event: string, status: string, actor = 'system'): void {
    this.db.prepare('INSERT INTO audit(at,sessionId,operationId,event,risk,status,actor) VALUES(?,?,?,?,?,?,?)')
      .run(this.now(), op.sessionId, op.id, event, op.risk, status, actor);
    this.touchTurn(op.turnId);
  }

  /** An uncertainty read must not mutate the approval or its turn; only the audit trail grows. */
  recordApprovalReconcile(approval: ApprovalRecord, actor: string): void {
    this.atomic(() => {
      const op = this.operation(approval.operationId);
      this.db.prepare('INSERT INTO audit(at,sessionId,operationId,event,risk,status,actor) VALUES(?,?,?,?,?,?,?)')
        .run(this.now(), op.sessionId, op.id, 'approval.reconciled', op.risk, approval.status, actor);
    });
  }

  modelSelection(sessionId: string, { allowArchived = false } = {}) {
    const session = this.session(sessionId);
    if (session.archived && !allowArchived) throw new AppError('session_archived', 409);
    return this.one<{ sessionId: string; version: string; provider: string; model: string; level: string | null; updatedAt: number }>(
      'SELECT * FROM session_model_selections WHERE sessionId=?', sessionId);
  }

  setModelSelection(sessionId: string, expectedVersion: string | null, provider: string, model: string, level: string | null) {
    return this.atomic(() => {
      const session = this.session(sessionId);
      if (session.archived) throw new AppError('session_archived', 409);
      const current = this.one<{ version: string }>('SELECT version FROM session_model_selections WHERE sessionId=?', sessionId);
      if ((current?.version ?? null) !== expectedVersion) throw new AppError('model_selection_stale', 409);
      const row = { sessionId, version: randomUUID(), provider, model, level, updatedAt: this.now() };
      this.db.prepare(`INSERT INTO session_model_selections(sessionId,version,provider,model,level,updatedAt)
        VALUES(?,?,?,?,?,?) ON CONFLICT(sessionId) DO UPDATE SET version=excluded.version,provider=excluded.provider,
        model=excluded.model,level=excluded.level,updatedAt=excluded.updatedAt`)
        .run(row.sessionId, row.version, row.provider, row.model, row.level, row.updatedAt);
      return row;
    });
  }

  /** The selected route, if any; callers use this to route a turn without throwing on archived rows. */
  selectedModel(sessionId: string): string | undefined {
    return this.one<{ model: string }>('SELECT model FROM session_model_selections WHERE sessionId=?', sessionId)?.model;
  }

  /** Record which route the runtime actually requested. The row is not the caller's claim. */
  recordTurnRoute(turnId: string, provider: string, model: string): void {
    this.atomic(() => {
      const turn = this.one<TurnRecord>('SELECT * FROM turns WHERE id=?', turnId);
      if (!turn) return;
      this.db.prepare('UPDATE turns SET provider=?,model=? WHERE id=?').run(provider, model, turnId);
    });
  }

  messageAttachmentsForTurn(turnId: string): MessageAttachmentRecord[] {
    this.turn(turnId);
    return this.all<MessageAttachmentRecord>(`SELECT a.id,a.sessionId,a.turnId,a.fileId,a.ordinal,a.createdAt,
      f.name,f.kind,f.version,f.size FROM message_attachments a
      JOIN delivered_files f ON f.id=a.fileId
      JOIN sessions s ON s.id=a.sessionId
      WHERE a.turnId=? AND s.deletedAt IS NULL AND f.sessionId=a.sessionId
        AND NOT EXISTS (SELECT 1 FROM turn_annotations n WHERE n.turnId=a.turnId AND n.deletedAt IS NOT NULL)
      ORDER BY a.ordinal,a.rowid`, turnId);
  }

  messageAttachmentsForSession(sessionId: string): MessageAttachmentRecord[] {
    this.session(sessionId);
    return this.all<MessageAttachmentRecord>(`SELECT a.id,a.sessionId,a.turnId,a.fileId,a.ordinal,a.createdAt,
      f.name,f.kind,f.version,f.size FROM message_attachments a
      JOIN delivered_files f ON f.id=a.fileId
      JOIN sessions s ON s.id=a.sessionId
      JOIN turns t ON t.id=a.turnId
      WHERE a.sessionId=? AND s.deletedAt IS NULL AND f.sessionId=a.sessionId AND t.sessionId=a.sessionId
        AND NOT EXISTS (SELECT 1 FROM turn_annotations n WHERE n.turnId=a.turnId AND n.deletedAt IS NOT NULL)
      ORDER BY a.rowid`, sessionId);
  }

  /**
   * Link an existing session file to one exact message. This is a message
   * attachment, not a change to the file's session ownership; the same bytes
   * stay one immutable delivered file. Repeating the same link is idempotent.
   */
  linkMessageAttachment(sessionId: string, turnId: string, fileId: string): MessageAttachmentRecord {
    return this.atomic(() => {
      this.session(sessionId);
      const turn = this.turn(turnId);
      if (turn.sessionId !== sessionId ||
        this.one('SELECT 1 FROM turn_annotations WHERE turnId=? AND deletedAt IS NOT NULL', turnId)) throw new AppError('turn_not_found', 404);
      const file = this.one<{ sessionId: string }>('SELECT sessionId FROM delivered_files WHERE id=?', fileId);
      if (!file || file.sessionId !== sessionId) throw new AppError('file_not_found', 404);
      const existing = this.one<{ id: string }>('SELECT id FROM message_attachments WHERE turnId=? AND fileId=?', turnId, fileId);
      let id = existing?.id;
      if (!id) {
        const count = this.one<{ n: number }>('SELECT COUNT(*) AS n FROM message_attachments WHERE turnId=?', turnId)!.n;
        if (count >= 10) throw new AppError('attachment_limit', 409);
        const ordinal = (this.one<{ n: number }>('SELECT COALESCE(MAX(ordinal),-1) AS n FROM message_attachments WHERE turnId=?', turnId)!.n) + 1;
        id = randomUUID();
        this.db.prepare('INSERT INTO message_attachments(id,sessionId,turnId,fileId,ordinal,createdAt) VALUES(?,?,?,?,?,?)')
          .run(id, sessionId, turnId, fileId, ordinal, this.now());
      }
      const row = this.messageAttachmentsForTurn(turnId).find((item) => item.id === id);
      if (!row) throw new AppError('file_not_found', 404);
      return row;
    });
  }

  createSession(options: { kind?: 'main' | 'side'; title?: string; sourceSessionId?: string; sourceTurnId?: string; carriedContent?: string } = {}, reservedId?:string): SessionRecord {
    return this.atomic(() => {
      const main = this.one<SessionRecord>("SELECT * FROM sessions WHERE kind='main' AND deletedAt IS NULL");
      if (options.kind === 'main' && main) return main;
      const kind = options.kind ?? (main ? 'side' : 'main');
      const row: SessionRecord = { id: reservedId ?? randomUUID(), createdAt: this.now(), hasHistory: 0, kind,
        title: kind === 'main' ? '主对话' : options.title || '新侧聊', archived: 0, deletedAt: null,
        sourceSessionId: options.sourceSessionId ?? null, sourceTurnId: options.sourceTurnId ?? null,
        carriedContent: options.carriedContent ?? null, version: randomUUID() };
      this.db.prepare('INSERT INTO sessions(id,createdAt,kind,title,sourceSessionId,sourceTurnId,carriedContent,version) VALUES(?,?,?,?,?,?,?,?)')
        .run(row.id, row.createdAt, row.kind, row.title, row.sourceSessionId, row.sourceTurnId, row.carriedContent, row.version);
      return row;
    });
  }
  session(id: string): SessionRecord {
    const row = this.one<SessionRecord>('SELECT * FROM sessions WHERE id=? AND deletedAt IS NULL', id);
    if (!row) throw new AppError('session_not_found', 404);
    return row;
  }
  sessions(): SessionRecord[] { return this.all('SELECT * FROM sessions WHERE deletedAt IS NULL ORDER BY createdAt, rowid LIMIT 200'); }

  sessionDirectory(limit: number, hidden: ReadonlySet<string>, activity: boolean, roles: boolean,
    before?: { createdAt: number; id: string }) {
    return this.all<SessionRecord & { updatedAt: number; canonicalRole: 'Sonetto' | 'Vertin' | null }>(`
      SELECT s.*,
        max(s.createdAt, coalesce((SELECT max(t.updatedAt) FROM turns t
          LEFT JOIN turn_annotations a ON a.turnId=t.id
          WHERE t.sessionId=s.id AND a.deletedAt IS NULL
          AND NOT EXISTS (SELECT 1 FROM turn_supersessions WHERE source=t.id)
          AND NOT EXISTS (SELECT 1 FROM workspace_rewind_requests WHERE job=t.id)), s.createdAt)) AS updatedAt,
        ${roles ? "(SELECT assistant FROM harness_chats WHERE session=s.id AND assistant IN ('Sonetto','Vertin'))" : 'NULL'} AS canonicalRole
      FROM sessions s
      WHERE s.deletedAt IS NULL AND s.id NOT IN (SELECT value FROM json_each(?))
      ${before ? 'AND (s.createdAt,s.id)<(?,?)' : ''}
      ORDER BY ${activity ? 'updatedAt' : 's.createdAt'} DESC, s.id DESC LIMIT ?`,
      JSON.stringify([...hidden]), ...(before ? [before.createdAt, before.id] : []), limit);
  }
  archiveSession(id: string, archived: boolean, version: string): SessionRecord {
    return this.atomic(() => {
      const row = this.session(id);
      if (row.kind === 'main') throw new AppError('main_session_protected', 409);
      if (row.version !== version) throw new AppError('session_stale', 409);
      this.db.prepare('UPDATE sessions SET archived=?,version=? WHERE id=?').run(archived ? 1 : 0, randomUUID(), id);
      if (Boolean(row.archived) !== archived) {
        const origins = this.all<{ turnId: string }>("SELECT DISTINCT turnId FROM operations WHERE sessionId=? AND risk=? AND status='waiting_approval'", id, HOUYUTING_RISK);
        for (const { turnId } of origins) this.touchTurn(turnId);
        if (!archived) this.delivery.resumeArchivedApprovals(id);
      }
      return this.session(id);
    });
  }
  markHistory(id: string): void { this.db.prepare('UPDATE sessions SET hasHistory=1 WHERE id=? AND hasHistory=0 AND deletedAt IS NULL').run(id); }
  prepareConversationContext(sessionId: string) {
    return this.atomic(() => {
      const session = this.session(sessionId), version = this.life.contextVersion();
      const prior = this.one<{ runtimeId: string; contextVersion: string }>('SELECT runtimeId,contextVersion FROM conversation_runtime WHERE sessionId=?', sessionId);
      if (prior?.contextVersion === version) return { runtimeId: prior.runtimeId, version };
      const runtimeId = prior || session.hasHistory ? randomUUID() : sessionId;
      this.db.prepare('INSERT OR REPLACE INTO conversation_runtime VALUES(?,?,?)').run(sessionId, runtimeId, version);
      if (session.hasHistory) this.db.prepare('UPDATE sessions SET hasHistory=0 WHERE id=?').run(sessionId);
      return { runtimeId, version };
    });
  }
  runtimeConversation(runtimeId: string) {
    return this.one<{ sessionId: string; contextVersion: string }>(`SELECT r.sessionId,r.contextVersion FROM conversation_runtime r
      JOIN sessions s ON s.id=r.sessionId WHERE r.runtimeId=? AND s.deletedAt IS NULL`, runtimeId);
  }
  createTurn(sessionId: string, message: string, request?: { id: string; fingerprint: string }, quote?: QuoteReference,
    completedReply?: string): TurnRecord {
    return this.atomic(() => {
      this.session(sessionId);
      if (completedReply === undefined && this.activeTurn(sessionId)) throw new AppError('session_busy', 409);
      const row: TurnRecord = { id: randomUUID(), sessionId, message, reply: completedReply ?? null,
        status: completedReply === undefined ? 'queued' : 'completed', createdAt: this.now(), updatedAt: this.now() };
      if (quote) row.quoteRef = JSON.stringify(quote);
      this.db.prepare('INSERT INTO turns(id,sessionId,status,message,reply,createdAt,updatedAt,quoteRef) VALUES(?,?,?,?,?,?,?,?)')
        .run(row.id, sessionId, row.status, message, row.reply, row.createdAt, row.updatedAt, row.quoteRef ?? null);
      if (request) this.db.prepare('INSERT INTO message_requests(sessionId,requestId,turnId,fingerprint) VALUES(?,?,?,?)')
        .run(sessionId, request.id, row.id, request.fingerprint);
      this.life.rememberRead(row.id);
      this.permissions.rememberTurn(row.id);
      return row;
    });
  }
  messageRequest(sessionId: string, requestId: string): MessageRequest | undefined {
    this.session(sessionId);
    const receipt = this.one<{ turnId: string | null; fingerprint: string | null }>(
      'SELECT turnId,fingerprint FROM message_requests WHERE sessionId=? AND requestId=?', sessionId, requestId);
    if (!receipt) return;
    const turn = receipt.turnId && this.one<TurnRecord>(`SELECT t.* FROM turns t LEFT JOIN turn_annotations a ON a.turnId=t.id
      WHERE t.id=? AND t.sessionId=? AND a.deletedAt IS NULL`, receipt.turnId, sessionId);
    return { turn: turn || null, fingerprint: receipt.fingerprint };
  }
  activeTurn(sessionId: string): TurnRecord | undefined {
    return this.one("SELECT * FROM turns WHERE sessionId=? AND status IN ('running','queued')", sessionId);
  }
  activeTurnIds(sessionIds: readonly string[]): Map<string, string> {
    if (!sessionIds.length) return new Map();
    const rows = this.all<{ sessionId: string; id: string }>(`SELECT sessionId,id FROM turns
      WHERE sessionId IN (SELECT value FROM json_each(?)) AND status IN ('queued','running')`, JSON.stringify(sessionIds));
    return new Map(rows.map((row) => [row.sessionId, row.id]));
  }
  turn(id: string): TurnRecord {
    const row = this.one<TurnRecord>('SELECT * FROM turns WHERE id=?', id);
    if (!row) throw new AppError('turn_not_found', 404);
    this.session(row.sessionId);
    return row;
  }
  /** Replace this turn's admitted image metadata; the durable DSH attachment keeps the bytes. */
  recordTurnAttachments(turnId: string, images: readonly Omit<TurnAttachmentRecord, 'turnId' | 'ordinal' | 'createdAt'>[]): void {
    this.atomic(() => {
      this.turn(turnId);
      this.db.prepare('DELETE FROM turn_attachments WHERE turnId=?').run(turnId);
      for (const [ordinal, image] of images.entries()) {
        this.db.prepare('INSERT INTO turn_attachments(turnId,ordinal,attachmentId,name,mediaType,width,height,bytes,createdAt) VALUES(?,?,?,?,?,?,?,?,?)')
          .run(turnId, ordinal, image.attachmentId, image.name, image.mediaType, image.width, image.height, image.bytes, this.now());
      }
    });
  }
  turnAttachments(turnId: string): TurnAttachmentRecord[] {
    return this.all('SELECT * FROM turn_attachments WHERE turnId=? ORDER BY ordinal', turnId);
  }
  isTurnSuperseded(id: string): boolean {
    return Boolean(this.one('SELECT 1 FROM turn_supersessions WHERE source=?', id));
  }
  turns(sessionId: string): TurnRecord[] {
    this.session(sessionId);
    return this.all(`SELECT id,sessionId,status,message,reply,createdAt,updatedAt,provider,model FROM (
      SELECT *,rowid AS position FROM turns WHERE sessionId=? AND id NOT IN (SELECT turnId FROM turn_annotations WHERE deletedAt IS NOT NULL)
      AND NOT EXISTS (SELECT 1 FROM turn_supersessions WHERE source=turns.id)
      AND NOT EXISTS (SELECT 1 FROM workspace_rewind_requests WHERE job=turns.id)
      ORDER BY rowid DESC LIMIT 100) ORDER BY position`, sessionId);
  }
  latestVisibleTurnId(sessionId: string): string | undefined {
    return this.one<{ id: string }>(`SELECT t.id FROM turns t LEFT JOIN turn_annotations a ON a.turnId=t.id
      WHERE t.sessionId=? AND a.deletedAt IS NULL AND NOT EXISTS (SELECT 1 FROM turn_supersessions WHERE source=t.id)
      AND NOT EXISTS (SELECT 1 FROM workspace_rewind_requests WHERE job=t.id)
      ORDER BY t.rowid DESC LIMIT 1`, sessionId)?.id;
  }
  syncTurnRows(sessionId: string, changedIds: readonly string[], limit: number, before?: bigint): SyncTurnRow[] {
    // One extra live row tells the client whether older history exists.
    return this.all(`WITH recent AS MATERIALIZED (
      SELECT t.id FROM turns t LEFT JOIN turn_annotations a ON a.turnId=t.id
      WHERE t.sessionId=? AND a.deletedAt IS NULL AND NOT EXISTS (SELECT 1 FROM turn_supersessions WHERE source=t.id)
      AND NOT EXISTS (SELECT 1 FROM workspace_rewind_requests WHERE job=t.id)
      ${before === undefined ? '' : 'AND t.rowid<?'}
      ORDER BY t.rowid DESC LIMIT ?
    ), selected AS (
      SELECT id,1 AS recent FROM recent
      UNION ALL
      SELECT value,0 FROM json_each(?) WHERE value NOT IN (SELECT id FROM recent)
    )
    SELECT t.*,CAST(t.rowid AS TEXT) AS position,s.recent,a.version AS annotationVersion,a.editedAt,a.deletedAt,m.requestId AS receiptRequestId
    FROM selected s JOIN turns t ON t.id=s.id LEFT JOIN turn_annotations a ON a.turnId=t.id
    LEFT JOIN message_requests m ON m.turnId=t.id AND m.sessionId=t.sessionId
    WHERE t.sessionId=? AND a.deletedAt IS NULL AND NOT EXISTS (SELECT 1 FROM turn_supersessions WHERE source=t.id)
    AND NOT EXISTS (SELECT 1 FROM workspace_rewind_requests WHERE job=t.id)
    ORDER BY t.rowid DESC`,
    sessionId, ...(before === undefined ? [] : [before]), limit + 1, JSON.stringify(changedIds), sessionId);
  }
  setTurn(id: string, status: TurnStatus, reply: string | null = null): void {
    this.db.prepare("UPDATE turns SET status=?,reply=?,updatedAt=? WHERE id=? AND status IN ('queued','running')").run(status, reply, this.now(), id);
  }
  cancelTurn(id: string, reply = '工作已停止，已有结果保留；不会自动重跑。'): void {
    this.atomic(() => {
      const turn = this.turn(id);
      if (!['queued', 'running'].includes(turn.status)) return;
      this.setTurn(id, 'cancelled', reply);
      this.interruptOperations(id);
    });
  }

  createOperation(sessionId: string, callKey: string, risk: string): OperationRecord {
    return this.atomic(() => {
      const turn = this.activeTurn(sessionId);
      if (!turn || turn.status !== 'running') throw new AppError('no_active_turn');
      if (this.one('SELECT 1 FROM operations WHERE turnId=? AND callKey=?', turn.id, callKey)) throw new AppError('operation_replayed', 409);
      return this.recordOperation(turn, callKey, risk);
    });
  }
  createHouyutingOperation(turnId: string, taskId: string): OperationRecord {
    return this.recordOperation(this.turn(turnId), taskId, HOUYUTING_RISK);
  }
  private recordOperation(turn: TurnRecord, callKey: string, risk: string): OperationRecord {
    const row: OperationRecord = { id: randomUUID(), sessionId: turn.sessionId, turnId: turn.id, callKey, risk, status: 'checking', createdAt: this.now(), updatedAt: this.now() };
    this.atomic(() => {
      this.db.prepare('INSERT INTO operations VALUES(?,?,?,?,?,?,?,?)').run(row.id, row.sessionId, turn.id, callKey, risk, row.status, row.createdAt, row.updatedAt);
      this.audit(row, 'operation.created', row.status);
    });
    return row;
  }
  operation(id: string): OperationRecord {
    const row = this.one<OperationRecord>('SELECT * FROM operations WHERE id=?', id);
    if (!row) throw new AppError('operation_not_found', 404);
    return row;
  }
  operations(turnId: string): OperationRecord[] { return this.all('SELECT * FROM operations WHERE turnId=? ORDER BY rowid', turnId); }
  syncOperations(turnIds: readonly string[]): OperationRecord[] {
    return this.all('SELECT * FROM operations WHERE turnId IN (SELECT value FROM json_each(?)) ORDER BY rowid', JSON.stringify(turnIds));
  }
  setOperation(id: string, status: OperationStatus): void {
    this.atomic(() => {
      const op = this.operation(id);
      if (!['checking', 'waiting_approval', 'running'].includes(op.status)) throw new AppError('operation_closed', 409);
      this.db.prepare('UPDATE operations SET status=?,updatedAt=? WHERE id=?').run(status, this.now(), id);
      this.audit(op, 'operation.changed', status);
    });
  }
  ask(id: string, timeoutMs: number): ApprovalRecord {
    return this.atomic(() => {
      const op = this.operation(id);
      if (op.status !== 'checking') throw new AppError('operation_closed', 409);
      const row: ApprovalRecord = { id: randomUUID(), operationId: id, sessionId: op.sessionId, version: randomUUID(), status: 'pending', expiresAt: this.now() + timeoutMs, createdAt: this.now() };
      this.db.prepare('INSERT INTO approvals VALUES(?,?,?,?,?,?,?)').run(row.id, id, op.sessionId, row.version, row.status, row.expiresAt, row.createdAt);
      this.db.prepare("UPDATE operations SET status='waiting_approval',updatedAt=? WHERE id=?").run(this.now(), id);
      this.audit(op, 'approval.asked', 'pending');
      return row;
    });
  }
  approval(id: string): ApprovalRecord {
    this.expire();
    const row = this.one<ApprovalRecord>('SELECT * FROM approvals WHERE id=?', id);
    if (!row) throw new AppError('approval_not_found', 404);
    return row;
  }
  pending(sessionId?: string, refreshExpiry = true): ApprovalRecord[] {
    if (refreshExpiry) this.expire();
    return sessionId === undefined
      ? this.all("SELECT * FROM approvals WHERE status='pending' ORDER BY rowid")
      : this.all("SELECT * FROM approvals WHERE status='pending' AND sessionId=? ORDER BY rowid", sessionId);
  }
  /** Read after the enclosing sync transaction has refreshed expiry. */
  syncPending(sessionId: string, turnIds: readonly string[]): ApprovalRecord[] {
    return this.all(`SELECT a.* FROM approvals a JOIN operations o ON o.id=a.operationId
      WHERE a.status='pending' AND a.sessionId=? AND o.turnId IN (SELECT value FROM json_each(?)) ORDER BY a.rowid`,
    sessionId, JSON.stringify(turnIds));
  }
  decide(id: string, sessionId: string, version: string, decision: 'approve' | 'deny', actor = 'system'): ApprovalRecord {
    this.expire();
    return this.atomic(() => {
      const row = this.one<ApprovalRecord>('SELECT * FROM approvals WHERE id=?', id);
      if (!row || row.sessionId !== sessionId) throw new AppError('approval_not_found', 404);
      const operation = this.operation(row.operationId);
      if (row.version !== version || row.status !== 'pending' || row.expiresAt <= this.now() || operation.status !== 'waiting_approval') throw new AppError('approval_stale', 409);
      const status = decision === 'approve' ? 'approved' : 'denied';
      this.db.prepare('UPDATE approvals SET status=? WHERE id=?').run(status, id);
      this.audit(operation, 'approval.decided', status, actor);
      if (decision === 'deny' && operation.risk !== HOUYUTING_RISK) this.setOperation(operation.id, 'denied');
      return { ...row, status };
    });
  }
  consume(id: string): boolean {
    this.expire();
    return this.atomic(() => {
      const row = this.one<ApprovalRecord>('SELECT * FROM approvals WHERE id=?', id);
      if (!row || row.status !== 'approved' || row.expiresAt <= this.now()) return false;
      const operation = this.operation(row.operationId);
      if (operation.risk === HOUYUTING_RISK ? operation.status !== 'running' : operation.risk === 'phone_guarded_click' ? !this.phoneApprovalCurrent(operation) : !this.commandApprovalCurrent(operation)) return false;
      this.db.prepare("UPDATE approvals SET status='consumed' WHERE id=?").run(id);
      this.audit(operation, 'approval.consumed', 'consumed');
      return true;
    });
  }
  commandApprovalCurrent(operation: OperationRecord): boolean {
    return this.approvalCurrent(operation, true);
  }
  phoneApprovalCurrent(operation: OperationRecord): boolean {
    return this.approvalCurrent(operation, false) && this.phoneSourceCurrent(operation);
  }
  phoneDispatchCurrent(operation: OperationRecord): boolean {
    return this.approvalCurrent(operation, false, 'running') && this.phoneSourceCurrent(operation);
  }
  private phoneSourceCurrent(operation: OperationRecord): boolean {
    return Boolean(this.one(`SELECT 1 FROM turns t JOIN sessions s ON s.id=t.sessionId
      LEFT JOIN turn_annotations a ON a.turnId=t.id
      WHERE t.id=? AND t.sessionId=? AND s.deletedAt IS NULL AND a.deletedAt IS NULL AND a.editedAt IS NULL`, operation.turnId, operation.sessionId));
  }
  private approvalCurrent(operation: OperationRecord, command: boolean, status: OperationStatus = 'waiting_approval'): boolean {
    if (operation.status !== status) return false;
    try {
      const turn = this.turn(operation.turnId);
      if (turn.status !== 'running' || turn.sessionId !== operation.sessionId) return false;
      this.permissions.assertTurn(operation.turnId);
      if (command) this.permissions.assertScope('command:workspace');
      this.life.assertCurrent(operation.turnId);
      const bound = this.one<{ contextVersion: string }>('SELECT contextVersion FROM conversation_runtime WHERE sessionId=?', operation.sessionId);
      return !bound || bound.contextVersion === this.life.contextVersion();
    } catch (error) {
      if (error instanceof AppError) return false;
      throw error;
    }
  }
  cancelApproval(id: string): void {
    this.atomic(() => {
      const row = this.one<ApprovalRecord>('SELECT * FROM approvals WHERE id=?', id);
      if (row && ['pending', 'approved'].includes(row.status)) {
        this.db.prepare("UPDATE approvals SET status='cancelled' WHERE id=?").run(id);
        const op = this.operation(row.operationId);
        this.audit(op, 'approval.cancelled', 'cancelled');
      }
    });
  }
  expire(): void {
    this.atomic(() => {
      // Select only due approvals, then keep the original insertion order for audit and turn changes.
      for (const row of this.all<ApprovalRecord>(`SELECT * FROM approvals INDEXED BY approvals_expiring
        WHERE status IN ('pending','approved') AND expiresAt<=? ORDER BY rowid`, this.now())) {
        this.db.prepare("UPDATE approvals SET status='expired' WHERE id=?").run(row.id);
        const op = this.operation(row.operationId);
        this.audit(op, 'approval.expired', 'expired');
        if (op.status === 'waiting_approval') {
          this.setOperation(op.id, 'expired');
        }
      }
    });
  }
  touchTurn(id: string): void {
    // A related artifact or approval changed, while the message bytes and its edit version stay fixed.
    this.db.prepare('UPDATE turns SET updatedAt=updatedAt WHERE id=?').run(id);
  }
  /** Once the owned Host has stopped, no pending or uncertain action is replayed. */
  recover(): void {
    this.atomic(() => {
      for (const op of this.all<OperationRecord>("SELECT * FROM operations WHERE status IN ('checking','waiting_approval','running')")) {
        if (op.risk === HOUYUTING_RISK && op.status === 'waiting_approval'
          && this.one("SELECT 1 FROM approvals WHERE operationId=? AND status='pending'", op.id)) continue;
        const status = op.status === 'running' ? 'unknown' : 'cancelled';
        this.db.prepare('UPDATE operations SET status=?,updatedAt=? WHERE id=?').run(status, this.now(), op.id);
        this.audit(op, 'operation.recovered', status);
      }
      this.db.prepare(`UPDATE approvals SET status='cancelled' WHERE status IN ('pending','approved')
        AND NOT (status='pending' AND operationId IN (SELECT id FROM operations WHERE risk=? AND status='waiting_approval'))`).run(HOUYUTING_RISK);
      // Project workers run outside this controller. Their leases survive a controller restart,
      // and the project service reconciles expired leases before accepting more work.
      const hasProjectJobs = this.one("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='harness_jobs'");
      this.db.exec(`UPDATE turns SET status='interrupted' WHERE status IN ('queued','running')
        ${hasProjectJobs ? 'AND NOT EXISTS (SELECT 1 FROM harness_jobs WHERE harness_jobs.id=turns.id)' : ''}`);
    });
  }
  interruptOperations(turnId: string): void {
    this.atomic(() => {
      for (const op of this.all<OperationRecord>("SELECT * FROM operations WHERE turnId=? AND status IN ('checking','waiting_approval','running')", turnId)) {
        const status = op.status === 'running' ? 'unknown' : 'cancelled';
        this.db.prepare('UPDATE operations SET status=?,updatedAt=? WHERE id=?').run(status, this.now(), op.id);
        this.db.prepare("UPDATE approvals SET status='cancelled' WHERE operationId=? AND status IN ('pending','approved')").run(op.id);
        this.audit(op, 'operation.interrupted', status);
      }
    });
  }
  auditRecords(sessionId: string, includePhone = true): unknown[] {
    this.session(sessionId);
    return includePhone
      ? this.all('SELECT * FROM audit WHERE sessionId=? ORDER BY seq DESC LIMIT 200', sessionId)
      : this.all("SELECT * FROM audit WHERE sessionId=? AND risk<>'phone_guarded_click' ORDER BY seq DESC LIMIT 200", sessionId);
  }
  briefing(date: string): MorningBriefing | undefined {
    const row = this.one<{ payload: string }>('SELECT payload FROM morning_briefings WHERE localDate=?', date);
    return row ? JSON.parse(row.payload) as MorningBriefing : undefined;
  }
  briefings(): MorningBriefing[] {
    return this.all<{ payload: string }>('SELECT payload FROM morning_briefings ORDER BY localDate DESC LIMIT 30')
      .map((row) => JSON.parse(row.payload) as MorningBriefing);
  }
  /** Persist a complete immutable result once. Concurrent readers/writers see the same daily ID. */
  saveBriefing(value: MorningBriefing): { briefing: MorningBriefing; created: boolean } {
    return this.atomic(() => {
      const result = this.db.prepare('INSERT INTO morning_briefings(localDate,id,generatedAt,payload) VALUES(?,?,?,?) ON CONFLICT(localDate) DO NOTHING')
        .run(value.date, value.id, value.generatedAt, JSON.stringify(value));
      if (Number(result.changes) === 1) this.delivery.enqueue({ stableKey: `briefing:${value.date}`, sessionId: this.createSession({ kind: 'main' }).id,
        kind: 'briefing', title: '今天的早报', text: value.message, date: value.date, timeZone: value.timeZone, expiryTime: '23:59' }, SIMULATED_DEVICE);
      return { briefing: this.briefing(value.date)!, created: Number(result.changes) === 1 };
    });
  }
  close(): void { this.db.close(); }
}
