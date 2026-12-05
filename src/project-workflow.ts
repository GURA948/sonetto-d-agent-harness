import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { AppError } from './errors.js';
import { roleTaskCommand, roleTaskInputRefs, roleTaskRuns, type ProjectRoleTasks, type RoleTaskConfiguration, type RoleTaskResult } from './project-role-tasks.js';
import { hashBytes } from './safe-archive.js';
import type { StateStore } from './state.js';
import { teamTemplateConfiguration, type TeamWorkflow } from './team-template-config.js';
import { githubSnapshotUrl, invalidWorkflow, workflowAnswers, workflowDigest, workflowId, workflowList, workflowNodeId, workflowObject,
  workflowProjection, workflowQuestionId, workflowText, type WorkflowAnswer, type WorkflowProjection, type WorkflowSource } from './project-workflow-contract.js';

const runs='harness_workflow_runs';
const nodes='harness_workflow_nodes';
const commands='harness_workflow_commands';
export const workflowTables=[runs,nodes,commands] as const;
type Node=TeamWorkflow['nodes'][number];
type NodeState='pending'|'queued'|'waitingUser'|'succeeded'|'failed'|'accepted'|'rejected'|'skipped'|'cancelled';
type RunState='running'|'waitingUser'|'completed'|'failed'|'rejected'|'cancelled';
type Origin={actor:string;session:string;sourceTurn:string;project:string;root:string};
type Plan={templateId:string;templateVersion:string;graph:TeamWorkflow;roles:Record<string,RoleTaskConfiguration>;sources:WorkflowSource[];
  experienceVersion?:1};
type Run=Origin&{id:string;requestId:string;fingerprint:string;plan:string;state:RunState;version:string;paused:number};
type Stage={run:string;nodeId:string;requestId:string;version:string;state:NodeState;job:string|null;payload:string|null};
type Question={questionId:string;prompt:string;required:boolean};
type Answered={decision:'accepted'|'rejected';answers:WorkflowAnswer[];questions:Question[]};
type AnswerCommand={requestId:string;expectedVersion:string;decision:Answered['decision'];answers:WorkflowAnswer[]};
type StartCommand={requestId:string;sourceTurnId:string;sources:WorkflowSource[];experienceVersion?:1};

