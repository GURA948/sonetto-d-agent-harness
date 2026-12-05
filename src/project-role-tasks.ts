import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { AppError } from './errors.js';
import { admissionUuid, directoryDigest, templateIdPattern, templateVersionPattern } from './project-admission.js';
import { hashBytes } from './safe-archive.js';
import type { StateStore } from './state.js';
import { experienceProposals, ProjectRoleExperience } from './project-role-experience.js';
import { workflowProjection, workflowQuestions, type WorkflowProjection, type WorkflowQuestion } from './project-workflow-contract.js';

import { noProjectArchiveReport, noProjectCutTable, noProjectExperienceScope, noProjectExperienceTable, noProjectFingerprint,
  noProjectInputTable, noProjectInputsCurrent, noProjectRoleLane, noProjectRoleScope, noProjectRoleTable, noProjectSourceMessage, projectedNoProjectInputs,
  storedNoProjectExperience, type NoProjectExperienceSelection, type NoProjectInputText, type NoProjectRow, type NoProjectTarget } from './no-project-role.js';

export const roleTaskTable='harness_role_tasks';
export const roleTaskRuns='harness_role_task_runs';
// Older H can open the SQLite database. It must not see a strict job assigned to an ordinary worker.
export const roleTaskExecutor='RoleExecutorV1';

export function hiddenRoleTaskSessions(db:DatabaseSync) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(roleTaskTable)) return [];
  return db.prepare(`SELECT sessionId FROM ${roleTaskTable}`).all().map(row=>String(row.sessionId));
}

type WorkspaceInput={path:string;sha256:string};
type RoleTaskEnvelope={goal:string;constraints:string[];acceptance:string[];inputRefs:WorkspaceInput[];outputSchema:'role-report-v1';
  experienceVersion?:1;workflow?:WorkflowProjection};
type RoleTaskCommand={requestId:string;sourceTurnId:string;roleId:string;task:RoleTaskEnvelope};
export type RoleTaskConfiguration={roleId:string;code:string;name:string;instructions:string;purpose:string;toolTemplate:string;
  model:string;reasoningLevel:string|null;templateId:string;templateVersion:string;groupAgents:string;preset:'standard'|'minimal'};
type RoleTaskRow={id:string;actor:string;project:string;rootSession:string;sourceSession:string;sourceTurn:string;requestId:string;
  fingerprint:string;roleId:string;instanceId:string;attemptId:string;sessionId:string;jobId:string;description:string;configuration:string};
type RoleTaskRun={job:string;attemptId:string;worker:string;generation:string|null;authorizationRevision:number;nativeSessionId:string;result:string|null;verified:string};
type NoProjectIntent={target:NoProjectTarget;inputs:NoProjectInputText[];fingerprint:string;experience?:NoProjectExperienceSelection};
type NoProjectCut={actor:string;requestId:string;fingerprint:string;receipt:string};
export type RoleTaskResult={summary:string;evidence:{index:number;sha256:string}[];questions?:WorkflowQuestion[]};

function invalid() { return new AppError('invalid_project_role_task'); }
function object(value:unknown,keys:string[]) {
  if (!value || typeof value!=='object' || Array.isArray(value) || Object.keys(value).length!==keys.length ||
      keys.some(key=>!Object.hasOwn(value,key))) throw invalid();
  return value as Record<string,unknown>;
}
function id(value:unknown) {
  if (typeof value!=='string' || !admissionUuid.test(value)) throw invalid();
  return value;
}
function text(value:unknown,limit:number) {
  if (typeof value!=='string' || !value.trim() || value.includes('\0') || Buffer.byteLength(value)>limit) throw invalid();
  return value;
}
function strings(value:unknown,required=false) {
  if (!Array.isArray(value) || value.length>12 || (required && !value.length)) throw invalid();
  return value.map(v=>text(v,1500));
}
function readNoProjectCut(value:string) {
  const raw=JSON.parse(value);
  const keys=['version','requestId','taskId','instanceId','attemptId','sessionId','jobId','roleId','status','scopeKind',
    'templateId','templateVersion','source','historyOnly'];
  const completed=raw?.status==='completed';
  const receipt=object(raw,[...keys,...(completed ? ['nativeSessionId','resultWithheld'] : [])]);
  if (receipt.version!==1 || receipt.scopeKind!==noProjectRoleScope || receipt.historyOnly!==true ||
      typeof receipt.status!=='string' || !['completed','failed','cancelled','interrupted'].includes(receipt.status) ||
      typeof receipt.templateId!=='string' || !templateIdPattern.test(receipt.templateId) ||
      typeof receipt.templateVersion!=='string' || !templateVersionPattern.test(receipt.templateVersion) ||
      (completed && (receipt.resultWithheld!==true || !id(receipt.nativeSessionId)))) throw invalid();
  for (const key of ['requestId','taskId','instanceId','attemptId','sessionId','jobId','roleId']) id(receipt[key]);
  const {assistantRole,kind,mainSessionId,sessionId,sourceTurnId}=object(receipt.source,
    ['assistantRole','kind','mainSessionId','sessionId','sourceTurnId']);
  if ((assistantRole!=='Vertin' && assistantRole!=='Sonetto') || (kind!=='main' && kind!=='side') ||
      (kind==='main')!==(mainSessionId===sessionId)) throw invalid();
  return {...receipt,requestId:id(receipt.requestId),
    source:{assistantRole,kind,mainSessionId:id(mainSessionId),sessionId:id(sessionId),sourceTurnId:id(sourceTurnId)}};
}

