import { initializeAssistantChatsSchema } from './project-harness-schema.js';
import type { SessionRecord, StateStore } from './state.js';
import { AppError } from './errors.js';
import { hashBytes } from './safe-archive.js';

export type Assistant = 'Sonetto' | 'Vertin';
export const assistants = ['Sonetto', 'Vertin'] as const;
export const assistantQueue = '@secretaries';
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
type SideChat = { session: string; assistant: Assistant; main: string; fingerprint: string };

export class AssistantChats {
  constructor(private store: StateStore, private clean: (text: string) => string) {
    initializeAssistantChatsSchema(store.db);
  }

  roots() {
    return this.store.db.prepare('SELECT session,assistant FROM harness_chats WHERE project=?')
      .all(assistantQueue) as { session: string; assistant: Assistant }[];
  }

  sides() {
    return this.store.db.prepare(`SELECT side.session,side.assistant,side.main,side.fingerprint FROM harness_assistant_sides side
      JOIN sessions s ON s.id=side.session WHERE s.deletedAt IS NULL`).all() as SideChat[];
  }

  create({ role, title, requestId }: Record<string, unknown>): { session:SessionRecord; role:Assistant } {
    if ((role!=='Sonetto' && role!=='Vertin') || typeof requestId!=='string' || !uuid.test(requestId) ||
        (title!==undefined && (typeof title!=='string' || !title.trim() || title.length>80 || title.includes('\0'))))
      throw new AppError('invalid_session');
    const main = this.roots().find(item => item.assistant===role)?.session;
    if (!main) throw new AppError('not_found',404);
    const fingerprint = hashBytes(JSON.stringify([role,title]));
    return this.store.atomic(() => {
      const existing = this.store.db.prepare('SELECT session,fingerprint FROM harness_assistant_sides WHERE assistant=? AND request=?').get(role,requestId);
      if (existing) {
        if (existing.fingerprint!==fingerprint) throw new AppError('message_request_conflict',409);
        return { session: this.store.session(String(existing.session)), role };
      }
      this.live(main);
      const session = this.store.createSession({ kind:'side', title:this.clean(typeof title==='string' ? title.trim() : role+' · 新侧聊') });
      this.store.db.prepare('INSERT INTO harness_assistant_sides VALUES(?,?,?,?,?)').run(session.id,role,main,requestId,fingerprint);
      return { session, role };
    });
  }

  identity(session: string) {
    const main = this.roots().find(item => item.session===session);
    if (main) return { role:main.assistant, kind:'main' as const, mainSessionId:session };
    const side = this.store.db.prepare('SELECT assistant,main FROM harness_assistant_sides WHERE session=?').get(session);
    if (side) return { role:side.assistant as Assistant, kind:'side' as const, mainSessionId:String(side.main) };
  }

  creationReceipt(role:Assistant, mainSessionId:string, requestId:string) {
    const row=this.store.db.prepare('SELECT session FROM harness_assistant_sides WHERE assistant=? AND main=? AND request=?')
      .get(role,mainSessionId,requestId);
    return typeof row?.session==='string' ? row.session : null;
  }

  private live(id: string) {
    const session = this.store.session(id);
    if (session.archived) throw new AppError('session_archived',409);
    return session;
  }

  list(source: string) {
    const identity = this.identity(source);
    if (!identity) throw new AppError('not_found',404);
    const rows = this.store.db.prepare(`SELECT s.id,s.title FROM sessions s
      LEFT JOIN harness_assistant_sides side ON side.session=s.id
      WHERE s.archived=0 AND s.deletedAt IS NULL AND s.id<>? AND (s.id=? OR (?=1 AND side.main=?))
      ORDER BY s.createdAt DESC,s.rowid DESC LIMIT 30`)
      .all(source,identity.mainSessionId,Number(identity.kind==='main'),identity.mainSessionId);
    return { sessions:rows };
  }

  assertRelated(source: string, target: unknown) {
    if (typeof target!=='string' || !uuid.test(target) || target===source) throw new AppError('invalid_session');
    const from = this.identity(source), to = this.identity(target);
    if (!from || !to || from.role!==to.role || from.mainSessionId!==to.mainSessionId || from.kind===to.kind)
      throw new AppError('not_found',404);
    this.live(source);
    return this.live(target);
  }

  read(source: string, target: unknown) {
    const session = this.assertRelated(source,target);
    const turns = this.store.db.prepare(`SELECT t.id,t.status,t.message,CASE WHEN mark.editedAt IS NULL THEN
        CASE WHEN job.id IS NULL THEN t.reply ELSE result.output END END AS reply
      FROM turns t LEFT JOIN turn_annotations mark ON mark.turnId=t.id
      LEFT JOIN harness_jobs job ON job.id=t.id
      LEFT JOIN harness_activity result ON result.job=job.id AND result.id='final'
      WHERE t.sessionId=? AND mark.deletedAt IS NULL
      AND NOT EXISTS(SELECT 1 FROM harness_assistant_messages m WHERE m.targetTurn=t.id)
      ORDER BY t.rowid DESC LIMIT 6`).all(session.id).reverse().map(row=>({
        id:row.id,status:row.status,message:this.clean(String(row.message)).slice(0,600),
        reply:row.reply===null ? null : this.clean(String(row.reply)).slice(0,800),
      }));
    return { sessionId:session.id,title:session.title,turns };
  }

  sourceOf(turn: string) {
    return this.store.db.prepare('SELECT sourceTurn,sourceSession FROM harness_assistant_messages WHERE targetTurn=?')
      .get(turn) as { sourceTurn:string;sourceSession:string } | undefined;
  }

  record(target: string, sourceTurn: string, sourceSession: string) {
    this.store.db.prepare('INSERT OR IGNORE INTO harness_assistant_messages VALUES(?,?,?)').run(target,sourceTurn,sourceSession);
  }
}
