import type { DatabaseSync } from 'node:sqlite';
import { AppError } from './errors.js';
import { admissionUuid, directoryDigest, readFrozenAdmission, type FrozenAdmission } from './project-admission.js';

const starts='harness_team_work_starts';
const commands='harness_team_work_commands';
const dispatches='harness_team_work_dispatches';
export const teamWorkWaits='harness_team_work_waits';
export const teamWorkTables=[starts,commands,dispatches,teamWorkWaits] as const;
export const teamWorkRequestUuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export type TeamWorkScope={actor:string;project:string;root:string;session:string;configuration:FrozenAdmission};
export type TeamWorkSource='user'|'leader'|'sonetto'|'workflow'|'history';
export type TeamWorkStart={requestId:string|null;source:TeamWorkSource;sourceTurnId:string;startedAt:number};
export type TeamWorkState={version:1;phase:'draft'|'discussion'|'started'|'unavailable';start:TeamWorkStart|null};
type TeamWorkReceipt={requestId:string;sessionId:string;turnId:string|null;teamWork:TeamWorkState};
type Row=Record<string,unknown>;

export function teamWorkObject(value:unknown,keys:string[]) {
  if (!value || typeof value!=='object' || Array.isArray(value) || Object.keys(value).length!==keys.length ||
      !keys.every(key=>Object.hasOwn(value,key))) throw new AppError('invalid_team_work');
  return value as Row;
}

