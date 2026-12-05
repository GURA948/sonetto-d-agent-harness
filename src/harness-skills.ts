import { initializeHarnessSkillsSchema } from './project-harness-schema.js';
import { randomUUID } from 'node:crypto';
import { AppError } from './errors.js';
import { hashBytes } from './safe-archive.js';
import type { StateStore } from './state.js';

export type SkillAuthor = 'Sonetto' | 'Vertin' | 'gura';
export type MemberSkillSnapshot = { name:string; description:string; version:string; scope:'project'|'gura'; content:string };
type Candidate = {
  id:string; version:string; name:string; description:string; content:string; author:SkillAuthor;
  scope:string; project:string; originProject:string; sourceTurn:string; session:string; evidence:string;
  status:'awaiting_delivery'|'pending'|'held'|'changes_requested'|'approved'|'denied'; feedback:string|null;
};
const skillName = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
function text(value: unknown, length: number) {
  if (typeof value!=='string' || !value.trim() || value.length>length || value.includes('\0')) throw new AppError('invalid_skill_candidate');
  return value.trim();
}

export class HarnessSkills {
  constructor(private store: StateStore, private clean: (value:string)=>string) {
    initializeHarnessSkillsSchema(store.db);
  }

  propose(author:SkillAuthor, project:string, sourceTurn:string, request:string, input:Record<string,unknown>) {
    const name=text(input.name,64), description=this.clean(text(input.description,240)), content=this.clean(text(input.content,10000));
    const evidence=this.clean(text(input.evidence,800));
    const defaultScope=author==='gura' ? 'project' : 'role';
    const requested=input.scope ?? defaultScope;
    if (!skillName.test(name) || (requested!==defaultScope && requested!=='shared'))
      throw new AppError('invalid_skill_candidate');
    const scope = requested==='shared' ? (author==='gura' ? 'gura' : 'assistants') : requested==='project' ? 'project' : author;
    const targetProject=scope==='project' ? project : '';
    const fingerprint=hashBytes(JSON.stringify([name,description,content,evidence,scope,targetProject]));
    const previous=this.store.db.prepare('SELECT fingerprint,id,version FROM harness_skill_receipts WHERE source=? AND request=?').get(sourceTurn,request);
    if (previous) {
      if (previous.fingerprint!==fingerprint) throw new AppError('message_request_conflict',409);
      return { id:previous.id,version:previous.version,accepted:true };
    }
    const evidenceRow=this.store.db.prepare(`SELECT id,name FROM harness_activity WHERE job=? AND kind='tool' AND ended IS NOT NULL AND failed=0
      AND name NOT IN ('propose_harness_skill','read_harness_skill','report_harness_feedback') ORDER BY seq DESC LIMIT 1`).get(sourceTurn);
    if (!evidenceRow) throw new AppError('skill_evidence_unavailable',409);
    const existing=this.store.db.prepare(`SELECT id,status,author,feedback,sourceTurn FROM harness_skill_reviews WHERE scope=? AND project=? AND name=?
      AND status IN ('awaiting_delivery','pending','held','changes_requested')`).get(scope,targetProject,name);
    if (existing && (existing.status!=='changes_requested' || existing.author!==author))
      throw new AppError('skill_review_exists',409);
    const id=String(existing?.id ?? randomUUID()), version=randomUUID(), source=this.store.turn(sourceTurn);
    const status=author==='gura' ? 'awaiting_delivery' : 'pending';
    const detail=JSON.stringify({ summary:evidence,tool:evidenceRow.name,activityId:evidenceRow.id });
    this.store.db.prepare(`INSERT INTO harness_skill_reviews VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET version=excluded.version,description=excluded.description,content=excluded.content,
      originProject=excluded.originProject,sourceTurn=excluded.sourceTurn,session=excluded.session,evidence=excluded.evidence,status=excluded.status`)
      .run(id,version,name,description,content,author,scope,targetProject,project,sourceTurn,source.sessionId,detail,status,existing?.feedback ?? null);
    this.store.db.prepare('INSERT INTO harness_skill_receipts VALUES(?,?,?,?,?)').run(sourceTurn,request,fingerprint,id,version);
    this.store.touchTurn(sourceTurn);
    if (existing && existing.sourceTurn!==sourceTurn) this.store.touchTurn(String(existing.sourceTurn));
    return { id,version,accepted:true };
  }

  release(project:string) {
    const released=this.store.db.prepare(`UPDATE harness_skill_reviews SET status='pending'
      WHERE originProject=? AND status='awaiting_delivery'
      AND EXISTS(SELECT 1 FROM turns t WHERE t.id=sourceTurn AND t.status='completed')
      AND NOT EXISTS(SELECT 1 FROM harness_delivery_plans d WHERE d.source=sourceTurn AND d.delivered IS NULL)
      RETURNING sourceTurn`).all(project);
    for (const item of released) this.store.touchTurn(String(item.sourceTurn));
  }

  private visible(id?:string, turn?:string, session?:string) {
    return this.store.db.prepare(`SELECT review.* FROM harness_skill_reviews review
      JOIN sessions s ON s.id=review.session JOIN turns t ON t.id=review.sourceTurn AND t.sessionId=review.session
      LEFT JOIN turn_annotations a ON a.turnId=t.id
      WHERE s.deletedAt IS NULL AND s.archived=0 AND a.deletedAt IS NULL AND a.editedAt IS NULL
      AND (? IS NULL OR review.id=?) AND (? IS NULL OR review.sourceTurn=?) AND (? IS NULL OR review.session=?)
      ORDER BY review.rowid DESC`).all(id??null,id??null,turn??null,turn??null,session??null,session??null) as Candidate[];
  }