export function initializeWorkflowSchema(db:DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS ${runs}(id TEXT PRIMARY KEY NOT NULL,actor TEXT NOT NULL,session TEXT NOT NULL,
    sourceTurn TEXT NOT NULL,project TEXT NOT NULL,root TEXT NOT NULL,requestId TEXT NOT NULL,fingerprint TEXT NOT NULL,
    plan TEXT NOT NULL,state TEXT NOT NULL,version TEXT NOT NULL,paused INTEGER NOT NULL DEFAULT 0,UNIQUE(actor,session,requestId));
  CREATE TABLE IF NOT EXISTS ${nodes}(run TEXT NOT NULL REFERENCES ${runs}(id),nodeId TEXT NOT NULL,requestId TEXT NOT NULL UNIQUE,
    version TEXT NOT NULL,state TEXT NOT NULL,job TEXT UNIQUE,payload TEXT,PRIMARY KEY(run,nodeId));
  CREATE TABLE IF NOT EXISTS ${commands}(run TEXT NOT NULL REFERENCES ${runs}(id),requestId TEXT NOT NULL,fingerprint TEXT NOT NULL,
    receipt TEXT NOT NULL,PRIMARY KEY(run,requestId));`);
}

function sources(value:unknown) {
  const result=workflowList(value,8,raw=>{
    const github=!!raw && typeof raw==='object' && Object.hasOwn(raw,'githubUrl');
    const {path,sha256,githubUrl}=workflowObject(raw,['path','sha256',...(github ? ['githubUrl'] : [])]);
    return {path:workflowText(path,350),sha256:workflowText(sha256,64),...(github ? {githubUrl:githubSnapshotUrl(githubUrl)} : {})};
  });
  roleTaskInputRefs(result.map(({path,sha256})=>({path,sha256})));
  return result;
}

export function workflowStart(value:unknown):StartCommand {
  const hasExperience=!!value && typeof value==='object' && Object.hasOwn(value,'experienceVersion');
  const {requestId,sourceTurnId,sources:raw,experienceVersion}=workflowObject(value,
    ['requestId','sourceTurnId','sources',...(hasExperience ? ['experienceVersion'] : [])]);
  if (hasExperience && experienceVersion!==1) throw invalidWorkflow();
  return {requestId:workflowId(requestId),sourceTurnId:workflowId(sourceTurnId),sources:sources(raw),
    ...(experienceVersion===1 ? {experienceVersion:1 as const} : {})};
}

function answerCommand(value:unknown,clean:(value:string)=>string):AnswerCommand {
  const {requestId,expectedVersion,decision,answers}=workflowObject(value,['requestId','expectedVersion','decision','answers']);
  if (decision!=='accepted' && decision!=='rejected') throw invalidWorkflow();
  return {requestId:workflowId(requestId),expectedVersion:workflowId(expectedVersion),decision,answers:workflowAnswers(answers,clean)};
}

const digest=(value:unknown)=>hashBytes(JSON.stringify(value));
const finished=(state:NodeState)=>!['pending','queued','waitingUser'].includes(state);
function ancestors(node:Node,graph:TeamWorkflow,stages:Map<string,Stage>) {
  const seen=new Set<string>();
  const visit=(id:string)=>{
    if (seen.has(id)) return;
    seen.add(id);
    for (const dependency of graph.nodes.find(candidate=>candidate.id===id)!.dependencies)
      if (stages.get(dependency.nodeId)?.state===dependency.when) visit(dependency.nodeId);
  };
  for (const dependency of node.dependencies) visit(dependency.nodeId);
  return graph.nodes.filter(candidate=>seen.has(candidate.id)).map(candidate=>stages.get(candidate.id)!);
}
const citations=(result:RoleTaskResult,sources:WorkflowSource[])=>result.evidence.flatMap(({index,sha256})=>{
  const ref=sources[index];
  return ref?.githubUrl && ref.sha256===sha256 ? [{githubUrl:ref.githubUrl,sha256}] : [];
});

export class ProjectWorkflow {
  constructor(private store:StateStore,private roles:ProjectRoleTasks,private clean:(value:string)=>string,
    private checkOrigin:(origin:Origin)=>void) {}

  private run(actor:string,session:string,requestId:string) {
    return this.store.db.prepare(`SELECT * FROM ${runs} WHERE actor=? AND session=? AND requestId=?`)
      .get(actor,session,workflowId(requestId)) as Run|undefined;
  }
  private needed(actor:string,session:string,requestId:string) {
    const run=this.run(actor,session,requestId);
    if (!run) throw new AppError('workflow_run_not_found',404);
    return run;
  }
  private stages(run:string) {
    return this.store.db.prepare(`SELECT * FROM ${nodes} WHERE run=? ORDER BY rowid`).all(run) as Stage[];
  }
  private roleResult(job:string) {
    const value=this.store.db.prepare(`SELECT result FROM ${roleTaskRuns} WHERE job=?`).get(job)?.result;
    return typeof value==='string' ? JSON.parse(value) as RoleTaskResult : undefined;
  }
  private transition(stage:Stage,state:NodeState,job=stage.job,payload=stage.payload) {
    const version=randomUUID();
    this.store.db.prepare(`UPDATE ${nodes} SET state=?,job=?,payload=?,version=? WHERE run=? AND nodeId=?`)
      .run(state,job,payload,version,stage.run,stage.nodeId);
    Object.assign(stage,{state,job,payload,version});
  }

  existing(actor:string,session:string,command:StartCommand) {
    const run=this.run(actor,session,command.requestId);
    if (!run) return;
    if (run.fingerprint!==digest(command)) throw new AppError('workflow_request_conflict',409);
    return this.view(run);
  }

  start(origin:Origin,command:StartCommand,plan:Omit<Plan,'sources'|'experienceVersion'>) {
    return this.store.atomic(()=>{
      const prior=this.existing(origin.actor,origin.session,command);
      if (prior) return prior;
      const run:Run={id:randomUUID(),...origin,requestId:command.requestId,fingerprint:digest(command),
        plan:JSON.stringify({...plan,sources:command.sources,...(command.experienceVersion===1 ? {experienceVersion:1} : {})}),
        state:'running',version:randomUUID(),paused:0};
      this.store.db.prepare(`INSERT INTO ${runs}(id,actor,session,sourceTurn,project,root,requestId,fingerprint,plan,state,version,paused)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(run.id,run.actor,run.session,run.sourceTurn,run.project,run.root,run.requestId,
          run.fingerprint,run.plan,run.state,run.version,run.paused);
      const insert=this.store.db.prepare(`INSERT INTO ${nodes}(run,nodeId,requestId,version,state) VALUES(?,?,?,?,'pending')`);
      for (const node of plan.graph.nodes) insert.run(run.id,node.id,randomUUID(),randomUUID());
      this.advance(run);
      return this.view(run);
    });
  }

  receipt(actor:string,session:string,requestId:string) {
    return this.store.atomic(()=>{
      const run=this.needed(actor,session,requestId);
      this.advance(run);
      return this.view(run);
    });
  }
  list(actor:string,session:string) {
    const recent=this.store.db.prepare(`SELECT * FROM ${runs} WHERE actor=? AND session=? ORDER BY rowid DESC LIMIT 50`)
      .all(actor,session) as Run[];
    return {runs:recent.map(run=>this.summary(run,JSON.parse(run.plan) as Plan))};
  }

  answer(actor:string,session:string,requestId:string,nodeId:string,raw:unknown) {
    const input=answerCommand(raw,this.clean);
    const target=workflowNodeId(nodeId);
    return this.command(actor,session,requestId,input.requestId,digest(['answer',target,input]),run=>{
      this.ensureRunning(run);
      this.checkOrigin(run);
      const stage=this.stages(run.id).find(row=>row.nodeId===target);
      if (!stage || stage.state!=='waitingUser' || stage.version!==input.expectedVersion)
        throw new AppError('workflow_wait_stale',409);
      const questions=JSON.parse(stage.payload!) as Question[];
      const supplied=new Set(input.answers.map(answer=>answer.questionId));
      if (input.answers.some(answer=>!questions.some(question=>question.questionId===answer.questionId)) ||
          (input.decision==='accepted' && questions.some(question=>question.required && !supplied.has(question.questionId))))
        throw new AppError('workflow_answers_incomplete',400);
      this.transition(stage,input.decision,undefined,JSON.stringify({questions,decision:input.decision,answers:input.answers}));
      this.advance(run,true);
      return {action:'answer',nodeId:target,nodeVersion:stage.version,decision:input.decision};
    });
  }

  control(actor:string,session:string,requestId:string,action:'cancel'|'resume',raw:unknown) {
    const input=workflowObject(raw,['requestId','expectedVersion']);
    const key=workflowId(input.requestId), version=workflowId(input.expectedVersion);
    return this.command(actor,session,requestId,key,digest([action,version]),run=>{
      if (run.version!==version || !['running','waitingUser'].includes(run.state)) throw new AppError('workflow_run_stale',409);
      if (action==='resume') {
        if (!run.paused) throw new AppError('workflow_not_paused',409);
        if (run.paused===2) throw new AppError('workflow_restore_superseded',409);
        this.checkOrigin(run);
        this.store.db.prepare(`UPDATE ${runs} SET paused=0 WHERE id=?`).run(run.id);
        run.paused=0;
        this.advance(run,true);
      } else {
        for (const stage of this.stages(run.id)) if (!finished(stage.state)) {
          if (stage.job) this.roles.cancel(actor,session,stage.requestId);
          this.transition(stage,'cancelled');
        }
        this.updateRun(run,'cancelled',true);
      }
      return {action};
    });
  }

  private command(actor:string,session:string,requestId:string,key:string,fingerprint:string,change:(run:Run)=>object) {
    return this.store.atomic(()=>{
      const run=this.needed(actor,session,requestId);
      const prior=this.store.db.prepare(`SELECT fingerprint,receipt FROM ${commands} WHERE run=? AND requestId=?`).get(run.id,key);
      if (prior) {
        if (prior.fingerprint!==fingerprint) throw new AppError('workflow_request_conflict',409);
        return JSON.parse(String(prior.receipt)) as object;
      }
      const receipt={runId:run.id,workflowRequestId:run.requestId,requestId:key,...change(run),version:run.version};
      this.store.db.prepare(`INSERT INTO ${commands} VALUES(?,?,?,?)`).run(run.id,key,fingerprint,JSON.stringify(receipt));
      return receipt;
    });
  }

  private ensureRunning(run:Run) {
    if (run.paused) throw new AppError('workflow_paused',409);
    if (!['running','waitingUser'].includes(run.state)) throw new AppError('workflow_run_ended',409);
  }

  roleTerminal(job:string) {
    const run=this.store.db.prepare(`SELECT r.* FROM ${runs} r JOIN ${nodes} n ON n.run=r.id WHERE n.job=?`).get(job) as Run|undefined;
    if (run) this.advance(run);
  }

  assertRoleProjection(job:string,projection:WorkflowProjection|undefined,experienceVersion:unknown) {
    if (!projection) return;
    const run=this.store.db.prepare(`SELECT r.paused,r.state,r.id,r.plan,n.nodeId,n.state AS nodeState FROM ${runs} r
      JOIN ${nodes} n ON n.run=r.id WHERE n.job=?`).get(job);
    const unavailable=()=>new AppError('workflow_input_unavailable',409);
    if (!run || run.id!==projection.runId || run.nodeId!==projection.nodeId || run.paused!==0 ||
        run.nodeState!=='queued' || !['running','waitingUser'].includes(String(run.state))) throw unavailable();
    const stages=new Map(this.stages(projection.runId).map(stage=>[stage.nodeId,stage]));
    const plan=JSON.parse(String(run.plan)) as Plan;
    const node=plan.graph.nodes.find(node=>node.id===projection.nodeId);
    if (!node || plan.experienceVersion!==experienceVersion) throw unavailable();
    const approved=new Set(ancestors(node,plan.graph,stages).map(stage=>stage.nodeId));
    for (const input of projection.upstream) {
      const stage=stages.get(input.nodeId);
      const result=stage?.job ? this.roleResult(stage.job) : undefined;
      if (!approved.has(input.nodeId) || !result || stage?.state!=='succeeded' || digest(result)!==input.digest || result.summary!==input.summary ||
          this.clean(input.summary)!==input.summary ||
          digest(input.citations)!==digest(citations(result,plan.sources))) throw unavailable();
    }
    for (const reply of projection.replies) {
      const stage=stages.get(reply.nodeId);
      if (!approved.has(reply.nodeId) || !stage?.payload || stage.state!==reply.decision) throw unavailable();
      const saved=JSON.parse(stage.payload) as Answered;
      if (digest(saved.answers)!==digest(reply.answers) || reply.answers.some(answer=>this.clean(answer.value)!==answer.value))
        throw unavailable();
    }
  }

  reconcile() {
    const changed=this.store.db.prepare(`SELECT DISTINCT r.* FROM ${runs} r JOIN ${nodes} n ON n.run=r.id JOIN turns t ON t.id=n.job
      WHERE r.paused=0 AND r.state IN ('running','waitingUser') AND n.state='queued' AND t.status NOT IN ('queued','running')`).all() as Run[];
    for (const run of changed) this.advance(run);
  }

  private assignRole(run:Run,stage:Stage,node:Extract<Node,{kind:'role'}>,plan:Plan,byId:Map<string,Stage>) {
    const upstream:WorkflowProjection['upstream']=[];
    const replies:WorkflowProjection['replies']=[];
    for (const ancestor of ancestors(node,plan.graph,byId)) {
      if (ancestor.state==='succeeded' && ancestor.job) {
        const result=this.roleResult(ancestor.job);
        if (result) upstream.push({nodeId:ancestor.nodeId,digest:digest(result),summary:result.summary,
          citations:citations(result,plan.sources)});
      }
      if (ancestor.state==='accepted' || ancestor.state==='rejected') {
        const selected=JSON.parse(ancestor.payload!) as Answered;
        replies.push({nodeId:ancestor.nodeId,decision:selected.decision,answers:selected.answers});
      }
    }
    const assigned=node.dependencies.length===0 ? plan.sources : [];
    const workflow:WorkflowProjection={runId:run.id,nodeId:node.id,
      collectQuestions:plan.graph.nodes.some(candidate=>candidate.kind==='waitUser' &&
        candidate.dependencies.some(dependency=>dependency.nodeId===node.id && dependency.when==='succeeded')),
      sources:assigned.flatMap(({githubUrl,sha256},index)=>githubUrl ? [{index,githubUrl,sha256}] : []),upstream,replies};
    // Leave room for the controlled rules and model response. A large projection is a visible failed stage.
    if (Buffer.byteLength(JSON.stringify(workflow))>36*1024) {
      this.transition(stage,'failed',null,JSON.stringify({error:'workflow_projection_too_large'}));
      return;
    }
    const command=roleTaskCommand({requestId:stage.requestId,sourceTurnId:run.sourceTurn,roleId:node.roleId,task:{
      goal:node.instruction,constraints:['Use only the assigned source references and authorized prior stage results.'],
      acceptance:['Submit the stage report with actual evidence.'],inputRefs:assigned.map(({path,sha256})=>({path,sha256})),
      outputSchema:'role-report-v1',workflow,...(plan.experienceVersion===1 ? {experienceVersion:1} : {}),
    }},true);
    const accepted=this.roles.enqueue(run.actor,run.project,run.root,run.session,command,plan.roles[node.roleId]!);
    this.transition(stage,'queued',accepted.jobId);
  }

  private wait(stage:Stage,node:Node,byId:Map<string,Stage>) {
    const questions:Question[]=[];
    for (const dependency of node.dependencies) {
      const prior=byId.get(dependency.nodeId)!;
      if (prior.state!=='succeeded' || !prior.job) continue;
      for (const question of this.roleResult(prior.job)?.questions??[])
        questions.push({questionId:prior.nodeId+'.'+question.id,prompt:question.prompt,required:question.required});
    }
    if (!questions.length) questions.push({questionId:node.id+'.confirm',prompt:node.instruction,required:true});
    if (questions.length>12) this.transition(stage,'failed',null,JSON.stringify({error:'workflow_too_many_questions'}));
    else this.transition(stage,'waitingUser',null,JSON.stringify(questions));
  }

  private advance(run:Run,dirty=false) {
    if (run.paused || !['running','waitingUser'].includes(run.state)) return;
    const stages=this.stages(run.id);
    try { this.checkOrigin(run); }
    catch (error) {
      if (!(error instanceof AppError)) throw error;
      for (const stage of stages) if (!finished(stage.state)) {
        if (stage.job) this.roles.cancel(run.actor,run.session,stage.requestId);
        this.transition(stage,'cancelled');
      }
      this.updateRun(run,'cancelled',true);
      return;
    }
    const byId=new Map(stages.map(stage=>[stage.nodeId,stage]));
    const plan=JSON.parse(run.plan) as Plan;
    for (const stage of stages) if (stage.state==='queued' && stage.job) {
      const turn=this.store.turn(stage.job);
      if (!['queued','running'].includes(turn.status)) {
        this.transition(stage,turn.status==='completed' && this.roleResult(stage.job) ? 'succeeded' : 'failed');
        dirty=true;
      }
    }
    for (let progressed=true;progressed;) {
      progressed=false;
      for (const node of plan.graph.nodes) {
        const stage=byId.get(node.id)!;
        if (stage.state!=='pending') continue;
        const dependencies=node.dependencies.map(dependency=>({expected:dependency.when,current:byId.get(dependency.nodeId)!.state}));
        if (dependencies.some(dependency=>finished(dependency.current) && dependency.expected!==dependency.current))
          this.transition(stage,'skipped');
        else if (dependencies.every(dependency=>dependency.expected===dependency.current)) {
          if (node.kind==='role') this.assignRole(run,stage,node,plan,byId);
          else this.wait(stage,node,byId);
        } else continue;
        progressed=dirty=true;
      }
    }
    const state=stages.some(stage=>stage.state==='waitingUser') ? 'waitingUser' :
      stages.some(stage=>!finished(stage.state)) ? 'running' :
      stages.some(stage=>stage.state==='failed') ? 'failed' :
      stages.some(stage=>stage.state==='rejected') ? 'rejected' : 'completed';
    this.updateRun(run,state,dirty);
  }

  private updateRun(run:Run,state:RunState,dirty:boolean) {
    if (!dirty && state===run.state) return;
    const version=randomUUID();
    this.store.db.prepare(`UPDATE ${runs} SET state=?,version=? WHERE id=?`).run(state,version,run.id);
    Object.assign(run,{state,version});
  }

  private summary(run:Run,plan:Plan) {
    return {runId:run.id,requestId:run.requestId,sessionId:run.session,sourceTurnId:run.sourceTurn,templateId:plan.templateId,
      templateVersion:plan.templateVersion,state:run.state,version:run.version,paused:Boolean(run.paused),
      ...(plan.experienceVersion===1 ? {experienceVersion:1 as const} : {}),
      ...(run.paused===2 ? {resumeBlockedReason:'workflow_restore_superseded'} : {})};
  }

  private view(run:Run) {
    const plan=JSON.parse(run.plan) as Plan;
    const stages=new Map(this.stages(run.id).map(stage=>[stage.nodeId,stage]));
    return {...this.summary(run,plan),
      sources:plan.sources.map(({githubUrl,sha256},index)=>({index,sha256,...(githubUrl ? {githubUrl} : {})})),
      nodes:plan.graph.nodes.map(node=>{
        const stage=stages.get(node.id)!;
        const task=stage.job ? this.roles.receipt(run.actor,run.session,stage.requestId) : null;
        const payload=stage.payload ? JSON.parse(stage.payload) : null;
        return {nodeId:node.id,kind:node.kind,name:node.name,state:task?.status==='running' ? 'running' : stage.state,version:stage.version,
          ...(stage.state==='waitingUser' ? {questions:payload} : {}),
          ...(stage.state==='accepted' || stage.state==='rejected' ? {answer:payload} : {}),
          ...(stage.state==='failed' && payload?.error ? {error:payload.error} : {}),
          ...(task ? {task} : {})};
      })};
  }
}