export function initializeTeamWorkSchema(db:DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS ${starts}(session TEXT PRIMARY KEY NOT NULL,actor TEXT NOT NULL,project TEXT NOT NULL,
    root TEXT NOT NULL,leader TEXT NOT NULL,templateId TEXT NOT NULL,templateVersion TEXT NOT NULL,requestId TEXT,
    source TEXT NOT NULL CHECK(source IN ('user','leader','sonetto','workflow','history')),sourceTurnId TEXT NOT NULL,startedAt INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS ${commands}(actor TEXT NOT NULL,session TEXT NOT NULL,requestId TEXT NOT NULL,fingerprint TEXT NOT NULL,
    turnId TEXT,PRIMARY KEY(actor,session,requestId),UNIQUE(actor,requestId));
  CREATE TABLE IF NOT EXISTS ${dispatches}(source TEXT NOT NULL,requestId TEXT NOT NULL,fingerprint TEXT NOT NULL,actor TEXT NOT NULL,
    session TEXT NOT NULL,turn TEXT NOT NULL,actionId TEXT,action TEXT NOT NULL,result TEXT NOT NULL,
    PRIMARY KEY(source,requestId),UNIQUE(actor,requestId));
  CREATE TABLE IF NOT EXISTS ${teamWorkWaits}(turnId TEXT PRIMARY KEY NOT NULL,sessionId TEXT NOT NULL,
    admissionOrder INTEGER NOT NULL);`);
}

export class ProjectTeamWork {
  constructor(private readonly db:DatabaseSync) {}

  private startRecord(scope:TeamWorkScope) {
    const saved=this.db.prepare(`SELECT requestId,source,sourceTurnId,startedAt FROM ${starts} WHERE session=? AND actor=?`)
      .get(scope.session,scope.actor) as TeamWorkStart|undefined;
    if (saved) return saved;
    const history=this.db.prepare(`
      SELECT t.id AS sourceTurnId,t.createdAt AS startedAt FROM harness_role_tasks r JOIN turns t ON t.id=r.sourceTurn
        WHERE r.actor=? AND r.project=? AND r.sourceSession=?
      UNION ALL
      SELECT t.id,t.createdAt FROM harness_workflow_runs r JOIN turns t ON t.id=r.sourceTurn
        WHERE r.actor=? AND r.project=? AND r.session=?
      ORDER BY startedAt,sourceTurnId LIMIT 1`).get(scope.actor,scope.project,scope.session,scope.actor,scope.project,scope.session);
    return history ? {requestId:null,source:'history' as const,sourceTurnId:String(history.sourceTurnId),startedAt:Number(history.startedAt)} : null;
  }
  state(scope:TeamWorkScope):TeamWorkState {
    const start=scope.configuration.template && this.startRecord(scope);
    return {version:1,phase:start ? 'started' : scope.configuration.template ? 'discussion' : 'unavailable',start};
  }
  start(scope:TeamWorkScope,leader:string,requestId:string,source:Exclude<TeamWorkSource,'history'>,sourceTurnId:string) {
    const template=scope.configuration.template;
    if (!template) throw new AppError('team_work_template_required',409);
    if (!this.startRecord(scope)) this.db.prepare(`INSERT INTO ${starts} VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
      .run(scope.session,scope.actor,scope.project,scope.root,leader,template.id,template.version,requestId,source,sourceTurnId,Date.now());
    return this.state(scope);
  }
  assertCommandScope(actor:string,session:string,requestId:string) {
    const saved=this.db.prepare(`SELECT session FROM ${commands} WHERE actor=? AND requestId=?`).get(actor,requestId);
    if (saved && saved.session!==session) throw new AppError('team_work_not_found',404);
  }
  receipt(scope:TeamWorkScope,requestId:string,fingerprint?:string):TeamWorkReceipt|null {
    const prior=this.db.prepare(`SELECT session,fingerprint,turnId FROM ${commands} WHERE actor=? AND requestId=?`)
      .get(scope.actor,requestId);
    if (!prior) return null;
    if (prior.session!==scope.session) {
      if (fingerprint!==undefined) throw new AppError('team_work_not_found',404);
      return null;
    }
    if (fingerprint!==undefined && prior.fingerprint!==fingerprint) throw new AppError('message_request_conflict',409);
    return {requestId,sessionId:scope.session,turnId:prior.turnId===null ? null : String(prior.turnId),teamWork:this.state(scope)};
  }
  record(scope:TeamWorkScope,requestId:string,fingerprint:string,turnId:string|null) {
    this.db.prepare(`INSERT INTO ${commands} VALUES(?,?,?,?,?)`).run(scope.actor,scope.session,requestId,fingerprint,turnId);
    return this.receipt(scope,requestId)!;
  }
  notice(session:string,turnId:string) {
    return Boolean(this.db.prepare(`SELECT 1 FROM ${commands} WHERE session=? AND turnId=?`).get(session,turnId));
  }
  wait(session:string,turnId:string,order:number) {
    this.db.prepare(`INSERT INTO ${teamWorkWaits} VALUES(?,?,?)`).run(turnId,session,order);
  }
  waitingOrder(session:string) {
    return this.db.prepare(`SELECT min(admissionOrder) AS position FROM ${teamWorkWaits} WHERE sessionId=?`).get(session)?.position;
  }
  readyCandidates(project:string,actor:string) {
    return this.db.prepare(`SELECT w.turnId,w.sessionId,w.admissionOrder FROM ${teamWorkWaits} w
      JOIN harness_manager_forwards f ON f.job=w.turnId AND f.pending=1 JOIN harness_jobs j ON j.id=w.turnId
      JOIN sessions s ON s.id=w.sessionId AND s.archived=0 AND s.deletedAt IS NULL
      JOIN harness_project_admissions a ON a.sessionId=w.sessionId AND a.actor=?
      JOIN harness_windows_projects p ON p.rootSessionId=a.rootSessionId AND p.owner=a.actor AND p.project=j.project
      WHERE p.project=? AND j.assistant='Vertin'
      ORDER BY w.admissionOrder`).all(actor,project);
  }
  release(turnId:string) {
    return this.db.prepare(`DELETE FROM ${teamWorkWaits} WHERE turnId=?`).run(turnId).changes===1;
  }
  dispatchForOwner(actor:string,requestId:string) {
    return this.db.prepare(`SELECT * FROM ${dispatches} WHERE actor=? AND requestId=?`).get(actor,requestId);
  }
  recordDispatch(source:string,requestId:string,fingerprint:string,actor:string,session:string,turn:string,actionId:string|null,
    action:object,result:object) {
    this.db.prepare(`INSERT INTO ${dispatches} VALUES(?,?,?,?,?,?,?,?,?)`)
      .run(source,requestId,fingerprint,actor,session,turn,actionId,JSON.stringify(action),JSON.stringify(result));
  }
}