function fileInput(value:unknown):WorkspaceInput {
  const {path,sha256}=object(value,['path','sha256']);
  const knownPath=text(path,350);
  if (/[:\\<>?*|\x00-\x1f]/u.test(knownPath) || knownPath.split('/').some(part=>!part || /[. ]$/.test(part) ||
      /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)) ||
      typeof sha256!=='string' || !directoryDigest.test(sha256)) throw invalid();
  return {path:knownPath,sha256};
}

export function roleTaskInputRefs(value:unknown) {
  if (!Array.isArray(value) || value.length>8) throw invalid();
  const refs=value.map(fileInput);
  if (new Set(refs.map(ref=>ref.path.toLowerCase())).size!==refs.length) throw invalid();
  return refs;
}

export function roleTaskCommand(value:unknown,allowWorkflow=false):RoleTaskCommand {
  const {requestId,sourceTurnId,roleId,task}=object(value,['requestId','sourceTurnId','roleId','task']);
  const experience=task!==null && typeof task==='object' && Object.hasOwn(task,'experienceVersion');
  const workflow=allowWorkflow && task!==null && typeof task==='object' && Object.hasOwn(task,'workflow');
  const {goal,constraints,acceptance,inputRefs,outputSchema,experienceVersion,workflow:raw}=object(task,
    ['goal','constraints','acceptance','inputRefs','outputSchema',...(experience ? ['experienceVersion'] : []),...(workflow ? ['workflow'] : [])]);
  if (outputSchema!=='role-report-v1') throw invalid();
  if (experience && experienceVersion!==1) throw invalid();
  const refs=roleTaskInputRefs(inputRefs);
  const projection=workflow ? workflowProjection(raw) : undefined;
  if (projection?.sources.some(source=>refs[source.index]?.sha256!==source.sha256)) throw invalid();
  return {requestId:id(requestId),sourceTurnId:id(sourceTurnId),roleId:id(roleId),task:{goal:text(goal,8000),constraints:strings(constraints),
    acceptance:strings(acceptance,true),inputRefs:refs,outputSchema,...(experience ? {experienceVersion:1} : {}),
    ...(projection ? {workflow:projection} : {})}};
}