export function pauseRestoredWorkflows(db:DatabaseSync,live:DatabaseSync) {
  const prior=live.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(runs)
    ? live.prepare(`SELECT version FROM ${runs} WHERE id=? AND actor=? AND session=?`) : undefined;
  const pause=db.prepare(`UPDATE ${runs} SET paused=?,version=? WHERE id=?`);
  for (const row of db.prepare(`SELECT id,actor,session,version,paused FROM ${runs} WHERE state IN ('running','waitingUser')`).all()) {
    const known=prior?.get(row.id!,row.actor!,row.session!);
    pause.run(row.paused===2 || (known && known.version!==row.version) ? 2 : 1,randomUUID(),row.id!);
  }
}

export function hasWorkflowRoleExperience(tables:Record<string,Record<string,unknown>[]>) {
  return tables[runs]?.some(row=>JSON.parse(String(row.plan)).experienceVersion===1) ?? false;
}

export function validateWorkflowBackup(tables:Record<string,Record<string,unknown>[]>,actor:string|undefined,experienceAllowed=false) {
  const admissions=new Map(tables.harness_project_admissions!.map(row=>[row.sessionId,row]));
  const folders=new Map(tables.harness_windows_projects!.map(row=>[row.project,row]));
  const turns=new Map(tables.turns!.map(row=>[row.id,row]));
  const sessions=new Map(tables.sessions!.map(row=>[row.id,row]));
  const roles=new Map(tables.harness_role_tasks!.map(row=>[row.jobId,row]));
  const reports=new Map(tables.harness_role_task_runs!.map(row=>[row.job,row.result]));
  const actual=new Map(tables[runs]!.map(row=>[row.id,row]));
  const graphNodes=new Map<unknown,Map<string,Node>>();
  const stagesByRun=new Map<unknown,Map<string,Stage>>();
  for (const raw of tables[nodes]!) {
    const stage=raw as unknown as Stage;
    const stages=stagesByRun.get(stage.run)??new Map<string,Stage>();
    if (stages.has(stage.nodeId)) throw invalidWorkflow();
    stages.set(stage.nodeId,stage);
    stagesByRun.set(stage.run,stages);
  }
  if (actual.size!==tables[runs]!.length) throw invalidWorkflow();
  for (const run of actual.values()) {
    const admission=admissions.get(run.session), folder=folders.get(run.project);
    const session=sessions.get(run.session);
    const plan=JSON.parse(String(run.plan)) as Plan;
    if (Object.hasOwn(plan,'experienceVersion') && (!experienceAllowed || plan.experienceVersion!==1)) throw invalidWorkflow();
    if (!session || run.actor!==actor || folder?.owner!==actor || folder?.rootSessionId!==run.root) throw invalidWorkflow();
    const frozen=admission ? JSON.parse(String(admission.configuration)) : undefined;
    if (session.deletedAt===null && (admission?.actor!==actor || admission?.rootSessionId!==run.root ||
        turns.get(run.sourceTurn)?.sessionId!==run.session || plan.templateId!==frozen?.template?.id ||
        plan.templateVersion!==frozen?.template?.version ||
        JSON.stringify(plan.graph)!==JSON.stringify(frozen?.template?.catalog?.workflow))) throw invalidWorkflow();
    const graph=teamTemplateConfiguration('',plan.graph,new Set(Object.keys(plan.roles))).workflow!;
    graphNodes.set(run.id,new Map(graph.nodes.map(node=>[node.id,node])));
    sources(plan.sources);
    workflowId(run.id); workflowId(run.requestId); workflowId(run.version);
    if (!['running','waitingUser','completed','failed','rejected','cancelled'].includes(String(run.state)) ||
        (run.paused!==0 && run.paused!==1 && run.paused!==2) || run.fingerprint!==digest(workflowStart({requestId:run.requestId,
          sourceTurnId:run.sourceTurn,sources:plan.sources,...(plan.experienceVersion===1 ? {experienceVersion:1} : {})})))
      throw invalidWorkflow();
    for (const [id,config] of Object.entries(plan.roles))
      if (config.roleId!==id || (frozen && !Object.values(frozen.template.catalog.roleIds).includes(id)) ||
          config.templateId!==plan.templateId || config.templateVersion!==plan.templateVersion ||
          (frozen && config.groupAgents!==frozen.template.catalog.groupAgents)) throw invalidWorkflow();
  }
  const matched=new Set<string>(), jobIds=new Set<unknown>();
  for (const stage of tables[nodes]!) {
    const run=actual.get(stage.run), node=graphNodes.get(stage.run)?.get(String(stage.nodeId));
    const key=JSON.stringify([stage.run,stage.nodeId]);
    if (!run || !node || matched.has(key) || !['pending','queued','waitingUser','succeeded','failed','accepted','rejected','skipped','cancelled'].includes(String(stage.state)))
      throw invalidWorkflow();
    matched.add(key);
    workflowId(stage.requestId); workflowId(stage.version);
    const related=stagesByRun.get(stage.run)!;
    const plan=JSON.parse(String(run.plan)) as Plan;
    if ((stage.state==='queued' || stage.state==='succeeded') && stage.job===null) throw invalidWorkflow();
    if (stage.job!==null) {
      const job=roles.get(stage.job);
      if (!job || node.kind!=='role' || job.actor!==actor || job.sourceSession!==run.session || job.sourceTurn!==run.sourceTurn ||
          job.roleId!==node.roleId || job.requestId!==stage.requestId || job.project!==run.project || jobIds.has(stage.job) ||
          String(job.configuration)!==JSON.stringify(plan.roles[node.roleId])) throw invalidWorkflow();
      const task=JSON.parse(String(job.description));
      if (task.experienceVersion!==plan.experienceVersion) throw invalidWorkflow();
      const projection=workflowProjection(task.workflow);
      if (projection.runId!==run.id || projection.nodeId!==node.id) throw invalidWorkflow();
      const assigned=node.dependencies.length===0 ? plan.sources : [];
      if (digest(task.inputRefs)!==digest(assigned.map(({path,sha256})=>({path,sha256}))) ||
          digest(projection.sources)!==digest(assigned.flatMap(({githubUrl,sha256},index)=>githubUrl ? [{index,githubUrl,sha256}] : [])))
        throw invalidWorkflow();
      const approved=new Set(ancestors(node,plan.graph,related).map(candidate=>candidate.nodeId));
      for (const ref of projection.upstream) {
        const origin=related.get(ref.nodeId);
        const result=JSON.parse(String(reports.get(origin?.job)));
        if (!approved.has(ref.nodeId) || origin?.state!=='succeeded' || digest(result)!==ref.digest ||
            result.summary!==ref.summary || digest(citations(result,plan.sources))!==digest(ref.citations)) throw invalidWorkflow();
      }
      for (const reply of projection.replies) {
        const origin=related.get(reply.nodeId);
        if (!approved.has(reply.nodeId) || origin?.state!==reply.decision ||
            digest(JSON.parse(origin.payload!).answers)!==digest(reply.answers)) throw invalidWorkflow();
      }
      if (stage.state==='succeeded' && (turns.get(stage.job)?.status!=='completed' || !reports.get(stage.job))) throw invalidWorkflow();
      jobIds.add(stage.job);
    }
    if (stage.state==='waitingUser' || stage.state==='accepted' || stage.state==='rejected') {
      if (node.kind!=='waitUser' || stage.job!==null) throw invalidWorkflow();
      const payload=JSON.parse(String(stage.payload));
      if (stage.state!=='waitingUser') {
        if (payload.decision!==stage.state) throw invalidWorkflow();
        workflowAnswers(payload.answers,value=>value);
      }
      workflowList(stage.state==='waitingUser' ? payload : payload.questions,12,value=>{
        const {questionId,prompt,required}=workflowObject(value,['questionId','prompt','required']);
        if (typeof required!=='boolean') throw invalidWorkflow();
        return {questionId:workflowQuestionId(questionId),prompt:workflowText(prompt,6000),required};
      });
    }
  }
  if (matched.size!==[...graphNodes.values()].reduce((sum,graph)=>sum+graph.size,0) ||
      [...roles.values()].some(row=>JSON.parse(String(row.description)).workflow && !jobIds.has(row.jobId))) throw invalidWorkflow();
  for (const command of tables[commands]!) {
    const run=actual.get(command.run), receipt=JSON.parse(String(command.receipt));
    if (!run || receipt.runId!==run.id || receipt.workflowRequestId!==run.requestId || receipt.requestId!==command.requestId) throw invalidWorkflow();
    workflowId(command.requestId); workflowId(receipt.version); workflowDigest(command.fingerprint);
  }
}