export function validateTeamWorkBackup(tables:Record<string,Row[]>,actor:string|undefined) {
  const invalid=()=>{throw new AppError('backup_data_invalid');};
  const turns=new Map(tables.turns!.map(row=>[row.id,row]));
  const admissions=new Map(tables.harness_project_admissions!.map(row=>[row.sessionId,row]));
  const projects=new Map(tables.harness_windows_projects!.map(row=>[row.project,row]));
  const tasks=new Map(tables.harness_project_tasks!.map(row=>[row.session,row]));
  const roles=tables.harness_role_tasks!, workflows=tables.harness_workflow_runs!;
  const jobs=new Map(tables.harness_jobs!.map(row=>[row.id,row]));
  const teamStarts=new Map(tables[starts]!.map(row=>[row.session,row]));
  if (teamStarts.size!==tables[starts]!.length) invalid();
  for (const row of teamStarts.values()) {
    const admission=admissions.get(row.session), task=tasks.get(row.session), project=projects.get(row.project);
    const template=typeof admission?.configuration==='string' ? readFrozenAdmission(admission.configuration).template : null;
    if (!template || template.id!==row.templateId || template.version!==row.templateVersion || row.actor!==actor ||
        admission?.actor!==actor || admission?.rootSessionId!==row.root || task?.root!==row.root || task?.state!=='active' ||
        project?.owner!==actor || project?.rootSessionId!==row.root || row.leader!=='Vertin' ||
        !teamWorkRequestUuid.test(String(row.requestId)) || turns.get(row.sourceTurnId)?.sessionId!==row.session ||
        !['user','leader','sonetto','workflow'].includes(String(row.source)) || typeof row.startedAt!=='number') invalid();
    const scoped=(candidate:Row)=>candidate.actor===actor && candidate.session===row.session && candidate.requestId===row.requestId;
    if (row.source==='user' && !tables[commands]!.some(command=>scoped(command) && command.turnId===row.sourceTurnId) ||
        row.source==='leader' && (!tables[commands]!.some(command=>scoped(command) && command.turnId===null) ||
          jobs.get(row.sourceTurnId)?.assistant!=='Vertin') ||
        row.source==='workflow' && !workflows.some(run=>scoped(run) && run.sourceTurn===row.sourceTurnId) ||
        row.source==='sonetto' && !tables[dispatches]!.some(dispatch=>scoped(dispatch) && dispatch.turn===row.sourceTurnId)) invalid();
  }
  for (const row of tables[commands]!) {
    const start=teamStarts.get(row.session),admission=admissions.get(row.session);
    if (row.actor!==actor || admission?.actor!==actor || !teamWorkRequestUuid.test(String(row.requestId)) ||
        !directoryDigest.test(String(row.fingerprint)) || (row.turnId!==null && turns.get(row.turnId)?.sessionId!==row.session) ||
        (!start && !tables.harness_role_tasks!.some(task=>task.sourceSession===row.session && task.actor===actor) &&
          !tables.harness_workflow_runs!.some(run=>run.session===row.session && run.actor===actor))) invalid();
  }
  for (const row of tables[dispatches]!) {
    const source=turns.get(row.source),target=turns.get(row.turn),admission=admissions.get(row.session);
    const sourceJob=jobs.get(row.source);
    if (row.actor!==actor || admission?.actor!==actor || !source || sourceJob?.assistant!=='Sonetto' ||
        sourceJob.project!=='@secretaries' || target?.sessionId!==row.session || !admissionUuid.test(String(row.requestId)) ||
        !directoryDigest.test(String(row.fingerprint)) || (row.actionId!==null && !admissionUuid.test(String(row.actionId)))) invalid();
    const action=JSON.parse(String(row.action));
    if (!action || !['leader','workflow','role'].includes(action.kind) || (action.kind==='leader')!==(row.actionId===null)) invalid();
    const result=JSON.parse(String(row.result));
    if (!result || result.sessionId!==row.session || result.turnId!==row.turn || result.requestId!==row.requestId ||
        result.action!==action.kind || result.actionId!==row.actionId) invalid();
    if (action.kind==='leader' ? result.downstream!==null :
        !result.downstream || result.downstream.requestId!==row.actionId) invalid();
    if (action.kind==='role' && !roles.some(task=>task.actor===actor && task.sourceSession===row.session &&
        task.sourceTurn===row.turn && task.requestId===row.actionId && task.id===result.downstream.taskId) ||
        action.kind==='workflow' && !workflows.some(run=>run.actor===actor && run.session===row.session &&
          run.sourceTurn===row.turn && run.requestId===row.actionId && run.id===result.downstream.runId &&
          JSON.parse(String(run.plan)).experienceVersion===action.experienceVersion &&
          result.downstream.experienceVersion===action.experienceVersion)) invalid();
  }
  for (const row of tables[teamWorkWaits]!) {
    if (turns.get(row.turnId)?.sessionId!==row.sessionId || typeof row.admissionOrder!=='number' || row.admissionOrder<1 ||
        !tables.harness_manager_forwards!.some(forward=>forward.job===row.turnId && forward.pending===1) ||
        !tables[commands]!.some(command=>command.turnId===row.turnId) && !tables[dispatches]!.some(dispatch=>dispatch.turn===row.turnId)) invalid();
  }
}
