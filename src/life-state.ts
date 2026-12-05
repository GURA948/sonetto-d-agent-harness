import { createHash, randomUUID } from 'node:crypto';
import { writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import type { SQLInputValue } from 'node:sqlite';
import { isCalendarDate } from './calendar.js';
import { AppError } from './errors.js';
import type { SessionRecord, StateStore, TurnRecord } from './state.js';
import { quoteExcerpt, quoteReplyPart, type QuoteReference } from './chat-quote.js';
import { textRedactor } from './logger.js';
import { assertConnectorSessionVisible, hiddenConnectorSessions } from './connectors/session-binding.js';

export interface Todo {
  id: string; sessionId: string; title: string; dueDate: string | null; status: 'open' | 'completed' | 'cancelled';
  sourceTurnId: string | null; proposalId: string | null; requestKey: string; consent: 'request' | 'agreement';
  version: string; createdAt: number; updatedAt: number;
}
export interface TodoProposal {
  id: string; sessionId: string; title: string; dueDate: string | null; sourceTurnId: string | null;
  sourceKey: string; acceptedTodoId: string | null; version: string; createdAt: number;
}
export interface MemoryFact {
  key: string; value: string | null; status: 'active' | 'forgotten'; version: string; revision: number;
  sourceSessionId: string; sourceTurnId: string | null; updatedAt: number; expiresAt: number | null; scope: 'global';
}
export function shortText(value: unknown, max = 200): string {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max || /[\x00-\x1f\x7f]/.test(value)) throw new AppError('invalid_life_input');
  return value.trim();
}
export function dueDate(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (!isCalendarDate(value)) throw new AppError('invalid_due_date');
  return value;
}