  private projection(row:Candidate) {
    const {session, sourceTurn, evidence, ...candidate}=row;
    const actionable=row.status==='pending'||row.status==='held';
    return { ...candidate, evidence:JSON.parse(evidence) as {summary:string;tool:string;activityId:string},
      sessionId:session,threadId:session,turnId:sourceTurn,kind:'skill' as const,origin:'server' as const,
      attentionMode:'background' as const,presentation:'nonblocking' as const,canApprove:actionable,canDeny:actionable };
  }

  pending(session?:string) {
    return this.visible(undefined,undefined,session).filter(row=>['pending','held'].includes(row.status)).map(row=>this.projection(row));
  }

  forTurn(turn:string) {
    return this.visible(undefined,turn).filter(row=>row.status!=='awaiting_delivery').map(row=>this.projection(row));
  }

  approval(id:string, sessionId?:string, turnId?:string) {
    const row=this.visible(id)[0];
    if (!row || row.status==='awaiting_delivery') return;
    if (sessionId!==undefined && (sessionId!==row.session || turnId!==row.sourceTurn)) throw new AppError('approval_not_found',404);
    return this.projection(row);
  }

  decide(id:string, input:Record<string,unknown>) {
    if (Object.keys(input).some(key=>!['sessionId','version','decision','feedback','activeVersion'].includes(key)))
      throw new AppError('invalid_decision');
    return this.store.atomic(() => {
      const row=this.visible(id)[0];
      if (!row || input.sessionId!==row.session) throw new AppError('approval_not_found',404);
      if (input.version!==row.version) throw new AppError('approval_stale',409);
      if (input.decision==='restore') {
        const active=this.store.db.prepare('SELECT version FROM harness_skill_active WHERE scope=? AND project=? AND name=?')
          .get(row.scope,row.project,row.name);
        if (row.status!=='approved' || !active || active.version!==input.activeVersion) throw new AppError('approval_stale',409);
        this.activate(row);
        this.store.touchTurn(row.sourceTurn);
        return this.projection(row);
      }
      if (!['pending','held'].includes(row.status)) throw new AppError('approval_stale',409);
      const decision=input.decision;
      if (decision!=='approve' && decision!=='deny' && decision!=='hold' && decision!=='revise') throw new AppError('invalid_decision');
      const status=decision==='approve' ? 'approved' : decision==='deny' ? 'denied' : decision==='hold' ? 'held' : 'changes_requested';
      const feedback=decision==='revise' ? this.clean(text(input.feedback,1600)) : row.feedback;
      if (status==='approved') {
        this.store.db.prepare('INSERT INTO harness_skill_versions VALUES(?,?,?,?,?,?)')
          .run(row.version,row.name,row.description,row.content,row.scope,row.project);
        this.activate(row);
      }
      this.store.db.prepare('UPDATE harness_skill_reviews SET status=?,feedback=? WHERE id=?').run(status,feedback,id);
      this.store.touchTurn(row.sourceTurn);
      return this.projection({...row,status,feedback});
    });
  }

  private activate(row:Candidate) {
    this.store.db.prepare(`INSERT INTO harness_skill_active VALUES(?,?,?,?)
      ON CONFLICT(scope,project,name) DO UPDATE SET version=excluded.version`).run(row.scope,row.project,row.name,row.version);
  }

  revisionRequests(author:SkillAuthor, project:string) {
    return this.store.db.prepare(`SELECT id,name,scope,feedback FROM harness_skill_reviews
      WHERE author=? AND originProject=? AND status='changes_requested' ORDER BY rowid DESC LIMIT 8`).all(author,project);
  }

  memberSnapshots(project:string, versions:unknown): MemberSkillSnapshot[] {
    if (!Array.isArray(versions) || versions.length > 32 ||
        versions.some(version=>typeof version!=='string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(version)))
      throw new AppError('invalid_role_skills');
    const read = this.store.db.prepare(`SELECT name,description,version,scope,content FROM harness_skill_versions
      WHERE version=? AND (scope='gura' OR (scope='project' AND project=?))`);
    const names = new Set<string>();
    return versions.map(version=>{
      const skill = read.get(version,project) as MemberSkillSnapshot | undefined;
      if (!skill) throw new AppError('role_skill_unavailable',409);
      if (names.has(skill.name)) throw new AppError('invalid_role_skills');
      names.add(skill.name);
      return skill;
    }).sort((left,right)=>left.name.localeCompare(right.name));
  }

  catalog(author:SkillAuthor, project:string, name?:string) {
    const shared=author==='gura' ? 'gura' : 'assistants';
    const rows=this.store.db.prepare(`SELECT v.name,v.description,v.version,v.scope,${name ? 'v.content' : 'NULL AS content'} FROM harness_skill_active a
      JOIN harness_skill_versions v ON v.version=a.version
      WHERE (v.scope IN (?,?) OR (v.scope='project' AND ?='gura' AND v.project=?)) AND (? IS NULL OR v.name=?)
      ORDER BY CASE v.scope WHEN 'project' THEN 0 WHEN ? THEN 1 ELSE 2 END,v.name LIMIT 32`)
      .all(author,shared,author,project,name??null,name??null,author);
    return [...new Map(rows.reverse().map(row=>[row.name,row])).values()];
  }
}