export function validateRoleTaskBackup(tables:Record<string,Record<string,unknown>[]>,actor:string|undefined) {
  const cuts=tables[noProjectCutTable]??[];
  const held=new Set<string>();
  for (const cut of cuts) {
    if (cut.actor!==actor || !actor || typeof cut.receipt!=='string' || !directoryDigest.test(String(cut.fingerprint)) ||
        readNoProjectCut(cut.receipt).requestId!==cut.requestId || held.has(String(cut.requestId))) throw invalid();
    held.add(String(cut.requestId));
  }
  const jobs=new Map(tables.harness_jobs!.map(row=>[row.id,row]));
  const turns=new Map(tables.turns!.map(row=>[row.id,row]));
  const sessions=new Map(tables.sessions!.map(row=>[row.id,row]));
  const admissions=new Map(tables.harness_project_admissions!.map(row=>[row.sessionId,row]));
  const folders=new Map(tables.harness_windows_projects!.map(row=>[row.project,row]));
  const scopes=new Map((tables[noProjectRoleTable]??[]).map(row=>[row.job,row]));
  const options=tables[noProjectExperienceTable]??[];
  const choices=new Map(options.map(row=>[row.job,storedNoProjectExperience(row)]));
  if (choices.size!==options.length || [...choices.keys()].some(job=>!scopes.has(job))) throw invalid();
  if (scopes.size!==(tables[noProjectRoleTable]?.length??0) ||
      new Set([...scopes.values()].map(row=>JSON.stringify([row.actor,row.requestId]))).size!==scopes.size) throw invalid();
  const assistantMains=new Map(tables.harness_chats!.map(row=>[row.session,row]));
  const assistantSides=new Map(tables.harness_assistant_sides!.map(row=>[row.session,row]));
  for (const row of tables[roleTaskTable]!) {
    if (held.has(String(row.requestId))) throw invalid();
    if (row.actor!==actor) throw new AppError('role_task_backup_scope',403);
    const job=jobs.get(row.jobId), turn=turns.get(row.jobId), session=sessions.get(row.sessionId);
    const parent=admissions.get(row.sourceSession), source=sessions.get(row.sourceSession), folder=folders.get(row.project);
    if (!job || !turn || job.assistant!==roleTaskExecutor || job.project!==row.project || turn.sessionId!==row.sessionId ||
        session?.kind!=='side' || session.sourceSessionId!==null || !source || !directoryDigest.test(String(row.fingerprint))) throw invalid();
    const scope=scopes.get(row.jobId);
    if (!scope && ((parent && (parent.rootSessionId!==row.rootSession || parent.actor!==actor)) || (source.deletedAt===null &&
        (!parent || turns.get(row.sourceTurn)?.sessionId!==row.sourceSession)) ||
        folder?.owner!==actor || folder?.rootSessionId!==row.rootSession)) throw invalid();
    for (const key of ['id','instanceId','attemptId','sessionId','jobId','rootSession']) id(row[key]);
    const {task,roleId,requestId}=roleTaskCommand({requestId:row.requestId,sourceTurnId:row.sourceTurn,roleId:row.roleId,task:JSON.parse(String(row.description))},true);
    const configuration=object(JSON.parse(String(row.configuration)),['roleId','code','name','instructions','purpose','toolTemplate',
      'model','reasoningLevel','templateId','templateVersion','groupAgents','preset']);
    if (configuration.roleId!==row.roleId) throw invalid();
    if (scope) {
      const main=assistantMains.get(row.rootSession),side=assistantSides.get(row.sourceSession),anchor=turns.get(row.sourceTurn);
      const {assistantRole,kind}=scope;
      if ((assistantRole!=='Vertin' && assistantRole!=='Sonetto') || (kind!=='main' && kind!=='side')) throw invalid();
      if (scope.scopeKind!==noProjectRoleScope || scope.actor!==actor || scope.requestId!==row.requestId || scope.historyOnly!==1 ||
          row.project!==noProjectRoleLane || main?.assistant!==assistantRole || main?.project!==noProjectRoleLane ||
          (kind==='main' ? row.sourceSession!==row.rootSession : row.sourceSession===row.rootSession ||
             side?.assistant!==assistantRole || side?.main!==row.rootSession) || !anchor || anchor.sessionId!==row.sourceSession ||
          (anchor.message!==noProjectSourceMessage && anchor.message!=='[已删除的消息]') || task.inputRefs.length || task.workflow ||
          (task.experienceVersion===1)!==choices.has(row.jobId) ||
          job.lease!==null || (turn.status!=='completed' && turn.status!=='failed' && turn.status!=='cancelled' && turn.status!=='interrupted') ||
          typeof configuration.templateId!=='string' || !templateIdPattern.test(configuration.templateId) ||
          typeof configuration.templateVersion!=='string' || !templateVersionPattern.test(configuration.templateVersion)) throw invalid();
      const inputs=projectedNoProjectInputs(JSON.parse(String(scope.inputs)));
      const target:NoProjectTarget={assistantRole,kind,mainSessionId:id(row.rootSession),sessionId:id(row.sourceSession)};
      if (inputs.length && turn.status==='completed' && (turn.reply!==noProjectArchiveReport || session.carriedContent!==null)) throw invalid();
      if (row.fingerprint!==noProjectFingerprint(target,requestId,roleId,configuration.templateId,configuration.templateVersion,task,inputs,choices.get(row.jobId)))
        throw invalid();
    }
  }
  const attached=new Set(tables[roleTaskTable]!.map(row=>row.jobId));
  if ([...scopes.keys()].some(job=>!attached.has(job)) || [...jobs.values()].some(row=>row.assistant===roleTaskExecutor && !attached.has(row.id))) throw invalid();
  const assigned=new Map(tables[roleTaskTable]!.map(row=>[row.jobId,row]));
  const runJobs=new Set((tables[roleTaskRuns]??[]).map(run=>run.job));
  if ([...assigned.keys()].some(job=>['running','completed'].includes(String(turns.get(job)?.status)) && !runJobs.has(job))) throw invalid();
  for (const run of tables[roleTaskRuns]??[]) {
    const role=assigned.get(run.job);
    const status=turns.get(run.job)?.status;
    if (!role || role.attemptId!==run.attemptId || status==='queued' || (status==='completed')!==(run.result!==null)) throw invalid();
    id(run.nativeSessionId);
    id(run.worker);
    const task=JSON.parse(String(role.description)) as RoleTaskEnvelope;
    const scope=scopes.get(run.job);
    const refs=scope ? projectedNoProjectInputs(JSON.parse(String(scope.inputs))) : task.inputRefs;
    if (scope && run.generation!==null) throw invalid();
    const verified:unknown=JSON.parse(String(run.verified));
    if (!Array.isArray(verified) || new Set(verified).size!==verified.length ||
        verified.some(index=>!Number.isSafeInteger(index) || !refs[index])) throw invalid();
    if (run.result!==null) {
      const result=object(JSON.parse(String(run.result)),['summary','evidence',...(task.workflow?.collectQuestions ? ['questions'] : [])]);
      text(result.summary,6000);
      if (task.workflow?.collectQuestions) workflowQuestions(result.questions,value=>value);
      if (!Array.isArray(result.evidence) || (refs.length && !result.evidence.length) ||
          (scope && (result.evidence.length!==refs.length || (refs.length && result.summary!==noProjectArchiveReport)))) throw invalid();
      const seen=new Set<number>();
      for (const item of result.evidence) {
        const {index,sha256}=object(item,['index','sha256']);
        if (typeof index!=='number' || seen.has(index) || !verified.includes(index) || refs[index]?.sha256!==sha256) throw invalid();
        seen.add(index);
      }
    }
  }
}