/** Application policy records. No automatic extraction from old chats or Markdown. */
export class LifeState {
  private secrets: string[] = [];
  private protectionGeneration = 0;
  private redact = textRedactor();
  constructor(readonly store: StateStore, private readonly now: () => number = Date.now) {
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS todos (
        id TEXT PRIMARY KEY, sessionId TEXT NOT NULL REFERENCES sessions(id), title TEXT NOT NULL,
        dueDate TEXT, status TEXT NOT NULL, sourceTurnId TEXT, proposalId TEXT UNIQUE,
        requestKey TEXT NOT NULL, consent TEXT NOT NULL, version TEXT NOT NULL, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL,
        UNIQUE(sessionId, requestKey));
      CREATE TABLE IF NOT EXISTS todo_proposals (
        id TEXT PRIMARY KEY, sessionId TEXT NOT NULL REFERENCES sessions(id), title TEXT NOT NULL,
        dueDate TEXT, sourceTurnId TEXT, sourceKey TEXT NOT NULL, acceptedTodoId TEXT, version TEXT NOT NULL,
        createdAt INTEGER NOT NULL, UNIQUE(sessionId,sourceKey));
      CREATE TABLE IF NOT EXISTS memory_facts (
        key TEXT PRIMARY KEY, value TEXT, status TEXT NOT NULL, version TEXT NOT NULL, revision INTEGER NOT NULL,
        sourceSessionId TEXT NOT NULL, sourceTurnId TEXT, updatedAt INTEGER NOT NULL, expiresAt INTEGER, scope TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS memory_barriers (
        id INTEGER PRIMARY KEY, key TEXT NOT NULL, oldValue TEXT, sourceTurnId TEXT, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS memory_revisions (
        revision INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT NOT NULL, action TEXT NOT NULL, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS turn_memory_versions (turnId TEXT PRIMARY KEY, revision INTEGER NOT NULL);
    `);
    this.projectMemory();
  }
  protect(secrets: readonly string[]): void {
    const next = [...new Set([...this.secrets, ...secrets])].filter(Boolean);
    if (next.length === this.secrets.length) return;
    this.secrets = next;
    this.redact = textRedactor(next);
    this.protectionGeneration++;
  }
  displayProtectionGeneration(): number { return this.protectionGeneration; }
  protectedText(value: string): string { return this.redact(value); }
  private one<T>(sql: string, ...args: SQLInputValue[]): T | undefined { return this.store.db.prepare(sql).get(...args) as T | undefined; }
  private all<T>(sql: string, ...args: SQLInputValue[]): T[] { return this.store.db.prepare(sql).all(...args) as T[]; }
  private source(sessionId: string, turnId: string | null): void {
    this.store.session(sessionId);
    if (turnId && this.store.turn(turnId).sessionId !== sessionId) throw new AppError('source_mismatch', 409);
  }
  todo(id: string): Todo {
    const row = this.one<Todo>('SELECT * FROM todos WHERE id=?', id);
    if (!row) throw new AppError('todo_not_found', 404);
    this.store.session(row.sessionId);
    return row;
  }
  todos(sessionId?: string): Todo[] {
    if (sessionId) this.store.session(sessionId);
    return this.all<Todo>(`SELECT t.* FROM todos t JOIN sessions s ON s.id=t.sessionId
      WHERE s.deletedAt IS NULL AND t.id NOT IN (SELECT todoId FROM todo_deletions) ${sessionId ? 'AND t.sessionId=?' : ''}
      ORDER BY t.status='open' DESC,t.dueDate IS NULL,t.dueDate,t.createdAt,t.rowid`, ...(sessionId ? [sessionId] : []));
  }
  addTodo(input: { sessionId: string; title: unknown; dueDate?: unknown; requestKey: unknown; sourceTurnId?: string | null; proposalId?: string; consent?: 'request' | 'agreement' }): Todo {
    return this.store.atomic(() => this.addTodoRecord(input));
  }
  private addTodoRecord(input: Parameters<LifeState['addTodo']>[0]): Todo {
    const title = this.redact(shortText(input.title)), date = dueDate(input.dueDate), requestKey = this.redact(shortText(input.requestKey, 160));
    this.source(input.sessionId, input.sourceTurnId ?? null);
    const existing = this.one<Todo>('SELECT * FROM todos WHERE sessionId=? AND requestKey=?', input.sessionId, requestKey);
    if (existing) {
      if (existing.title !== title || existing.dueDate !== date) throw new AppError('idempotency_conflict', 409);
      return existing;
    }
    const row: Todo = { id: randomUUID(), sessionId: input.sessionId, title, dueDate: date, status: 'open',
      sourceTurnId: input.sourceTurnId ?? null, proposalId: input.proposalId ?? null, requestKey, consent: input.consent ?? 'request',
      version: randomUUID(), createdAt: this.now(), updatedAt: this.now() };
    this.store.db.prepare('INSERT INTO todos VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(row.id, row.sessionId, row.title, row.dueDate,
      row.status, row.sourceTurnId, row.proposalId, row.requestKey, row.consent, row.version, row.createdAt, row.updatedAt);
    return row;
  }
  setTodo(id: string, status: 'completed' | 'cancelled', version: string): Todo {
    return this.store.atomic(() => {
      const row = this.todo(id);
      if (row.version !== version) throw new AppError('todo_stale', 409);
      if (row.status === status) return row;
      if (row.status !== 'open') throw new AppError('todo_closed', 409);
      this.store.db.prepare('UPDATE todos SET status=?,version=?,updatedAt=? WHERE id=?').run(status, randomUUID(), this.now(), id);
      return this.todo(id);
    });
  }
  editTodo(id: string, input: { version: string; title: unknown; dueDate?: unknown }): Todo {
    return this.store.atomic(() => {
      const old = this.todo(id);
      if (old.version !== input.version || this.store.db.prepare('SELECT 1 FROM todo_deletions WHERE todoId=?').get(id)) throw new AppError('todo_stale', 409);
      this.store.db.prepare('UPDATE todos SET title=?,dueDate=?,version=?,updatedAt=? WHERE id=?').run(this.redact(shortText(input.title)), dueDate(input.dueDate), randomUUID(), this.now(), id);
      return this.todo(id);
    });
  }
  deleteTodo(id: string, version: string): void {
    this.store.atomic(() => {
      const old = this.todo(id); if (old.version !== version) throw new AppError('todo_stale', 409);
      this.store.db.prepare('INSERT OR IGNORE INTO todo_deletions VALUES(?,?,?)').run(id, randomUUID(), this.now());
      this.store.db.prepare("UPDATE todos SET title='[已删除的待办]',status='cancelled',version=?,updatedAt=? WHERE id=?").run(randomUUID(), this.now(), id);
    });
  }
  proposals(sessionId: string): TodoProposal[] {
    this.store.session(sessionId);
    return this.all('SELECT * FROM todo_proposals WHERE sessionId=? ORDER BY createdAt,rowid', sessionId);
  }
  propose(input: { sessionId: string; title: unknown; dueDate?: unknown; sourceKey: unknown; sourceTurnId?: string | null }): TodoProposal {
    return this.store.atomic(() => this.proposalRecord(input));
  }
  private proposalRecord(input: Parameters<LifeState['propose']>[0]): TodoProposal {
    const title = this.redact(shortText(input.title)), date = dueDate(input.dueDate), sourceKey = this.redact(shortText(input.sourceKey, 160));
    this.source(input.sessionId, input.sourceTurnId ?? null);
    const previous = this.one<TodoProposal>('SELECT * FROM todo_proposals WHERE sessionId=? AND sourceKey=?', input.sessionId, sourceKey);
    if (previous) {
      if (previous.title !== title || previous.dueDate !== date) throw new AppError('proposal_changed', 409);
      return previous;
    }
    const row: TodoProposal = { id: randomUUID(), sessionId: input.sessionId, title, dueDate: date,
      sourceTurnId: input.sourceTurnId ?? null, sourceKey, acceptedTodoId: null, version: randomUUID(), createdAt: this.now() };
    this.store.db.prepare('INSERT INTO todo_proposals VALUES(?,?,?,?,?,?,?,?,?)').run(row.id, row.sessionId, row.title, row.dueDate,
      row.sourceTurnId, row.sourceKey, row.acceptedTodoId, row.version, row.createdAt);
    return row;
  }
  agree(id: string, sessionId: string, version: string): Todo {
    return this.store.atomic(() => {
      this.store.session(sessionId);
      const row = this.one<TodoProposal>('SELECT * FROM todo_proposals WHERE id=? AND sessionId=?', id, sessionId);
      if (!row) throw new AppError('proposal_not_found', 404);
      if (row.version !== version) throw new AppError('proposal_stale', 409);
      if (row.acceptedTodoId) return this.todo(row.acceptedTodoId);
      const todo = this.addTodo({ sessionId, title: row.title, dueDate: row.dueDate, requestKey: `proposal:${row.id}`,
        sourceTurnId: row.sourceTurnId, proposalId: row.id, consent: 'agreement' });
      this.store.db.prepare('UPDATE todo_proposals SET acceptedTodoId=? WHERE id=?').run(todo.id, id);
      return todo;
    });
  }
  revision(): number { return this.one<{ revision: number }>('SELECT COALESCE(MAX(revision),0) AS revision FROM memory_revisions')!.revision; }
  memories(hidden = hiddenConnectorSessions(this.store)): MemoryFact[] {
    return this.all<MemoryFact>("SELECT * FROM memory_facts WHERE status='active' AND (expiresAt IS NULL OR expiresAt>?) ORDER BY key", this.now())
      .filter((row) => !hidden.has(row.sourceSessionId));
  }
  memory(key: string, hidden = hiddenConnectorSessions(this.store)): MemoryFact | undefined {
    const row = this.one<MemoryFact>('SELECT * FROM memory_facts WHERE key=?', key);
    assertConnectorSessionVisible(hidden, row?.sourceSessionId);
    return row;
  }
  writeMemory(input: { key: unknown; value: unknown; sessionId: string; sourceTurnId?: string | null; expectedVersion: string | null; expiresAt?: number | null }): MemoryFact {
    const key = this.redact(shortText(input.key, 80)), value = this.redact(shortText(input.value, 500));
    if (input.expiresAt !== undefined && input.expiresAt !== null && (!Number.isSafeInteger(input.expiresAt) || input.expiresAt <= this.now())) throw new AppError('invalid_expiry');
    const fact = this.store.atomic(() => {
      this.source(input.sessionId, input.sourceTurnId ?? null);
      assertConnectorSessionVisible(hiddenConnectorSessions(this.store), input.sessionId);
      const old = this.memory(key);
      if ((old?.version ?? null) !== input.expectedVersion) throw new AppError('memory_stale', 409);
      if (old) this.barrier(old);
      this.store.db.prepare("INSERT INTO memory_revisions(key,action,at) VALUES(?,'write',?)").run(key, this.now());
      const row: MemoryFact = { key, value, status: 'active', version: randomUUID(), revision: this.revision(), sourceSessionId: input.sessionId,
        sourceTurnId: input.sourceTurnId ?? null, updatedAt: this.now(), expiresAt: input.expiresAt ?? null, scope: 'global' };
      this.store.db.prepare(`INSERT OR REPLACE INTO memory_facts VALUES(?,?,?,?,?,?,?,?,?,?)`).run(row.key, row.value, row.status, row.version,
        row.revision, row.sourceSessionId, row.sourceTurnId, row.updatedAt, row.expiresAt, row.scope);
      return row;
    });
    this.projectMemory();
    return fact;
  }
  forget(key: string, expectedVersion: string, hidden = hiddenConnectorSessions(this.store)): MemoryFact {
    const fact = this.store.atomic(() => {
      const old = this.memory(shortText(key, 80), hidden);
      if (!old || old.version !== expectedVersion) throw new AppError('memory_stale', 409);
      if (old.status === 'forgotten') return old;
      this.barrier(old);
      this.store.db.prepare("INSERT INTO memory_revisions(key,action,at) VALUES(?,'forget',?)").run(key, this.now());
      this.store.db.prepare("UPDATE memory_facts SET value=NULL,status='forgotten',version=?,revision=?,updatedAt=? WHERE key=?")
        .run(randomUUID(), this.revision(), this.now(), key);
      return this.memory(key, hidden)!;
    });
    this.projectMemory();
    return fact;
  }
  private barrier(old: MemoryFact): void {
    this.store.db.prepare('INSERT INTO memory_barriers(key,oldValue,sourceTurnId,at) VALUES(?,?,?,?)').run(old.key, old.value, old.sourceTurnId, this.now());
  }
  /** Old sources remain private history, but cannot repopulate retrieval or effective memory. */
  sanitize(text: string): string {
    return this.memorySanitizer()(text);
  }
  private hiddenMemoryValues(): string[] {
    const active = new Set(this.memories().map((fact) => fact.value));
    return this.all<{ oldValue: string }>(`SELECT oldValue FROM (SELECT oldValue FROM memory_barriers WHERE oldValue IS NOT NULL
      UNION SELECT value AS oldValue FROM memory_facts WHERE expiresAt IS NOT NULL AND expiresAt<=?) ORDER BY length(oldValue) DESC`, this.now())
      .map((row) => row.oldValue).filter((value) => value && !active.has(value));
  }
  private memorySanitizer(hidden = this.hiddenMemoryValues()): (text: string) => string {
    return (text) => {
      for (const value of hidden) text = text.replaceAll(value, '[已更正或忘记]');
      return text;
    };
  }
  protectedPreviewText(value: string): string {
    const hidden = this.hiddenMemoryValues();
    const sanitize = this.memorySanitizer(hidden);
    // Hold back a suffix that could complete a protected literal in the next model chunk.
    let end = value.length;
    for (const literal of [...this.secrets, ...hidden]) {
      for (let length = Math.min(literal.length - 1, value.length); length > value.length - end; length--) {
        if (value.endsWith(literal.slice(0, length))) { end = value.length - length; break; }
      }
    }
    const text = sanitize(this.protectedText(sanitize(value.slice(0, end))));
    end = text.length;
    const last = text.charCodeAt(end - 1);
    return text.slice(0, last >= 0xd800 && last <= 0xdbff ? end - 1 : end);
  }
  private hiddenSources(): Set<string> {
    return new Set(this.all<{ sourceTurnId: string }>('SELECT DISTINCT sourceTurnId FROM memory_barriers WHERE sourceTurnId IS NOT NULL').map((row) => row.sourceTurnId));
  }
  retainedTurnText(row: Pick<TurnRecord, 'id' | 'message' | 'reply'>, hidden = this.hiddenSources(), includeReply = true) {
    if (hidden.has(row.id)) return { message: '[已更正或忘记]', reply: null };
    return { message: this.sanitize(this.protectedText(row.message)), reply: !includeReply || row.reply === null ? null : this.sanitize(this.protectedText(row.reply)) };
  }
  contextVersion(): string {
    const edits = this.all('SELECT turnId,version FROM turn_annotations ORDER BY turnId');
    const deleted = this.all('SELECT id,version FROM sessions WHERE deletedAt IS NOT NULL ORDER BY id');
    // Fact versions are stable across a restore of the same state, unlike SQLite revision numbers.
    const facts = this.all('SELECT key,version,status FROM memory_facts ORDER BY key');
    return createHash('sha256').update(JSON.stringify([facts, this.memories().map((row) => row.version), edits, deleted])).digest('hex');
  }
  replyFilter(): (version: string | null | undefined) => boolean {
    const changed = this.one(`SELECT 1 WHERE EXISTS(SELECT 1 FROM turn_annotations) OR EXISTS(SELECT 1 FROM sessions WHERE deletedAt IS NOT NULL)
      OR EXISTS(SELECT 1 FROM memory_barriers) OR EXISTS(SELECT 1 FROM memory_facts WHERE expiresAt<=?)`, this.now());
    if (!changed) return () => true;
    const current = this.contextVersion();
    return (version) => version === current;
  }
  quoteText(sessionId: string, source: QuoteReference): string | null {
    if (source.kind === 'delivery') {
      try {
        const delivery = this.store.delivery.detail(source.id, sessionId);
        return delivery.status === 'cancelled' ? null : quoteExcerpt(this.sanitize(this.protectedText(delivery.message.text)));
      } catch (error) {
        if (error instanceof AppError && error.status === 404) return null;
        throw error;
      }
    }
    const row = this.one<Pick<TurnRecord, 'id' | 'message' | 'reply'> & { contextVersion: string | null }>(`
      SELECT t.id,t.message,t.reply,c.version AS contextVersion FROM turns t JOIN sessions s ON s.id=t.sessionId
      LEFT JOIN turn_annotations a ON a.turnId=t.id LEFT JOIN turn_contexts c ON c.turnId=t.id
      WHERE t.id=? AND t.sessionId=? AND t.status='completed' AND s.deletedAt IS NULL AND a.deletedAt IS NULL AND a.editedAt IS NULL`, source.id, sessionId);
    if (!row?.reply) return null;
    const { reply } = this.retainedTurnText(row, this.hiddenSources(), this.replyFilter()(row.contextVersion));
    return reply ? quoteReplyPart(reply, source.part) : null;
  }
  /** A copied excerpt must still be available from the original message. */
  conversationExcerpt(session: SessionRecord): string | null {
    return this.conversationExcerpts([session]).get(session.id) ?? null;
  }
  conversationExcerpts(sessions: readonly SessionRecord[]): Map<string, string> {
    const excerpts = new Map<string, string>();
    const copies = sessions.filter((session) => session.carriedContent && session.sourceTurnId && session.sourceSessionId);
    if (!copies.length) return excerpts;
    const ids = [...new Set(copies.map((session) => session.sourceTurnId))];
    const rows = this.all<Pick<TurnRecord, 'id' | 'sessionId' | 'message' | 'reply'> & { replyVersion: string | null }>(`
      SELECT t.id,t.sessionId,t.message,t.reply,c.version AS replyVersion FROM turns t JOIN sessions s ON s.id=t.sessionId
      LEFT JOIN turn_annotations a ON a.turnId=t.id LEFT JOIN turn_contexts c ON c.turnId=t.id
      WHERE t.id IN (SELECT value FROM json_each(?)) AND s.deletedAt IS NULL AND a.deletedAt IS NULL`, JSON.stringify(ids));
    if (!rows.length) return excerpts;
    const sources = new Map(rows.map((row) => [row.id, row]));
    const hidden = this.hiddenSources(), sanitize = this.memorySanitizer();
    let allowReply: ReturnType<LifeState['replyFilter']> | undefined;
    for (const session of copies) {
      const source = sources.get(session.sourceTurnId!);
      if (!source || source.sessionId !== session.sourceSessionId || hidden.has(source.id)) continue;
      const excerpt = sanitize(session.carriedContent!);
      if (sanitize(source.message).includes(excerpt) || (source.reply !== null && sanitize(source.reply).includes(excerpt)
        && (allowReply ??= this.replyFilter())(source.replyVersion))) excerpts.set(session.id, excerpt);
    }
    return excerpts;
  }
  conversationHistory(sessionId: string, beforeTurnId: string, includeSources = false) {
    const session = this.store.session(sessionId), hidden = this.hiddenSources();
    const allowReply = this.replyFilter();
    const entries: { message: string; reply: string | null }[] = [];
    const sources: string[] = [];
    let size = 0;
    const segments: { sessionId: string; beforeTurnId: string; includeCut: number; cutUserOnly: number }[] = [{ sessionId, beforeTurnId, includeCut: 0, cutUserOnly: 0 }];
    const seen = new Set([sessionId]);
    while (true) {
      const branch = this.one<{ parentSessionId: string; beforeTurnId: string; includeCut: number; cutUserOnly: number }>(
        'SELECT parentSessionId,beforeTurnId,includeCut,cutUserOnly FROM conversation_branches WHERE sessionId=?', segments.at(-1)!.sessionId);
      if (!branch) break;
      if (seen.has(branch.parentSessionId) || seen.size >= 100 || ![0, 1].includes(branch.includeCut) ||
          ![0, 1].includes(branch.cutUserOnly) || (branch.cutUserOnly === 1 && branch.includeCut !== 1)) throw new AppError('branch_context_unavailable', 409);
      this.store.session(branch.parentSessionId);
      const cut = this.store.turn(branch.beforeTurnId);
      if (cut.sessionId !== branch.parentSessionId) throw new AppError('branch_context_unavailable', 409);
      seen.add(branch.parentSessionId);
      segments.push({ sessionId: branch.parentSessionId, beforeTurnId: branch.beforeTurnId, includeCut: branch.includeCut, cutUserOnly: branch.cutUserOnly });
    }
    const read = this.store.db.prepare(`SELECT t.*,c.version AS replyContextVersion FROM turns t LEFT JOIN turn_annotations a ON a.turnId=t.id
      LEFT JOIN turn_contexts c ON c.turnId=t.id
      WHERE t.sessionId=? AND (t.rowid<(SELECT rowid FROM turns WHERE id=?) OR (?=1 AND t.id=?)) AND a.deletedAt IS NULL
        AND NOT EXISTS (SELECT 1 FROM workspace_rewind_requests WHERE job=t.id)
        AND NOT EXISTS (SELECT 1 FROM turn_supersessions e JOIN turns replacement ON replacement.id=e.replacement
          WHERE e.source=t.id AND (?=1 OR replacement.rowid<(SELECT rowid FROM turns WHERE id=?) OR (?=1 AND replacement.id=?)))
        AND (t.status='completed' OR a.editedAt IS NOT NULL) ORDER BY t.rowid DESC`);
    history: for (const segment of segments) {
      for (const raw of read.iterate(segment.sessionId, segment.beforeTurnId, segment.includeCut, segment.beforeTurnId,
        Number(segment.sessionId===sessionId), segment.beforeTurnId, segment.includeCut, segment.beforeTurnId)) {
        const row = raw as unknown as TurnRecord & { replyContextVersion: string | null };
        if (hidden.has(row.id)) continue;
        const retained = this.retainedTurnText(row, hidden, allowReply(row.replyContextVersion));
        const entry = segment.cutUserOnly === 1 && row.id === segment.beforeTurnId ? { ...retained, reply: null } : retained;
        const length = Buffer.byteLength(JSON.stringify(entry));
        if (size + length > 64 * 1024 || entries.length === 100) break history;
        entries.push(entry);
        sources.push(row.id);
        size += length;
      }
    }
    return { excerpt: this.conversationExcerpt(session), entries: entries.reverse(), ...(includeSources ? { sources: sources.reverse() } : {}) };
  }
  search(query: unknown, sessionId?: string, actor?: string) {
    const term = shortText(query, 100);
    if (sessionId) this.store.session(sessionId);
    const hidden = this.hiddenSources(), allowReply = this.replyFilter();
    const protectedSessions = hiddenConnectorSessions(this.store, actor);
    return this.all<TurnRecord & { title: string; replyContextVersion: string | null }>(`SELECT t.*,s.title,c.version AS replyContextVersion
      FROM turns t JOIN sessions s ON s.id=t.sessionId LEFT JOIN turn_contexts c ON c.turnId=t.id
      WHERE s.deletedAt IS NULL AND t.id NOT IN (SELECT turnId FROM turn_annotations WHERE deletedAt IS NOT NULL)
        AND NOT EXISTS (SELECT 1 FROM turn_supersessions WHERE source=t.id)
        AND NOT EXISTS (SELECT 1 FROM workspace_rewind_requests WHERE job=t.id)
        ${sessionId ? 'AND s.id=?' : ''} ORDER BY t.createdAt DESC,t.rowid DESC`, ...(sessionId ? [sessionId] : []))
      .filter((row) => !protectedSessions.has(row.sessionId) && !hidden.has(row.id)).map((row) => ({ sessionId: row.sessionId, turnId: row.id,
        message: this.sanitize(row.message), reply: allowReply(row.replyContextVersion) ? this.sanitize(row.reply ?? '') : '',
        source: `/v1/sessions/${row.sessionId}`, createdAt: row.createdAt, title: this.sanitize(row.title) }))
      .filter((row) => row.message.includes(term) || row.reply.includes(term) || row.title.includes(term)).slice(0, 30);
  }
  rememberRead(turnId: string): number {
    const revision = this.revision();
    this.store.db.prepare('INSERT OR REPLACE INTO turn_memory_versions VALUES(?,?)').run(turnId, revision);
    return revision;
  }
  assertCurrent(turnId: string): void {
    if (this.one<{ revision: number }>('SELECT revision FROM turn_memory_versions WHERE turnId=?', turnId)?.revision !== this.revision()) throw new AppError('memory_changed_read_again', 409);
  }
  memoryView(hidden?: ReadonlySet<string>) {
    return { revision: this.revision(), facts: this.memories(hidden), scope: 'global', file: 'control/MEMORY.md' };
  }
  private projectMemory(): void {
    // Keep shared Host/controller projections ordered with memory commits across connections.
    this.store.atomic(() => {
      const path = join(this.store.dataDir, 'control', 'MEMORY.md'), temporary = `${path}.${randomUUID()}.tmp`;
      const lines = this.memories().map((fact) => `## ${fact.key}\n\n${fact.value}\n\n版本：${fact.version} · 更新时间：${new Date(fact.updatedAt).toISOString()}\n来源：${fact.sourceSessionId}${fact.sourceTurnId ? ` / ${fact.sourceTurnId}` : ''} · 范围：global${fact.expiresAt ? ` · 有效至：${new Date(fact.expiresAt).toISOString()}` : ''}\n`);
      writeFileSync(temporary, `# MUSE LOCAL 记忆\n\n版本：${this.revision()}。由控制库生成；请在页面或对话中更正，旧文件不会自动导入。\n\n${lines.join('\n')}`, { mode: 0o600 });
      renameSync(temporary, path);
    });
  }
  deletionPlan(sessionId: string) {
    const session = this.store.session(sessionId);
    if (session.kind === 'main') throw new AppError('main_session_protected', 409);
    const todos = this.todos(sessionId).filter((row) => row.status === 'open');
    const turns = this.store.turns(sessionId).filter((row) => ['running', 'queued'].includes(row.status));
    const operations = this.all<{ id: string; status: string; turnId: string }>("SELECT id,status,turnId FROM operations WHERE sessionId=? AND status IN ('checking','waiting_approval','running','unknown') ORDER BY rowid", sessionId);
    const reminders = this.all<{ id: string; version: string; payload: string }>('SELECT id,version,payload FROM classroom_reminders WHERE sessionId=? AND enabled=1 ORDER BY rowid', sessionId)
      .map((row) => ({ id: row.id, version: row.version, building: (JSON.parse(row.payload) as { building: string }).building }));
    const deliveries = this.all<{ id: string; status: string }>(`SELECT o.id,o.status FROM delivery_outbox o JOIN delivery_messages m ON m.id=o.messageId
      WHERE m.sessionId=? AND o.status IN ('pending','attempting','accepted') ORDER BY o.rowid`, sessionId);
    const monitors = this.all<{ id: string; version: string }>("SELECT id,version FROM subscriptions WHERE sessionId=? AND status='active' ORDER BY rowid", sessionId);
    const browsers = this.all<{ id: string; version: string; status: string }>("SELECT id,version,status FROM browser_tasks WHERE sessionId=? AND status!='cancelled' ORDER BY rowid", sessionId);
    const development = this.all<{ id: string; version: string; status: string }>("SELECT id,version,status FROM development_tasks WHERE sessionId=? AND status NOT IN ('confirmed','stopped') ORDER BY rowid", sessionId);
    const wakeRules = this.all<{ id: string; version: string }>("SELECT id,version FROM wake_rules WHERE sessionId=? AND status='active' ORDER BY rowid", sessionId);
    const wakeOccurrences = this.all<{ id: string; status: string }>("SELECT id,status FROM wake_occurrences WHERE sessionId=? AND status IN ('pending','dispatching','received','unknown','held') ORDER BY rowid", sessionId);
    const version = createHash('sha256').update(JSON.stringify({ session: session.version, todos, turns, operations, reminders, deliveries, monitors, browsers, development, wakeRules, wakeOccurrences })).digest('hex');
    return { sessionId, version, todos, turns, operations, reminders, deliveries, monitors, browsers, development, wakeRules, wakeOccurrences, requiresConfirmation: true,
      consequence: '删除会隐藏这段聊天并停止列出的未完成工作。已发生的文件改动仍需核对；长期记忆需另行忘记。' };
  }
  deleteSession(sessionId: string, version: string, decision: unknown): void {
    this.store.atomic(() => {
      const plan = this.deletionPlan(sessionId);
      if (plan.version !== version || decision !== 'delete_and_cancel') throw new AppError('deletion_stale_or_unconfirmed', 409);
      for (const turn of plan.turns) this.store.cancelTurn(turn.id);
      for (const todo of plan.todos) this.setTodo(todo.id, 'cancelled', todo.version);
      this.store.db.prepare('UPDATE classroom_reminders SET enabled=0,version=? WHERE sessionId=? AND enabled=1').run(randomUUID(), sessionId);
      this.store.db.prepare("UPDATE subscriptions SET status='cancelled',version=? WHERE sessionId=? AND status='active'").run(randomUUID(), sessionId);
      this.store.db.prepare("UPDATE browser_tasks SET status='cancelled',version=? WHERE sessionId=? AND status!='cancelled'").run(randomUUID(), sessionId);
      this.store.db.prepare("UPDATE development_tasks SET status='stopped',version=? WHERE sessionId=? AND status!='stopped'").run(randomUUID(), sessionId);
      this.store.db.prepare("UPDATE development_instructions SET status=CASE WHEN status='queued' THEN 'cancelled' ELSE 'unknown' END WHERE taskId IN (SELECT id FROM development_tasks WHERE sessionId=?) AND status IN ('queued','dispatching')").run(sessionId);
      this.store.db.prepare("UPDATE wake_rules SET status='paused' WHERE sessionId=?").run(sessionId);
      this.store.db.prepare("UPDATE wake_occurrences SET status='cancelled',reason='conversation_deleted' WHERE sessionId=? AND status='pending'").run(sessionId);
      this.store.db.prepare("UPDATE wake_occurrences SET status='unknown',reason='conversation_deleted' WHERE sessionId=? AND status='dispatching'").run(sessionId);
      this.store.db.prepare("UPDATE wake_occurrences SET status='held',reason='conversation_deleted' WHERE sessionId=? AND status='received'").run(sessionId);
      for (const delivery of plan.deliveries) this.store.db.prepare("UPDATE delivery_outbox SET status='cancelled',leaseUntil=NULL WHERE id=?").run(delivery.id);
      this.store.db.prepare('UPDATE sessions SET deletedAt=?,version=? WHERE id=?').run(this.now(), randomUUID(), sessionId);
    });
  }
  /** Boundary consumed by later file exporters/backups. Excludes temp/deleted chats and invalidated facts. */
  ordinarySnapshot(sessionId?: string) {
    if (sessionId) this.store.session(sessionId);
    const hidden = this.hiddenSources(), allowReply = this.replyFilter();
    const protectedSessions = hiddenConnectorSessions(this.store);
    if (sessionId && protectedSessions.has(sessionId)) throw new AppError('connector_export_unavailable', 409);
    return { schemaVersion: 1, scope: 'ordinary', recoverableBackup: false, includesDeliveredFiles: false, memoryRevision: this.revision(),
      sessions: this.all<ReturnType<StateStore['session']>>('SELECT * FROM sessions WHERE deletedAt IS NULL ORDER BY createdAt,rowid')
        .filter((row) => !protectedSessions.has(row.id) && (!sessionId || row.id === sessionId)).map((session) => ({
        ...session, title: this.sanitize(session.title), carriedContent: this.conversationExcerpt(session),
        turns: this.all<TurnRecord & { contextVersion: string | null }>(`SELECT t.*,c.version AS contextVersion FROM turns t LEFT JOIN turn_contexts c ON c.turnId=t.id
          WHERE t.sessionId=? AND t.id NOT IN (SELECT turnId FROM turn_annotations WHERE deletedAt IS NOT NULL)
            AND NOT EXISTS (SELECT 1 FROM workspace_rewind_requests WHERE job=t.id)
            AND NOT EXISTS (SELECT 1 FROM turn_supersessions WHERE source=t.id) ORDER BY t.createdAt,t.rowid`, session.id)
          .map(({ contextVersion, ...turn }) => ({ ...turn, ...this.retainedTurnText(turn, hidden, allowReply(contextVersion)) })),
      })), todos: this.todos().filter((row) => !protectedSessions.has(row.sessionId) && (!sessionId || row.sessionId === sessionId))
        .map((row) => ({ ...row, title: this.sanitize(row.title) })),
      proposals: this.all<TodoProposal>(`SELECT p.* FROM todo_proposals p JOIN sessions s ON s.id=p.sessionId WHERE s.deletedAt IS NULL ${sessionId ? 'AND s.id=?' : ''} ORDER BY p.rowid`, ...(sessionId ? [sessionId] : []))
        .filter((row) => !protectedSessions.has(row.sessionId)).map((row) => ({ ...row, title: this.sanitize(row.title) })),
      memories: this.memories(protectedSessions).filter((row) => !sessionId || row.sourceSessionId === sessionId),
      deletedSessions: this.all<{ id: string; deletedAt: number; version: string }>('SELECT id,deletedAt,version FROM sessions WHERE deletedAt IS NOT NULL')
        .filter((row) => !protectedSessions.has(row.id)),
      forgottenKeys: this.all<{ key: string; version: string; revision: number; sourceSessionId: string }>(
        "SELECT key,version,revision,sourceSessionId FROM memory_facts WHERE status='forgotten'")
        .filter((row) => !protectedSessions.has(row.sourceSessionId)).map(({ sourceSessionId: _, ...row }) => row) };
  }
}