export class ProjectRoleTasks {
  readonly experience:ProjectRoleExperience;

  constructor(private readonly store:StateStore,private readonly clean:(text:string)=>string) {
    this.experience=new ProjectRoleExperience(store,clean);
  }

  private prior(actor:string,sessionId:string,requestId:string) {
    const row=this.store.db.prepare(`SELECT * FROM ${roleTaskTable} WHERE actor=? AND sourceSession=? AND requestId=?`)
      .get(actor,sessionId,requestId);
    return row as RoleTaskRow|undefined;
  }

  receipt(actor:string,sessionId:string,requestId:string) {
    const row=this.prior(actor,sessionId,requestId);
    return row && !this.noProject(row.jobId) ? this.view(row) : null;
  }

  existing(actor:string,sessionId:string,command:RoleTaskCommand) {
    if (this.noProjectCut(actor,command.requestId) ||
        this.store.db.prepare(`SELECT job FROM ${noProjectRoleTable} WHERE actor=? AND requestId=?`).get(actor,command.requestId))
      throw new AppError('role_task_request_conflict',409);
    const prior=this.prior(actor,sessionId,command.requestId);
    if (!prior) return;
    if (prior.fingerprint!==this.signature(command)) throw new AppError('role_task_request_conflict',409);
    return this.view(prior);
  }

  private signature(command:RoleTaskCommand) { return hashBytes(JSON.stringify(['role-task-v1',command])); }

  private view(row:RoleTaskRow) {
    const run=this.run(row.jobId);
    return {version:1 as const,requestId:row.requestId,taskId:row.id,instanceId:row.instanceId,attemptId:row.attemptId,
      sourceTurnId:row.sourceTurn,sourceSessionId:row.sourceSession,sessionId:row.sessionId,jobId:row.jobId,
      project:row.project,roleId:row.roleId,status:this.store.turn(row.jobId).status,
      ...(run?.result ? {nativeSessionId:run.nativeSessionId,result:JSON.parse(run.result) as RoleTaskResult} : {})};
  }

noProject(job:string) {
    return this.store.db.prepare(`SELECT * FROM ${noProjectRoleTable} WHERE job=?`).get(job) as NoProjectRow|undefined;
  }

  private noProjectExperience(job:string) {
    const row=this.store.db.prepare(`SELECT * FROM ${noProjectExperienceTable} WHERE job=?`).get(job);
    return row && storedNoProjectExperience(row);
  }

  private noProjectView(row:RoleTaskRow,scope:NoProjectRow) {
    const {project:_lane,sourceTurnId,sourceSessionId,result,...receipt}=this.view(row);
    const {templateId,templateVersion}=JSON.parse(row.configuration) as RoleTaskConfiguration;
    const inputs=projectedNoProjectInputs(JSON.parse(scope.inputs));
    const resultWithheld=Boolean(result && (scope.historyOnly ? inputs.length :
      !this.noProjectContentCurrent(row,inputs) || !this.safeNoProjectText(result.summary)));
    return {...receipt,scopeKind:noProjectRoleScope,templateId,templateVersion,
      source:{assistantRole:scope.assistantRole,kind:scope.kind,mainSessionId:row.rootSession,sessionId:sourceSessionId,sourceTurnId},
      ...(scope.historyOnly ? {historyOnly:true as const} : {}),
      ...(resultWithheld ? {resultWithheld:true as const} : {}),...(!resultWithheld && result ? {result} : {})};
  }

  private safeNoProjectText(text:string) {
    return this.clean(this.store.life.protectedText(text))===text;
  }

  private noProjectContentCurrent(row:RoleTaskRow,inputs:ReturnType<typeof projectedNoProjectInputs>) {
    const removed=this.store.db.prepare(`SELECT 1 FROM turn_annotations WHERE turnId=?
      AND (deletedAt IS NOT NULL OR editedAt IS NOT NULL)`).get(row.sourceTurn);
    return !removed && noProjectInputsCurrent(this.store.db,row.jobId,inputs,text=>this.safeNoProjectText(text));
  }

  private noProjectCut(actor:string,requestId:string) {
    return this.store.db.prepare(`SELECT * FROM ${noProjectCutTable} WHERE actor=? AND requestId=?`).get(actor,requestId) as NoProjectCut|undefined;
  }

  private matchesNoProjectCut(receipt:ReturnType<typeof readNoProjectCut>,target:NoProjectTarget) {
    const {source}=receipt;
    return source.assistantRole===target.assistantRole && source.kind===target.kind && source.mainSessionId===target.mainSessionId &&
      source.sessionId===target.sessionId;
  }

  existingNoProject(actor:string,target:NoProjectTarget,requestId:string,fingerprint:string) {
    const cut=this.noProjectCut(actor,requestId);
    if (cut) {
      const receipt=readNoProjectCut(cut.receipt);
      if (cut.fingerprint!==fingerprint || !this.matchesNoProjectCut(receipt,target))
        throw new AppError('role_task_request_conflict',409);
      return receipt;
    }
    const rows=this.store.db.prepare(`SELECT * FROM ${roleTaskTable} WHERE actor=? AND requestId=?`).all(actor,requestId) as RoleTaskRow[];
    if (!rows.length) return;
    const [row]=rows;
    const scope=row && this.noProject(row.jobId);
    if (rows.length!==1 || !row || !scope || row.fingerprint!==fingerprint || row.sourceSession!==target.sessionId)
      throw new AppError('role_task_request_conflict',409);
    return this.noProjectView(row,scope);
  }

  noProjectReceipt(actor:string,target:NoProjectTarget,requestId:string,cancel=false) {
    return this.store.atomic(()=>{
      const row=this.prior(actor,target.sessionId,id(requestId));
      const scope=row && this.noProject(row.jobId);
      if (!row || !scope || row.rootSession!==target.mainSessionId || scope.assistantRole!==target.assistantRole || scope.kind!==target.kind) {
        const cut=this.noProjectCut(actor,requestId);
        const history=cut && readNoProjectCut(cut.receipt);
        if (history && this.matchesNoProjectCut(history,target)) return history;
        if (cancel) throw new AppError('role_task_not_found',404);
        return null;
      }
      if (cancel) this.cancelCurrent(row);
      return this.noProjectView(row,scope);
    });
  }

  exportNoProjectCuts(actor:string) {
    const db=this.store.db;
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(noProjectCutTable)) return [];
    const cuts=db.prepare(`SELECT * FROM ${noProjectCutTable} WHERE actor=?`).all(actor) as NoProjectCut[];
    const active=db.prepare(`SELECT role.* FROM ${roleTaskTable} role JOIN ${noProjectRoleTable} scope ON scope.job=role.jobId
      WHERE role.actor=?`).all(actor) as RoleTaskRow[];
    for (const row of active) {
      const {result:_result,resultWithheld:_withheld,status,nativeSessionId,...receipt}=this.noProjectView(row,this.noProject(row.jobId)!);
      const stable=['completed','failed','cancelled','interrupted'].includes(status) ? status : 'interrupted';
      cuts.push({actor,requestId:row.requestId,fingerprint:row.fingerprint,receipt:JSON.stringify({...receipt,status:stable,historyOnly:true,
        ...(stable==='completed' ? {nativeSessionId,resultWithheld:true} : {})})});
    }
    return cuts;
  }

  interruptRetiredNoProject(epoch:string) {
    const rows=this.store.db.prepare(`SELECT scope.job FROM ${noProjectRoleTable} scope JOIN ${roleTaskRuns} run ON run.job=scope.job
      JOIN turns t ON t.id=scope.job WHERE t.status='running' AND run.generation IS NOT ?`).all(epoch);
    for (const row of rows) {
      this.store.setTurn(String(row.job),'interrupted','原非项目角色执行已中断。');
      this.store.db.prepare('UPDATE harness_jobs SET lease=NULL WHERE id=?').run(row.job!);
    }
  }

  get(job:string) {
    return this.store.db.prepare(`SELECT * FROM ${roleTaskTable} WHERE jobId=?`).get(job) as RoleTaskRow|undefined;
  }

  private run(job:string) {
    return this.store.db.prepare(`SELECT * FROM ${roleTaskRuns} WHERE job=?`).get(job) as RoleTaskRun|undefined;
  }

  activeCount() {
    const count=this.store.db.prepare(`SELECT COUNT(*) AS n FROM ${roleTaskRuns} r JOIN turns t ON t.id=r.job
      WHERE t.status='running'`).get();
    return Number(count?.n??0);
  }

  claim(project:string,worker:string,generation:string|null,canStart:boolean,canUseExperience:boolean,canUseWorkflow:boolean,
    checkSource:(row:RoleTaskRow)=>void,noProject=false) {
    const db=this.store.db;
    const rows=db.prepare(`SELECT role.* FROM ${roleTaskTable} role JOIN harness_jobs j ON j.id=role.jobId
      JOIN turns t ON t.id=j.id LEFT JOIN ${roleTaskRuns} run ON run.job=j.id
      WHERE role.project=? AND ?=EXISTS(SELECT 1 FROM ${noProjectRoleTable} scope WHERE scope.job=j.id AND scope.historyOnly=0)
        AND (?=1 OR json_extract(role.description,'$.experienceVersion') IS NULL)
        AND (json_extract(role.description,'$.workflow') IS NULL OR (?=1 AND EXISTS(
          SELECT 1 FROM harness_workflow_nodes n JOIN harness_workflow_runs r ON r.id=n.run WHERE n.job=j.id AND n.state='queued'
          AND r.paused=0 AND r.state IN ('running','waitingUser'))))
        AND ((run.worker=? AND run.generation IS ? AND t.status='running') OR
        (?=1 AND run.job IS NULL AND t.status='queued' AND j.lease IS NULL))
      ORDER BY t.status='running' DESC,t.rowid`).all(project,Number(noProject),Number(canUseExperience),Number(canUseWorkflow),worker,generation,Number(canStart)) as RoleTaskRow[];
    for (const row of rows) {
      try { checkSource(row); }
      catch (error) {
        if (!(error instanceof AppError)) throw error;
        this.store.setTurn(row.jobId,'interrupted','原角色任务的来源已不可用于本次执行。');
        continue;
      }
      const active=this.run(row.jobId);
      let nativeSessionId=active?.nativeSessionId;
      if (active) {
        if (active.authorizationRevision!==this.store.permissions.revision()) {
          this.store.setTurn(row.jobId,'interrupted','授权在执行期间已变化。');
          continue;
        }
      } else {
        nativeSessionId=randomUUID();
        db.prepare(`INSERT INTO ${roleTaskRuns}(job,attemptId,worker,generation,authorizationRevision,nativeSessionId) VALUES(?,?,?,?,?,?)`)
          .run(row.jobId,row.attemptId,worker,generation,this.store.permissions.revision(),nativeSessionId);
        db.prepare('UPDATE harness_jobs SET lease=?,touched=? WHERE id=?').run(worker,Date.now(),row.jobId);
        this.store.setTurn(row.jobId,'running','已由角色执行器领取');
      }
      const task=JSON.parse(row.description) as RoleTaskEnvelope;
      const configuration=JSON.parse(row.configuration) as RoleTaskConfiguration;
      const scope=noProject ? this.noProject(row.jobId) : undefined;
      if (scope) {
        const selection=this.noProjectExperience(row.jobId);
        return {...this.noProjectView(row,scope),nativeSessionId,configuration,roleNoProjectVersion:1 as const,
          roleNoProjectEpoch:generation,task:{...task,inputs:projectedNoProjectInputs(JSON.parse(scope.inputs)).map((ref,index)=>({index,...ref})),
            ...(selection ? {experience:{version:1 as const,readGeneral:selection.readGeneral,collectCandidates:selection.collectCandidates}} : {})}};
      }
      return {...this.view(row),nativeSessionId,configuration,task};
    }
  }

  cancel(actor:string,sessionId:string,commandId:string) {
    return this.store.atomic(()=>{
      const row=this.prior(actor,sessionId,commandId);
      if (!row || this.noProject(row.jobId)) throw new AppError('role_task_not_found',404);
      this.cancelCurrent(row);
      return this.view(row);
    });
  }

  private cancelCurrent(row:RoleTaskRow) {
    const turn=this.store.turn(row.jobId);
    if (turn.status==='queued' || turn.status==='running') this.store.setTurn(row.jobId,'cancelled','用户已取消角色任务。');
  }

  event(job:string,input:Record<string,unknown>,generation:string|null,checkSource:(row:RoleTaskRow)=>void,onTerminal:(job:string)=>void) {
    const receipt=this.store.atomic(()=>{
      const row=this.get(job), run=this.run(job);
      if (!row || !run || run.generation!==generation || input.attemptId!==run.attemptId || input.worker!==run.worker ||
          input.nativeSessionId!==run.nativeSessionId) throw new AppError('role_task_worker_scope',403);
      const turn=this.store.turn(job);
      const task=JSON.parse(row.description) as RoleTaskEnvelope;
      const experience=task.experienceVersion===1;
      const scope=this.noProject(job);
      const selection=scope && this.noProjectExperience(job);
      if (scope && experience!==Boolean(selection)) throw new AppError('role_task_worker_scope',403);
      const source=scope ? {...row,...noProjectExperienceScope(row.actor,row.roleId)} : row;
      const permitCurrent=()=>{
        if (!selection?.readGeneral) return true;
        const permit=this.experience.generalAccess(source);
        return permit.read && permit.version===selection.grantVersion;
      };
      if (scope && (scope.historyOnly || this.store.db.prepare('SELECT lease FROM harness_jobs WHERE id=?').get(job)?.lease!==run.worker ||
          (turn.status==='completed' && run.authorizationRevision!==this.store.permissions.revision())))
        throw new AppError('role_task_worker_scope',403);
      const collect=scope ? selection?.collectCandidates===true : experience;
      if ((!collect || input.kind!=='complete') && input.proposals!==undefined) throw invalid();
      if (input.kind==='complete' && turn.status==='completed' && run.result) {
        if (scope) {
          checkSource(row);
          if (!permitCurrent() || !this.noProjectContentCurrent(row,projectedNoProjectInputs(JSON.parse(scope.inputs))))
            throw new AppError('role_task_authorization_changed',409);
        }
        if (run.result!==JSON.stringify(this.result(row,run,input.result)) ||
            (experience && !this.experience.completedReplay(row,experienceProposals(input.proposals,this.clean))))
          throw new AppError('role_task_result_conflict',409);
        return {accepted:true};
      }
      if (turn.status!=='running') throw new AppError('role_task_ended',409);
      try {
        checkSource(row);
        if (scope && !this.noProjectContentCurrent(row,projectedNoProjectInputs(JSON.parse(scope.inputs))))
          throw new AppError('role_task_input_unavailable',409);
      }
      catch (error) {
        if (!(error instanceof AppError)) throw error;
        this.store.setTurn(job,'interrupted','原角色任务的来源已不可用于本次执行。');
        if (task.workflow) onTerminal(job);
        return {invalidated:true as const};
      }
      if (run.authorizationRevision!==this.store.permissions.revision()) {
        this.store.setTurn(job,'interrupted','授权在执行期间已变化。');
        if (task.workflow) onTerminal(job);
        return {invalidated:true as const};
      }
      if (experience && (!permitCurrent() || !this.experience.contextCurrent(source))) {
        this.store.setTurn(job,'interrupted','本次角色任务使用的经验已更新或撤回。');
        if (task.workflow) onTerminal(job);
        return {invalidated:'role_experience_context_stale' as const};
      }
      this.store.db.prepare('UPDATE harness_jobs SET touched=? WHERE id=?').run(Date.now(),job);
      if (input.kind==='guard') return {accepted:true};
      if (experience && input.kind==='experience-context') {
        const context=this.experience.startContext(source,task.goal,!scope || selection?.readGeneral===true);
        if (!context) throw new AppError('role_experience_context_stale',409);
        return {context};
      }
      if (experience && input.kind==='experience-request') {
        if (!this.experience.admitRequest(source)) throw new AppError('role_experience_context_required',409);
        return {accepted:true};
      }
      if (scope && input.kind==='read-input') {
        const refs=projectedNoProjectInputs(JSON.parse(scope.inputs));
        const index=input.index;
        if (typeof index!=='number' || !Number.isSafeInteger(index) || !refs[index]) throw invalid();
        const stored=this.store.db.prepare(`SELECT text FROM ${noProjectInputTable} WHERE job=? AND ordinal=?`).get(job,index)?.text;
        if (typeof stored!=='string' || hashBytes(stored)!==refs[index].sha256 || this.clean(this.store.life.protectedText(stored))!==stored)
          throw new AppError('role_task_input_unavailable',409);
        this.verifyInput(run,index);
        return {index,...refs[index],text:stored};
      }
      if (input.kind==='input' && !scope) {
        this.verifyInput(run,this.inputEvidence(row,input.index,input.sha256));
        return {accepted:true};
      }
      if (input.kind==='failed') {
        this.store.setTurn(job,'failed','角色执行器没有提交有效结果。');
        if (task.workflow) onTerminal(job);
        return {accepted:true};
      }
      if (input.kind!=='complete') throw invalid();
      const result=this.result(row,run,input.result);
      const serialized=JSON.stringify(result);
      this.store.db.prepare(`UPDATE ${roleTaskRuns} SET result=? WHERE job=?`).run(serialized,job);
      this.store.setTurn(job,'completed',result.summary);
      if (experience) this.experience.captureCompletion(source,run.authorizationRevision,serialized,experienceProposals(input.proposals,this.clean));
      if (task.workflow) onTerminal(job);
      return {accepted:true};
    });
    if (receipt.invalidated) throw new AppError(receipt.invalidated===true ? 'role_task_authorization_changed' : receipt.invalidated,409);
    return receipt;
  }

  private verifyInput(run:RoleTaskRun,index:number) {
    const verified=new Set(JSON.parse(run.verified) as number[]);
    verified.add(index);
    this.store.db.prepare(`UPDATE ${roleTaskRuns} SET verified=? WHERE job=?`).run(JSON.stringify([...verified]),run.job);
  }

  private inputEvidence(row:RoleTaskRow,index:unknown,sha256:unknown) {
    const scope=this.noProject(row.jobId);
    const refs=scope ? projectedNoProjectInputs(JSON.parse(scope.inputs)) : (JSON.parse(row.description) as RoleTaskEnvelope).inputRefs;
    if (typeof index!=='number' || !Number.isSafeInteger(index) || !refs[index] || refs[index].sha256!==sha256) throw invalid();
    return index;
  }

  private result(row:RoleTaskRow,run:RoleTaskRun,value:unknown):RoleTaskResult {
    const task=JSON.parse(row.description) as RoleTaskEnvelope;
    const collect=task.workflow?.collectQuestions;
    const {summary,evidence,questions}=object(value,['summary','evidence',...(collect ? ['questions'] : [])]);
    const scope=this.noProject(row.jobId);
    const refs=scope ? projectedNoProjectInputs(JSON.parse(scope.inputs)) : task.inputRefs;
    if (!Array.isArray(evidence) || evidence.length>refs.length || (refs.length && !evidence.length)) throw invalid();
    const verified=new Set(JSON.parse(run.verified) as number[]);
    const seen=new Set<number>();
    const checked=evidence.map(value=>{
      const pair=object(value,['index','sha256']);
      const index=this.inputEvidence(row,pair.index,pair.sha256);
      if (!verified.has(index) || seen.has(index)) throw invalid();
      seen.add(index);
      return {index,sha256:refs[index]!.sha256};
    });
    if ((scope || task.workflow) && checked.length!==refs.length) throw invalid();
    return {summary:text(this.clean(text(summary,6000)),6000),evidence:checked,...(collect ? {questions:workflowQuestions(questions,this.clean)} : {})};
  }

  enqueue(actor:string,project:string,root:string,source:string,command:RoleTaskCommand,configuration:RoleTaskConfiguration) {
    return this.store.atomic(()=>{
      const prior=this.existing(actor,source,command);
      if (prior) return prior;
      return this.view(this.insert(actor,project,root,source,command,configuration,this.signature(command)));
    });
  }

  enqueueNoProject(actor:string,command:RoleTaskCommand,configuration:RoleTaskConfiguration,intent:NoProjectIntent) {
    const {target,inputs,fingerprint,experience}=intent;
    const row=this.insert(actor,noProjectRoleLane,target.mainSessionId,target.sessionId,command,configuration,fingerprint);
    const scope={job:row.jobId,actor,requestId:row.requestId,scopeKind:noProjectRoleScope,assistantRole:target.assistantRole,kind:target.kind,
      inputs:JSON.stringify(inputs.map(({label,sha256})=>({label,sha256}))),historyOnly:0};
    this.store.db.prepare(`INSERT INTO ${noProjectRoleTable} VALUES(?,?,?,?,?,?,?,?)`).run(...Object.values(scope));
    if (experience) this.store.db.prepare(`INSERT INTO ${noProjectExperienceTable} VALUES(?,?,?,?)`)
      .run(row.jobId,Number(experience.readGeneral),Number(experience.collectCandidates),experience.grantVersion);
    const append=this.store.db.prepare(`INSERT INTO ${noProjectInputTable} VALUES(?,?,?)`);
    for (const [index,input] of inputs.entries()) append.run(row.jobId,index,input.text);
    return this.noProjectView(row,scope);
  }

  private insert(actor:string,project:string,root:string,source:string,command:RoleTaskCommand,configuration:RoleTaskConfiguration,fingerprint:string) {
    const {task,requestId,sourceTurnId,roleId}=command;
    const {goal,constraints,acceptance}=task;
    const description={...task,goal:this.clean(goal),constraints:constraints.map(this.clean),acceptance:acceptance.map(this.clean)};
    if (!description.goal || !description.acceptance.every(Boolean)) throw invalid();
    const sessionId=this.store.createSession({kind:'side',title:configuration.name+' · '+description.goal.slice(0,70)}).id;
    const jobId=this.store.createTurn(sessionId,description.goal).id;
    this.store.setTurn(jobId,'queued','等待支持该角色配置的本机执行器');
    this.store.db.prepare('INSERT INTO harness_jobs VALUES(?,?,?,NULL,NULL,0,?)').run(jobId,project,roleTaskExecutor,Date.now());
    this.store.db.prepare('INSERT INTO harness_job_scheduling VALUES(?,?,?,?,NULL)').run(jobId,0,'local','heavy');
    this.store.db.prepare('INSERT INTO harness_job_models VALUES(?,?,?)').run(jobId,configuration.model,configuration.reasoningLevel);
    const fields={id:randomUUID(),actor,project,rootSession:root,sourceSession:source,sourceTurn:sourceTurnId,requestId,
      fingerprint,roleId,instanceId:randomUUID(),attemptId:randomUUID(),sessionId,jobId,
      description:JSON.stringify(description),configuration:JSON.stringify(configuration)};
    this.store.db.prepare(`INSERT INTO ${roleTaskTable} VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(...Object.values(fields));
    return fields;
  }
}
