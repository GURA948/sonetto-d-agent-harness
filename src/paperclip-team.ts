import { readFileSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { AppError } from './errors.js';
import type { ProjectDelivery } from './project-delivery.js';
import { dshSessionBoundary, EXPERIMENT_DSH_CLI, PRODUCT_DSH_SDK } from './project-team.js';
import { hashBytes } from './safe-archive.js';
import type { StateStore } from './state.js';
import type { MemberSkillSnapshot } from './harness-skills.js';
import type { AdmissionTemplate } from './project-admission.js';

type Binding = { projectId: string; sessionId: string; guraSessionId: string; workspaceId: string };
const questionFields = ['id','scenario','question','options','recommendation','impact'] as const;
type Workflow = {mode: 'W1'|'W2'|'W3'; reason: string; questions: Record<typeof questionFields[number],string>[]};
type Dispatch = { workflow?: Workflow; requestId: string; taskId: string; sourceTurnId: string; generation: number; brief: string };
type Role = { slug: string; name: string; description: string; model: string; mode: string; version: string; agentId: string };
type RoleProjection = { roles: Role[]; archivedRoles?: Role[]; revision?: number };
type Template = AdmissionTemplate;
type Artifact = { name: string; bytes: number; sha256: string; sha: string; content: string };
type ResourceStage = 'plan' | 'implement' | 'replan';
type ResourceWait = { stages: ResourceStage[] };
type Task = {
  sonetto: Binding & Omit<Dispatch, 'brief'|'workflow'>; status: string;
  sourceSessionId?: unknown; // Origin provenance is derived by H, never accepted from the adapter.
  implementationWaitRunId?: unknown;
  resourceWait?: ResourceWait;
  paperclip: { issueId: string | null; decisionId: string | null; guraAgentId: string; planIssueId: string | null };
  turns: { actor: string; agentId: string; issue: string; runId: string; sessionId: string; resumed: boolean;
    model: string; reasoningLevel?: string | null; roleVersion?: string | null; skillVersions?: string[]; defaultRoleVersion?: string }[];
  candidate: { sha: string; owner: string; role?: string } | null;
  reviews: { returns: unknown[]; approval: { sha: string; runId: string; reviewer: string; passed: boolean } | null };
  delivery: { receiptId: string; sha: string; runId: string; issueId: string; decisionId: string; employeeSessionId: string;
    artifact: Omit<Artifact,'sha'|'content'> } | null;
};
type ImplementationResume = { waitRunId: string; runId: string; generation: number };
type ImplementationResumeReceipt = Omit<ImplementationResume,'runId'> & {
  requestId: string; taskId: string; sourceTurnId: string; runId: string | null;
};
type ResumeCommand = Pick<ImplementationResumeReceipt,'requestId'|'generation'|'waitRunId'> & {
  project: string; sessionId: string; rejection: string | null;
};
type ResumeCommandResult = Pick<ImplementationResumeReceipt,'requestId'|'generation'|'waitRunId'|'runId'> & {
  commandId: string; rejection?: string;
};
type DeliveryError = { code: string; message: string; at: number; retryable: boolean };
type StoredTask = {
  project: string; requestId: string; binding: string; dispatch: string; cancelled: number;
  snapshot: string | null; receipt: string | null; artifact: string | null; invalidated: number; createStarted: number; deliveryError: string | null;
};
type Row = StoredTask;
type RetiredTask = StoredTask & { retiredAt: number };
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const sha = /^[0-9a-f]{40}$/;
const modes: Record<string, string> = { readonly:'advise', implement:'implement', review:'review' };
const teamSourceStates = ['queued','running','completed','interrupted'];
const replanStates = ['planning','blocked','todo','in_progress','in_review','changes_requested','awaiting_evidence','approved'];
const resourceTerminalStates = ['cancelled','invalidated','delivered','awaiting_answers'];

function isUuid(id: unknown): id is string {
  return typeof id==='string' && uuid.test(id);
}

function resourceWaitFor(task?: Task): ResourceWait | undefined {
  const waiting = task?.resourceWait;
  if (!task || task.delivery || !waiting || Object.keys(waiting).length!==1 || !Array.isArray(waiting.stages)) return;
  const {stages} = waiting;
  if (!stages.length || new Set(stages).size!==stages.length ||
      !stages.every(stage=>stage==='plan' || stage==='implement' || stage==='replan')) return;
  if (stages.includes('plan')) {
    if (stages.length===1 && task.status==='blocked' &&
        task.paperclip?.planIssueId===null && task.paperclip.issueId===null) return {stages};
    return;
  }
  const plan = task.paperclip?.planIssueId;
  if (!isUuid(plan)) return;
  if (stages.includes('implement') && (task.status!=='blocked' || task.paperclip.issueId!==null)) return;
  if (stages.includes('replan') && !replanStates.includes(task.status)) return;
  return {stages};
}

function workflowInput(input: unknown): Workflow | undefined {
  if (input===undefined) return;
  if (!input || typeof input!=='object' || Array.isArray(input)) throw new AppError('invalid_team_request');
  const value = input as Record<string,unknown>;
  const {mode,questions} = value;
  if (Object.keys(value).length!==3 || (mode!=='W1' && mode!=='W2' && mode!=='W3') ||
      !Array.isArray(questions) || questions.length>20 || (mode==='W3' && questions.length))
    throw new AppError('invalid_team_request');
  const ids = new Set<string>();
  return {mode,reason:text(value.reason,300),questions:questions.map((question: unknown)=>{
    if (!question || typeof question!=='object' || Array.isArray(question) ||
        Object.keys(question).length!==questionFields.length) throw new AppError('invalid_team_request');
    const values = question as Record<string,unknown>;
    const entry = Object.fromEntries(questionFields.map(key=>[key,text(values[key],300)])) as Workflow['questions'][number];
    if (ids.has(entry.id)) throw new AppError('invalid_team_request');
    ids.add(entry.id);
    return entry;
  })};
}

function text(value: unknown, limit: number) {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0') || Buffer.byteLength(value) > limit)
    throw new AppError('invalid_team_request');
  return value.trim();
}

export function initializePaperclipTeamSchema(db:DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS harness_product_team_roles(
      project TEXT PRIMARY KEY, roles TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS harness_product_team_seed(
        project TEXT PRIMARY KEY, snapshot TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS harness_product_team_tasks(
        project TEXT PRIMARY KEY, requestId TEXT NOT NULL, binding TEXT NOT NULL, dispatch TEXT NOT NULL,
        cancelled INTEGER NOT NULL DEFAULT 0, snapshot TEXT, receipt TEXT UNIQUE, artifact TEXT,
        invalidated INTEGER NOT NULL DEFAULT 0, createStarted INTEGER NOT NULL DEFAULT 1, deliveryError TEXT);
      CREATE TABLE IF NOT EXISTS harness_product_team_retired_requests(
        project TEXT NOT NULL, requestId TEXT NOT NULL, PRIMARY KEY(project,requestId));
      CREATE TABLE IF NOT EXISTS harness_product_team_task_history(
        project TEXT NOT NULL, requestId TEXT NOT NULL, binding TEXT NOT NULL, dispatch TEXT NOT NULL,
        cancelled INTEGER NOT NULL DEFAULT 0, snapshot TEXT, receipt TEXT UNIQUE, artifact TEXT,
        invalidated INTEGER NOT NULL DEFAULT 0, createStarted INTEGER NOT NULL DEFAULT 1, deliveryError TEXT,
        retiredAt INTEGER NOT NULL, PRIMARY KEY(project,requestId));
      CREATE TABLE IF NOT EXISTS harness_product_team_template_deletions(
        template TEXT PRIMARY KEY, deletedAt INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS harness_product_team_role_deletions(
        template TEXT NOT NULL, code TEXT NOT NULL, deletedAt INTEGER NOT NULL, PRIMARY KEY(template,code));
      CREATE TABLE IF NOT EXISTS harness_guardian_resume_commands(
        commandId TEXT PRIMARY KEY NOT NULL, project TEXT NOT NULL, sessionId TEXT NOT NULL,
        requestId TEXT NOT NULL, generation INTEGER NOT NULL, waitRunId TEXT NOT NULL,
        forwards INTEGER NOT NULL CHECK(forwards IN (0,1)), rejection TEXT);
      CREATE UNIQUE INDEX IF NOT EXISTS guardian_resume_forward_once
        ON harness_guardian_resume_commands(project,requestId,generation,waitRunId)
        WHERE forwards=1 AND rejection IS NULL;`);
  const columns=db.prepare('PRAGMA table_info(harness_product_team_tasks)').all();
  if (!columns.some(column=>column.name==='createStarted'))
    db.exec('ALTER TABLE harness_product_team_tasks ADD COLUMN createStarted INTEGER NOT NULL DEFAULT 1');
  if (!columns.some(column=>column.name==='deliveryError'))
    db.exec('ALTER TABLE harness_product_team_tasks ADD COLUMN deliveryError TEXT');
}

/** A durable Sonetto binding and outbox around the product adapter's native Paperclip decisions. */
export class PaperclipTeam {
  private readonly inflight = new Map<string, Promise<unknown>>();

  static configured(store: StateStore, delivery: ProjectDelivery, env: NodeJS.ProcessEnv, clean: (text: string) => string) {
    const origin = env.MUSE_PAPERCLIP_ADAPTER_URL;
    const tokenFile = env.MUSE_PAPERCLIP_TOKEN_FILE;
    if (!origin && !tokenFile) return;
    if (!origin || !tokenFile) throw Error('Configure both the loopback Paperclip adapter and its protected token file.');
    const url = new URL(origin);
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.username || url.password ||
        url.pathname !== '/' || url.search || url.hash) throw Error('Paperclip adapter requires a loopback HTTP origin.');
    const token = readFileSync(tokenFile, 'utf8').trim();
    if (!/^[a-f0-9]{64}$/.test(token)) throw Error('Invalid Paperclip adapter credential file.');
    return new PaperclipTeam(store,delivery,url,token,clean);
  }

  private constructor(private readonly store: StateStore, private readonly delivery: ProjectDelivery,
    private readonly origin: URL, private readonly token: string, private readonly clean: (text: string) => string) {
    initializePaperclipTeamSchema(store.db);
  }

  private async request<T>(project: string, suffix: string, method = 'GET', body?: object, timeoutMs = 6_500, idempotencyKey?: string): Promise<T> {
    return this.adapter<T>('/v1/projects/' + encodeURIComponent(project) + suffix,method,body,timeoutMs,idempotencyKey);
  }

  private async adapter<T>(path: string, method: string, body?: object, timeoutMs = 6_500, idempotencyKey?: string): Promise<T> {
    try {
      const response = await fetch(new URL(path,this.origin), {
        method, redirect:'error', signal:AbortSignal.timeout(timeoutMs),
        headers:{authorization:'Bearer '+this.token,...(body ? {'content-type':'application/json'} : {}),
          ...(idempotencyKey ? {'Idempotency-Key':idempotencyKey} : {})},
        ...(body ? {body:JSON.stringify(body)} : {}),
      });
      // Legacy Python adapters implement no DELETE handler and reply with HTML 501.
      // Treat that as a missing template route before decoding the JSON response.
      if (method === 'DELETE' && path.startsWith('/v1/team/templates/') && response.status === 501)
        throw new AppError('not_found', 404);
      const value = response.status === 204 || response.headers.get('content-length') === '0' ? {} : await response.json() as { error?: unknown };
      if (response.ok) return value as T;
      const guardianResume = path.endsWith('/resume-implementation') || path.includes('/implementation-resume-receipts/');
      if (([400,404,409].includes(response.status) || (response.status===403 && guardianResume)) &&
          typeof value?.error === 'string' && /^[a-zA-Z_]{1,64}$/.test(value.error))
        throw new AppError(value.error,response.status);
    } catch (error) {
      if (error instanceof AppError) throw error;
    }
    throw new AppError('team_adapter_unavailable',503);
  }

  async bind({ projectId, ...binding }: Binding) {
    // The first bind provisions a Paperclip project and its built-in employees.
    const seed = this.projectSeed(projectId);
    const result = await this.request<{ sonetto: Binding }>(projectId,'','PUT',
      seed ? {...binding,templateRoles:seed.roles} : binding,30_000);
    if (!Object.entries({projectId,...binding}).every(([key,value]) => result.sonetto?.[key as keyof Binding] === value))
      throw new AppError('project_binding_conflict',409);
  }

  private roleView(role: Role) {
    return {code:role.slug,name:role.name,purpose:role.description,model:role.model || 'gateway-default',
      version:role.version,employeeId:role.agentId,toolTemplate:Object.keys(modes).find(key => modes[key]===role.mode)};
  }

  private cachedRoles(project: string): RoleProjection | undefined {
    const row = this.store.db.prepare('SELECT roles FROM harness_product_team_roles WHERE project=?').get(project);
    if (!row) return;
    const cached = JSON.parse(String(row.roles)) as Role[] | RoleProjection;
    return Array.isArray(cached) ? {roles:cached} : cached;
  }

  private saveRoles(project: string, projection: RoleProjection) {
    this.store.atomic(() => {
      const prior = this.cachedRoles(project);
      if ((projection.revision ?? -1) < (prior?.revision ?? -1)) return;
      this.store.db.prepare(`INSERT INTO harness_product_team_roles VALUES(?,?)
        ON CONFLICT(project) DO UPDATE SET roles=excluded.roles`).run(project,JSON.stringify(projection));
    });
  }

  async roles(binding: Binding, data?: Record<string, unknown>) {
    const project = binding.projectId;
    let registered: Role | undefined;
    if (data) {
      this.assertOpen(project);
      const requestId = text(data.requestId,300), slug = text(data.code,33), name = text(data.name,80);
      const mode = typeof data.toolTemplate === 'string' && Object.hasOwn(modes,data.toolTemplate) && modes[data.toolTemplate];
      if (!uuid.test(requestId) || !mode || !/^[a-z][a-z0-9-]{1,32}$/.test(slug)) throw new AppError('invalid_team_role');
      const description = this.clean(text(data.purpose,300)), instructions = this.clean(text(data.instruction,12000));
      const model = data.model === undefined || data.model === 'gateway-default' ? '' : text(data.model,128);
      await this.bind(binding);
      this.store.db.prepare("INSERT OR IGNORE INTO harness_product_team_roles VALUES(?,'[]')").run(project);
      this.assertOpen(project);
      registered = await this.request<Role>(project,'/roles','POST',{requestId,slug,name:this.clean(name),description,instructions,model,mode});
    }
    let result: RoleProjection;
    try { result = await this.request<RoleProjection>(project,'/roles'); }
    catch (error) {
      if (!data && error instanceof AppError && error.code==='project_not_bound') return {roles:[]};
      throw error;
    }
    this.saveRoles(project,result);
    return registered ? this.roleView(registered) : {roles:result.roles.map(role=>this.roleView(role))};
  }

  async roleSettings(project: string, edit?: { binding: Binding; code: string; input: Record<string, unknown>; skills?: MemberSkillSnapshot[] }): Promise<Record<string,unknown>> {
    if (!edit) {
      const {projection,...settings} = await this.request<Record<string,unknown> & {projection?:RoleProjection}>(project,'/role-settings');
      if (projection) this.saveRoles(project,projection);
      return settings;
    }
    const {code,input,binding,skills} = edit;
    const {expectedVersion,instructions,modelStrategy,model,reasoningLevel} = input;
    if (!/^[a-z][a-z0-9-]{1,30}$/.test(code) || typeof expectedVersion!=='string' ||
        !/^(?:[a-f0-9-]{36}|[a-f0-9]{64})$/.test(expectedVersion) ||
        typeof instructions!=='string' || instructions.includes('\0') || Array.from(instructions).length>4000 ||
        !['inherit','fixed','gura'].includes(String(modelStrategy)) ||
        (modelStrategy==='fixed' ? typeof model!=='string' || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(model) : model!==null) ||
        (reasoningLevel!==null && typeof reasoningLevel!=='string')) throw new AppError('invalid_role_settings');
    await this.bind(binding);
    return this.request(project,'/role-settings/'+encodeURIComponent(code),'PUT',{
      expectedVersion,instructions:this.clean(instructions),modelStrategy,model,reasoningLevel,
      ...(skills === undefined ? {} : {skills}),
    });
  }

  private templateDeleted(id: string) {
    return Boolean(this.store.db.prepare('SELECT 1 FROM harness_product_team_template_deletions WHERE template=?').get(id));
  }

  private roleDeleted(template: string, code: string) {
    return Boolean(this.store.db.prepare('SELECT 1 FROM harness_product_team_role_deletions WHERE template=? AND code=?')
      .get(template,code));
  }

  private templateView(value: Record<string,unknown>) {
    if (!Array.isArray(value.roles)) return value;
    const deleted = new Set(this.store.db.prepare('SELECT code FROM harness_product_team_role_deletions WHERE template=?')
      .all(value.id as string).map(row=>String(row.code)));
    const roles = (value.roles as Record<string,unknown>[]).filter(role=>!deleted.has(String(role.code)))
      .map(role=>({ ...role, preset:typeof role.preset==='boolean' ? role.preset :
        value.builtin===true && typeof value.id==='string' && typeof role.key==='string' && role.code===value.id+'-'+role.key }));
    return { ...value, roles };
  }

  private async readTemplate(id: string) {
    let template: Record<string,unknown>;
    try { template = await this.adapter<Record<string,unknown>>('/v1/team/templates/'+encodeURIComponent(id),'GET'); }
    catch (error) {
      if (error instanceof AppError && ['not_found','team_template_not_found'].includes(error.code))
        throw new AppError('team_template_not_found',404);
      throw error;
    }
    if (!template || template.id!==id || typeof template.version!=='string' || !Array.isArray(template.roles))
      throw new AppError('team_adapter_unavailable',503);
    return template;
  }

  async templates(method: 'GET'|'POST'|'PUT'|'DELETE', suffix: string, data?: Record<string,unknown>) {
    const parts=suffix.split('/').filter(Boolean);
    if (method==='GET') {
      if (!parts.length) {
        const value=await this.adapter<{templates:Record<string,unknown>[]}>('/v1/team/templates','GET');
        if (!value || !Array.isArray(value.templates)) throw new AppError('team_adapter_unavailable',503);
        return { templates:value.templates.filter(template=>!this.templateDeleted(String(template.id))).map(template=>this.templateView(template)) };
      }
      if (parts.length!==1) throw new AppError('not_found',404);
      if (this.templateDeleted(parts[0]!)) throw new AppError('team_template_not_found',404);
      return this.templateView(await this.readTemplate(parts[0]!));
    }
    if (method==='DELETE') {
      if (parts.length===1) return this.deleteTemplate(parts[0]!);
      if (parts.length===3 && parts[1]==='roles') return this.deleteTemplateRole(parts[0]!,parts[2]!);
      throw new AppError('not_found',404);
    }
    if (method==='PUT' && parts.length===1 && this.templateDeleted(parts[0]!))
      throw new AppError('team_template_not_found',404);
    if (parts.length===2 && parts[1]==='roles' && this.templateDeleted(parts[0]!))
      throw new AppError('team_template_not_found',404);
    if (parts.length===3 && parts[1]==='roles' && (this.templateDeleted(parts[0]!) || this.roleDeleted(parts[0]!,parts[2]!)))
      throw new AppError(this.templateDeleted(parts[0]!) ? 'team_template_not_found' : 'team_role_not_found',404);
    const resurrect=method==='POST' && parts.length===2 && parts[1]==='roles' && data && typeof data.code==='string'
      ? {template:parts[0]!,code:data.code} : undefined;
    const result=await this.adapter<Record<string,unknown>>('/v1/team/templates'+suffix,method,data);
    if (resurrect) {
      this.store.db.prepare('DELETE FROM harness_product_team_role_deletions WHERE template=? AND code=?').run(resurrect.template,resurrect.code);
      return { ...result, preset:false };
    }
    return result && this.templateView(result);
  }

  private async deleteTemplate(id: string) {
    if (this.templateDeleted(id)) throw new AppError('team_template_not_found',404);
    if ((await this.readTemplate(id)).builtin === true) throw new AppError('builtin_protected',409);
    try {
      return await this.adapter('/v1/team/templates/'+encodeURIComponent(id),'DELETE');
    }
    catch (error) {
      if (!(error instanceof AppError && error.code==='not_found')) throw error;
    }
    this.store.atomic(()=>{
      this.store.db.prepare('INSERT OR IGNORE INTO harness_product_team_template_deletions VALUES(?,?)').run(id,Date.now());
    });
    return { deleted:true, templateId:id };
  }

  private async deleteTemplateRole(template: string, code: string) {
    if (this.templateDeleted(template)) throw new AppError('team_template_not_found',404);
    if (this.roleDeleted(template,code)) throw new AppError('team_role_not_found',404);
    const value=this.templateView(await this.readTemplate(template));
    const role=(value.roles as Record<string,unknown>[]).find(role=>role.code===code);
    if (!role) throw new AppError('team_role_not_found',404);
    if (role.preset===true) throw new AppError('builtin_protected',409);
    try {
      return await this.adapter('/v1/team/templates/'+encodeURIComponent(template)+'/roles/'+encodeURIComponent(code),'DELETE');
    }
    catch (error) {
      if (!(error instanceof AppError && error.code==='not_found')) throw error;
    }
    this.store.atomic(()=>{
      this.store.db.prepare('INSERT OR IGNORE INTO harness_product_team_role_deletions VALUES(?,?,?)').run(template,code,Date.now());
    });
    return { deleted:true, templateId:template, code };
  }

  async templateSnapshot(id: string) {
    if (this.templateDeleted(id)) throw new AppError('team_template_not_found',404);
    const template = this.templateView(await this.readTemplate(id)) as unknown as Template;
    if (!template || template.id!==id || typeof template.version!=='string' || !Array.isArray(template.roles) ||
        (template.defaultPreset!==undefined && template.defaultPreset!=='standard' && template.defaultPreset!=='minimal'))
      throw new AppError('team_adapter_unavailable',503);
    return {id,version:template.version,roles:template.roles.map(({preset: _preset,...role})=>role),
      ...(template.defaultPreset===undefined ? {} : {defaultPreset:template.defaultPreset})};
  }

  assertTemplateAvailable(id:string) {
    if (this.templateDeleted(id)) throw new AppError('team_template_not_found',404);
    // Legacy adapter role-delete fallbacks have no corresponding adapter version.
    if (this.store.db.prepare('SELECT 1 FROM harness_product_team_role_deletions WHERE template=?').get(id))
      throw new AppError('team_template_version_stale',409);
  }

  projectSeed(project: string) {
    const row = this.store.db.prepare('SELECT snapshot FROM harness_product_team_seed WHERE project=?').get(project);
    return row ? JSON.parse(String(row.snapshot)) as Template : undefined;
  }

  freezeProjectSeed(project: string, template: Template) {
    this.store.db.prepare('INSERT INTO harness_product_team_seed VALUES(?,?)').run(project,JSON.stringify(template));
  }

  async start(binding: Binding, taskId: string, sourceTurnId: string, requestId: unknown, brief: unknown, workflowValue?: unknown) {
    const key = text(requestId,300);
    if (!uuid.test(key)) throw new AppError('invalid_team_request');
    const project = binding.projectId;
    const identity = JSON.stringify(binding), instruction = this.clean(text(brief,12000));
    const workflow = workflowInput(workflowValue);
    this.assertOpen(project);
    const retired = this.retired(project,key);
    if (retired) {
      const generation = (JSON.parse(retired.dispatch) as Dispatch).generation;
      const dispatch: Dispatch = {requestId:key,taskId,sourceTurnId,generation,brief:instruction,...(workflow ? {workflow} : {})};
      if (retired.binding!==identity || retired.dispatch!==JSON.stringify(dispatch))
        throw new AppError('team_task_conflict',409);
      return this.taskFrom(retired);
    }
    if (this.store.db.prepare('SELECT 1 FROM harness_product_team_retired_requests WHERE project=? AND requestId=?').get(project,key))
      throw new AppError('team_task_cancelled',409);
    const prior = this.row(project);
    if (prior && prior.requestId!==key && !prior.receipt && !prior.cancelled &&
        !this.taskPresentation(prior,prior.snapshot ? JSON.parse(prior.snapshot) as Task : undefined).resourceWait &&
        prior.deliveryError && (JSON.parse(prior.deliveryError) as DeliveryError).retryable===false) {
      await this.cancel(project,prior.requestId);
    }
    const pending = this.row(project);
    if (pending?.cancelled && !pending.invalidated && pending.requestId!==key) {
      if (this.inflight.has(project)) throw new AppError('team_invalidation_pending',409);
      await this.refresh(project);
    }
    const delivered = this.row(project);
    if (delivered?.receipt && delivered.requestId!==key) {
      // Delivery is a terminal state for one request, not for the project. The
      // next request retires the delivered generation at the adapter so the
      // same team and project context can continue in an isolated generation.
      await this.rollOver(delivered,key,binding,identity,instruction,taskId,sourceTurnId,workflow);
    } else {
      this.store.atomic(() => {
        this.assertOpen(project);
        const existing = this.row(project);
        const generation = existing ? (JSON.parse(existing.dispatch) as Dispatch).generation : 1;
        const dispatch: Dispatch = {requestId:key,taskId,sourceTurnId,generation,brief:instruction,...(workflow ? {workflow} : {})};
        if (existing?.requestId===key) {
          if (existing.binding!==identity || existing.dispatch!==JSON.stringify(dispatch))
            throw new AppError('team_task_conflict',409);
          return;
        }
        if (existing?.receipt) throw new AppError('team_task_conflict',409);
        if (this.store.db.prepare('SELECT 1 FROM harness_product_team_retired_requests WHERE project=? AND requestId=?').get(project,key))
          throw new AppError('team_task_cancelled',409);
        if (existing && !existing.invalidated) throw new AppError('team_task_conflict',409);
        if (existing) {
          this.store.db.prepare('INSERT INTO harness_product_team_retired_requests VALUES(?,?)')
            .run(project,existing.requestId);
          dispatch.generation++;
          this.store.db.prepare(`UPDATE harness_product_team_tasks SET requestId=?,binding=?,dispatch=?,
            cancelled=0,invalidated=0,snapshot=NULL,receipt=NULL,artifact=NULL,createStarted=0,deliveryError=NULL WHERE project=?`)
            .run(key,identity,JSON.stringify(dispatch),project);
        } else this.store.db.prepare(`INSERT INTO harness_product_team_tasks(project,requestId,binding,dispatch,createStarted)
          VALUES(?,?,?,?,0)`).run(project,key,identity,JSON.stringify(dispatch));
      });
    }
    const row = this.row(project)!;
    if (!row.cancelled && !row.receipt) {
      // An accepted dispatch has an adapter snapshot. Delivery is handled by polling.
      if (!row.snapshot) {
        const failure = row.deliveryError && JSON.parse(row.deliveryError) as DeliveryError;
        if (failure && !failure.retryable) throw new AppError(failure.code,409);
        await this.refresh(project);
      }
    }
    return this.task(project,key);
  }

  private async rollOver(prior: Row, key: string, binding: Binding, identity: string,
    instruction: string, taskId: string, sourceTurnId: string, workflow?: Workflow) {
    const project = binding.projectId;
    const oldDispatch = JSON.parse(prior.dispatch) as Dispatch;
    if (prior.createStarted) {
      try {
        await this.request(project,'/tasks/'+encodeURIComponent(prior.requestId)+'/invalidate','POST',
          {generation:oldDispatch.generation});
      } catch (error) {
        // A delivered task that the adapter no longer knows cannot be the
        // current generation; keep the old row so the caller can retry.
        if (!(error instanceof AppError) || error.status!==404) throw error;
      }
    }
    this.store.atomic(() => {
      this.assertOpen(project);
      const existing = this.row(project);
      if (existing?.requestId===key) {
        const current = JSON.parse(existing.dispatch) as Dispatch;
        if (existing.binding!==identity || current.taskId!==taskId || current.sourceTurnId!==sourceTurnId ||
            current.brief!==instruction || JSON.stringify(current.workflow)!==JSON.stringify(workflow)) throw new AppError('team_task_conflict',409);
        return;
      }
      if (!existing || existing.requestId!==prior.requestId || existing.receipt!==prior.receipt ||
          existing.dispatch!==prior.dispatch || existing.binding!==prior.binding)
        throw new AppError('team_task_conflict',409);
      if (this.store.db.prepare('SELECT 1 FROM harness_product_team_retired_requests WHERE project=? AND requestId=?')
        .get(project,key)) throw new AppError('team_task_cancelled',409);
      const dispatch: Dispatch = {requestId:key,taskId,sourceTurnId,generation:oldDispatch.generation+1,brief:instruction,...(workflow ? {workflow} : {})};
      this.store.db.prepare(`INSERT INTO harness_product_team_task_history(
        project,requestId,binding,dispatch,cancelled,snapshot,receipt,artifact,invalidated,createStarted,deliveryError,retiredAt)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(project,existing.requestId,existing.binding,existing.dispatch,
          existing.cancelled,existing.snapshot,existing.receipt,existing.artifact,existing.invalidated,
          existing.createStarted,existing.deliveryError,Date.now());
      this.store.db.prepare('INSERT INTO harness_product_team_retired_requests VALUES(?,?)')
        .run(project,existing.requestId);
      this.store.db.prepare(`UPDATE harness_product_team_tasks SET requestId=?,binding=?,dispatch=?,
        cancelled=0,invalidated=0,snapshot=NULL,receipt=NULL,artifact=NULL,createStarted=0,deliveryError=NULL WHERE project=?`)
        .run(key,identity,JSON.stringify(dispatch),project);
    });
  }

  private taskFrom(row: StoredTask, viewSession?: string) {
    const snapshot = row.snapshot ? JSON.parse(row.snapshot) as Task : undefined;
    const {brief: _,workflow,...dispatch} = JSON.parse(row.dispatch) as Dispatch;
    const {resourceWait: _waiting,sourceSessionId: _untrustedSource,implementationWaitRunId: _waitRun,...view} = snapshot ??
      {resourceWait:undefined,sourceSessionId:undefined,implementationWaitRunId:undefined,
        sonetto:{...JSON.parse(row.binding) as Binding,...dispatch},...(workflow ? {workflow} : {})};
    return {...view,
      ...this.taskPresentation(row,snapshot,viewSession),
      status:row.cancelled ? 'invalidated' : snapshot?.status ?? 'pending',
      deliveryStatus:row.receipt ? 'delivered' : 'pending', receiptId:row.receipt,
      ...(row.deliveryError ? {deliveryError:JSON.parse(row.deliveryError) as DeliveryError} : {}),
      sessionBoundary:dshSessionBoundary(PRODUCT_DSH_SDK,EXPERIMENT_DSH_CLI)};
  }

  task(project: string, requestId: string, artifact = false, viewSession?: string) {
    const current = this.row(project);
    const row = current?.requestId===requestId ? current : this.retired(project,requestId);
    if (!row) throw new AppError('team_task_not_found',404);
    if (artifact) {
      if (!row.artifact || !row.receipt) throw new AppError('artifact_not_delivered',409);
      return JSON.parse(row.artifact) as Artifact;
    }
    return this.taskFrom(row,viewSession);
  }

  list(project: string, viewSession: string) {
    const row = this.row(project);
    return {tasks:row ? [this.taskFrom(row,viewSession)] : []};
  }

  projection(project: string, session: string) {
    const roleRow = this.cachedRoles(project);
    const roles = (roleRow?.roles ?? []).map(role=>this.roleView(role));
    const known = [...roles,...(roleRow?.archivedRoles ?? []).map(role=>this.roleView(role))];
    const row = this.row(project);
    if (!roleRow && !row) return;
    const snapshot = row?.snapshot ? JSON.parse(row.snapshot) as Task : undefined;
    const implementation = snapshot?.turns.filter(turn=>turn.issue===snapshot.paperclip.issueId &&
      (snapshot.candidate ? turn.agentId===snapshot.candidate.owner :
        known.some(role=>role.employeeId===turn.agentId && role.toolTemplate==='implement') || turn.actor==='developer')).at(-1);
    const employee = implementation && (known.find(role=>role.employeeId===implementation.agentId)?.name ?? implementation.actor);
    const resourceWait = row && this.taskPresentation(row,snapshot,session).resourceWait;
    return {roles,tasks:row ? [{title:'Focus Summary',employee:employee ?? 'gura',requestId:row.requestId,
      review:row.cancelled ? 'invalidated' : snapshot?.status ?? 'pending',
      ...(resourceWait ? {resourceWait} : {}),
      ...(row.deliveryError ? {deliveryError:JSON.parse(row.deliveryError) as DeliveryError} : {}),
      ...(row.receipt ? {artifact:'/v1/sessions/'+session+'/workbench/team/tasks/'+row.requestId+'/artifact'} : {})}] : []};
  }

  async answer(project: string, requestId: string, input: Record<string,unknown>, viewSession: string) {
    this.assertOpen(project);
    const row = this.row(project);
    if (!row || row.requestId!==requestId) throw new AppError('team_task_not_found',404);
    const dispatch = JSON.parse(row.dispatch) as Dispatch;
    const binding = JSON.parse(row.binding) as Binding;
    if (row.cancelled || row.receipt || input.generation!==dispatch.generation)
      throw new AppError('stale_generation',409);
    const questionId = text(input.questionId,300), decision = input.decision;
    if (!dispatch.workflow?.questions.some(question=>question.id===questionId))
      throw new AppError('question_not_found',404);
    if (decision!=='answer' && (decision!=='delegate' || input.answer!==''))
      throw new AppError('invalid_team_request');
    const answer = decision==='answer' ? text(input.answer,300) : '';
    while (this.inflight.has(project)) await this.inflight.get(project);
    const active = this.row(project);
    if (active?.dispatch!==row.dispatch || active.cancelled || active.receipt)
      throw new AppError('stale_generation',409);
    this.assertOpen(project);
    const state = this.sourceState(binding,dispatch);
    if (!state || state.archived || !['queued','running','completed','interrupted'].includes(String(state.status)))
      throw new AppError('project_scope_mismatch',403);
    const path = '/tasks/'+encodeURIComponent(requestId)+'/answers';
    const work = this.request<Task>(project,path,'POST',{generation:dispatch.generation,questionId,decision,answer})
      .then(snapshot=>{
        this.checkIdentity(snapshot,binding,dispatch);
        const write = this.store.db.prepare(`UPDATE harness_product_team_tasks SET snapshot=?,deliveryError=NULL
          WHERE project=? AND dispatch=? AND cancelled=0 AND receipt IS NULL`)
          .run(JSON.stringify(snapshot),project,row.dispatch);
        if (!write.changes) throw new AppError('stale_generation',409);
      }).finally(()=>this.inflight.delete(project));
    this.inflight.set(project,work);
    await work;
    return this.task(project,requestId,false,viewSession);
  }

  async resumeImplementation(project: string, session: string, requestId: string, input: Record<string,unknown>) {
    if (!isUuid(input.waitRunId) || !Number.isSafeInteger(input.generation)) throw new AppError('invalid_team_request');
    const waitRunId = input.waitRunId;
    while (this.inflight.has(project)) await this.inflight.get(project)?.catch(()=>undefined);
    this.assertOpen(project);
    const row = this.row(project);
    if (!row || row.requestId!==requestId) throw new AppError('team_task_not_found',404);
    const binding = JSON.parse(row.binding) as Binding;
    const dispatch = JSON.parse(row.dispatch) as Dispatch;
    if (binding.projectId!==project || dispatch.requestId!==requestId || row.cancelled || row.invalidated ||
        row.receipt || input.generation!==dispatch.generation) throw new AppError('stale_generation',409);
    const source = this.sourceState(binding,dispatch);
    if (!source || source.sourceSessionId!==session || source.archived || !teamSourceStates.includes(String(source.status)))
      throw new AppError('project_scope_mismatch',403);

    // Only the explicit owner request supplies this intent. The adapter rechecks
    // the original task and asks Paperclip for the exact receipt before it writes.
    const path = '/tasks/'+encodeURIComponent(requestId)+'/resume-implementation';
    const work = this.request<ImplementationResume>(project,path,'POST',{waitRunId,
      generation:dispatch.generation,taskId:dispatch.taskId,sourceTurnId:dispatch.sourceTurnId,expiresAt:Date.now()+15_000},12_000)
      .then(receipt=>{
        if (receipt?.waitRunId!==waitRunId || !isUuid(receipt.runId) || receipt.runId===waitRunId ||
            receipt.generation!==dispatch.generation) throw new AppError('team_adapter_unavailable',503);
        return {waitRunId,runId:receipt.runId,generation:receipt.generation};
      }).finally(()=>this.inflight.delete(project));
    this.inflight.set(project,work);
    return work;
  }

  private implementationReceiptSource(project: string, session: string, requestId: string, generation: number) {
    const current = this.row(project);
    const row = current?.requestId===requestId ? current : this.retired(project,requestId);
    if (!row) throw new AppError('team_task_not_found',404);
    const binding = JSON.parse(row.binding) as Binding;
    const dispatch = JSON.parse(row.dispatch) as Dispatch;
    if (binding.projectId!==project || dispatch.requestId!==requestId || dispatch.generation!==generation)
      throw new AppError('stale_generation',409);
    const source = this.sourceState(binding,dispatch);
    if (!source || source.sourceSessionId!==session || source.archived || !teamSourceStates.includes(String(source.status)))
      throw new AppError('project_scope_mismatch',403);
    return dispatch;
  }

  async implementationResumeReceipt(project: string, session: string, requestId: string,
    generation: number, waitRunId: unknown) {
    if (!isUuid(requestId) || !isUuid(waitRunId) || !Number.isSafeInteger(generation) || generation<1)
      throw new AppError('invalid_team_request');
    const {taskId,sourceTurnId} = this.implementationReceiptSource(project,session,requestId,generation);
    const receipt = await this.request<ImplementationResumeReceipt>(project,
      '/tasks/'+requestId+'/implementation-resume-receipts/'+generation+'/'+waitRunId);
    if (!receipt || receipt.requestId!==requestId || receipt.generation!==generation || receipt.waitRunId!==waitRunId ||
        receipt.taskId!==taskId || receipt.sourceTurnId!==sourceTurnId ||
        (receipt.runId!==null && (!isUuid(receipt.runId) || receipt.runId===waitRunId)))
      throw new AppError('team_adapter_unavailable',503);
    const authorized = this.implementationReceiptSource(project,session,requestId,generation);
    if (authorized.taskId!==taskId || authorized.sourceTurnId!==sourceTurnId)
      throw new AppError('project_scope_mismatch',403);
    return {requestId,generation,waitRunId,runId:receipt.runId};
  }

  private resumeCommand(commandId: string) {
    return this.store.db.prepare('SELECT * FROM harness_guardian_resume_commands WHERE commandId=?')
      .get(commandId) as ResumeCommand|undefined;
  }

  private resumeForwardOwner(project: string, requestId: string, generation: number, waitRunId: string) {
    return this.store.db.prepare(`SELECT commandId FROM harness_guardian_resume_commands
      WHERE project=? AND requestId=? AND generation=? AND waitRunId=? AND forwards=1 AND rejection IS NULL`)
      .get(project,requestId,generation,waitRunId)?.commandId;
  }

  private assertImplementationWait(project: string, session: string, requestId: string,
    generation: number, waitRunId: string) {
    this.assertOpen(project);
    this.implementationReceiptSource(project,session,requestId,generation);
    const row = this.row(project);
    if (!row || row.requestId!==requestId || this.taskPresentation(row,row.snapshot ? JSON.parse(row.snapshot) as Task : undefined,
        session).implementationWaitRunId!==waitRunId) throw new AppError('guardian_wait_changed',409);
  }

  async implementationResumeCommand(project: string, session: string, commandId: string,
    input?: Record<string,unknown>): Promise<ResumeCommandResult> {
    if (!isUuid(commandId)) throw new AppError('invalid_team_request');
    const prior = this.resumeCommand(commandId);
    if (prior) {
      if (prior.project!==project || prior.sessionId!==session) throw new AppError('guardian_command_not_found',404);
      const {requestId,generation,waitRunId,rejection} = prior;
      if (input && (input.requestId!==requestId || input.generation!==generation || input.waitRunId!==waitRunId))
        throw new AppError('guardian_command_conflict',409);
      if (rejection) {
        this.implementationReceiptSource(project,session,requestId,generation);
        return {commandId,requestId,generation,waitRunId,runId:null,rejection};
      }
      return {commandId,...await this.implementationResumeReceipt(project,session,requestId,generation,waitRunId)};
    }
    if (!input) throw new AppError('guardian_command_not_found',404);
    const {requestId,generation,waitRunId} = input;
    if (!isUuid(requestId) || !isUuid(waitRunId) || typeof generation!=='number' ||
        !Number.isSafeInteger(generation) || generation<1) throw new AppError('invalid_team_request');

    // A click made while the first request is in flight must remain a readback,
    // even if it waits here until that request's ambiguous response arrives.
    const previousForward = this.inflight.has(project) ? undefined
      : this.resumeForwardOwner(project,requestId,generation,waitRunId);
    while (this.inflight.has(project)) await this.inflight.get(project)?.catch(()=>undefined);
    if (this.resumeCommand(commandId)) return this.implementationResumeCommand(project,session,commandId,input);
    this.assertImplementationWait(project,session,requestId,generation,waitRunId);
    const probe = previousForward===undefined ? undefined
      : await this.implementationResumeReceipt(project,session,requestId,generation,waitRunId)
        .then(receipt=>({receipt}),(error: unknown)=>({error}));
    const receipt = probe && 'receipt' in probe ? probe.receipt : undefined;
    if (probe && !receipt?.runId) this.assertImplementationWait(project,session,requestId,generation,waitRunId);
    const admission = this.store.atomic(() => {
      if (this.resumeCommand(commandId)) return 'replay';
      const active = this.resumeForwardOwner(project,requestId,generation,waitRunId);
      // Only this newly confirmed command may take the exact old reservation.
      // Paperclip still arbitrates any earlier write racing the verified read.
      let forwards = active===undefined && probe===undefined;
      if (receipt?.runId===null && previousForward!==undefined && active===previousForward && !this.inflight.has(project)) {
        forwards = this.store.db.prepare(`UPDATE harness_guardian_resume_commands SET forwards=0
          WHERE commandId=? AND forwards=1 AND rejection IS NULL`).run(previousForward).changes===1;
      }
      this.store.db.prepare('INSERT INTO harness_guardian_resume_commands VALUES(?,?,?,?,?,?,?,NULL)')
        .run(commandId,project,session,requestId,generation,waitRunId,forwards ? 1 : 0);
      return forwards ? 'forward' : 'alias';
    });
    // Even an unreachable authority leaves this command registered for cold
    // readback. Its replay can never become a fresh confirmation.
    if (admission==='alias' && probe && 'error' in probe) throw probe.error;
    if (admission==='alias' && receipt?.runId) return {commandId,...receipt};
    if (admission!=='forward') return this.implementationResumeCommand(project,session,commandId,input);
    try {
      return {commandId,requestId,...await this.resumeImplementation(project,session,requestId,{generation,waitRunId})};
    } catch (error) {
      if (error instanceof AppError &&
          ['guardian_resources_still_waiting','task_still_running','guardian_confirmation_expired'].includes(error.code)) {
        this.store.db.prepare('UPDATE harness_guardian_resume_commands SET rejection=? WHERE commandId=?').run(error.code,commandId);
      }
      throw error;
    }
  }

  async revokeWorkItem(project: string, requestId: string, input: Record<string,unknown>) {
    this.assertOpen(project);
    const row = this.row(project);
    if (!row || row.requestId!==requestId) throw new AppError('team_task_not_found',404);
    const dispatch = JSON.parse(row.dispatch) as Dispatch;
    const issueId = text(input.issueId,36);
    if (!uuid.test(issueId)) throw new AppError('invalid_team_request');
    if (row.cancelled || row.receipt || input.generation!==dispatch.generation)
      throw new AppError('stale_generation',409);
    const state = this.sourceState(JSON.parse(row.binding) as Binding,dispatch);
    if (!state || state.archived || !['queued','running','completed','interrupted'].includes(String(state.status)))
      throw new AppError('project_scope_mismatch',403);
    const path = '/tasks/'+encodeURIComponent(requestId)+'/revoke-work-item';
    const revisionBrief = input.revisionBrief===undefined ? undefined : text(input.revisionBrief,300);
    return this.request<{issueId:string;generation:number;status:string;replanIssueId?:string}>(project,path,'POST',
      {issueId,generation:dispatch.generation,...(revisionBrief ? {revisionBrief} : {})});
  }

  async cancel(project: string, requestId: string) {
    const row = this.row(project);
    if (!row || row.requestId !== requestId) {
      if (this.retired(project,requestId)?.receipt) throw new AppError('team_already_delivered',409);
      throw new AppError('team_task_not_found',404);
    }
    if (row.receipt) throw new AppError('team_already_delivered',409);
    this.store.db.prepare('UPDATE harness_product_team_tasks SET cancelled=1,deliveryError=NULL WHERE project=? AND cancelled=0').run(project);
    return this.task(project,requestId);
  }

  async poll() {
    const rows = this.store.db.prepare(`SELECT project FROM harness_product_team_tasks WHERE receipt IS NULL AND invalidated=0
      AND (deliveryError IS NULL OR json_extract(deliveryError,'$.retryable')=1)`).all();
    const projects = rows.map(row=>String(row.project)).filter(project=>!this.inflight.has(project));
    await Promise.allSettled(projects.map(project=>this.refresh(project,true)));
  }

  private refresh(project: string, resumeResources = false) {
    const current = this.inflight.get(project);
    if (current) return current;
    const row = this.row(project);
    const work = this.reconcile(project,resumeResources).catch(error=>{
      if (row) this.recordFailure(row,error);
      throw error;
    }).finally(()=>this.inflight.delete(project));
    this.inflight.set(project,work);
    return work;
  }

  private recordFailure(row: Row, error: unknown) {
    const current = this.row(row.project);
    if (!current || current.requestId!==row.requestId || current.cancelled!==row.cancelled || current.receipt) return;
    const code = error instanceof AppError ? error.code : 'team_reconciliation_failed';
    const previous = current.deliveryError && JSON.parse(current.deliveryError) as DeliveryError;
    if (previous && previous.code===code) return;
    const message = code==='team_receipt_conflict' ? '交付被拒：回执不一致。'
      : code==='team_artifact_changed' ? '交付被拒：制品不一致。'
      : code==='task_request_conflict' ? '适配器仍绑定上一条任务，无法在此项目重新派工。'
      : code==='team_adapter_unavailable' ? '团队适配器未响应，系统会重试。'
      : '团队任务同步失败，请查看错误码。';
    const retryable = error instanceof AppError && (error.status>=500 || code==='project_paused' || code==='task_still_running');
    const failure: DeliveryError = {code,message,at:Date.now(),retryable};
    this.store.db.prepare('UPDATE harness_product_team_tasks SET deliveryError=? WHERE project=?')
      .run(JSON.stringify(failure),row.project);
    console.warn('Paperclip team reconciliation failed', {requestId:row.requestId,code,retryable});
  }

  private row(project: string) {
    return this.store.db.prepare('SELECT * FROM harness_product_team_tasks WHERE project=?').get(project) as Row | undefined;
  }

  private retired(project: string, requestId: string) {
    return this.store.db.prepare('SELECT * FROM harness_product_team_task_history WHERE project=? AND requestId=?')
      .get(project,requestId) as RetiredTask | undefined;
  }

  private assertOpen(project: string) {
    if (this.store.db.prepare('SELECT 1 FROM harness_paused_projects WHERE project=?').get(project))
      throw new AppError('project_paused',409);
  }

  private sourceState(binding: Binding, task: Dispatch) {
    return this.store.db.prepare(`SELECT t.status,s.archived OR sourceSession.archived AS archived,
      sourceSession.id AS sourceSessionId
      FROM harness_jobs j JOIN turns t ON t.id=j.id JOIN turns source ON source.id IN (j.id,j.mirror)
      JOIN sessions s ON s.id=t.sessionId JOIN sessions sourceSession ON sourceSession.id=source.sessionId
      WHERE j.id=? AND source.id=? AND j.project=? AND t.sessionId=? AND s.deletedAt IS NULL AND sourceSession.deletedAt IS NULL
        AND NOT EXISTS(SELECT 1 FROM turn_annotations a WHERE a.turnId IN (t.id,source.id) AND (a.deletedAt IS NOT NULL OR a.editedAt IS NOT NULL))`)
      .get(task.taskId,task.sourceTurnId,binding.projectId,binding.guraSessionId);
  }

  private matchesIdentity(snapshot: Task, binding: Binding, dispatch: Dispatch) {
    const {brief: _,workflow: _workflow,...keys} = dispatch;
    return Object.entries({...binding,...keys}).every(([key,want]) => snapshot.sonetto?.[key as keyof Task['sonetto']]===want);
  }

  private checkIdentity(snapshot: Task, binding: Binding, dispatch: Dispatch) {
    if (!this.matchesIdentity(snapshot,binding,dispatch))
      throw new AppError('team_receipt_conflict',409);
  }

  private taskPresentation(row: StoredTask, snapshot?: Task, viewSession?: string):
    {sourceSessionId?: string; resourceWait?: ResourceWait; implementationWaitRunId?: string} {
    const binding = JSON.parse(row.binding) as Binding;
    const dispatch = JSON.parse(row.dispatch) as Dispatch;
    if (row.project!==binding.projectId || row.requestId!==dispatch.requestId ||
        (snapshot && !this.matchesIdentity(snapshot,binding,dispatch))) return {};
    const source = this.sourceState(binding,dispatch);
    if (!source || !isUuid(source.sourceSessionId)) return {};
    const sourceSessionId = source.sourceSessionId;
    const waiting = (viewSession===undefined || viewSession===sourceSessionId) &&
      !row.cancelled && !row.invalidated && !row.receipt && !('retiredAt' in row) &&
      !source.archived && teamSourceStates.includes(String(source.status)) && resourceWaitFor(snapshot);
    const waitRun = waiting && waiting.stages.includes('implement') && snapshot?.implementationWaitRunId;
    return {sourceSessionId,...(waiting ? {resourceWait:waiting} : {}),
      ...(isUuid(waitRun) ? {implementationWaitRunId:waitRun} : {})};
  }

  private async resumeResourceWait(row: Row, binding: Binding, dispatch: Dispatch, snapshot: Task) {
    const stages = this.taskPresentation(row,snapshot).resourceWait?.stages;
    const prior = row.snapshot ? JSON.parse(row.snapshot) as Task : undefined;
    const priorPlan = prior?.paperclip?.planIssueId;
    if (isUuid(priorPlan) && snapshot.paperclip?.planIssueId!==priorPlan) return snapshot;
    const stage = stages?.includes('plan') ? 'plan' : stages?.includes('replan') ? 'replan' : undefined;
    if (!stage || this.store.db.prepare('SELECT 1 FROM harness_paused_projects WHERE project=?').get(row.project))
      return snapshot;
    const expected = JSON.stringify(snapshot);
    const active = this.store.db.prepare(`SELECT 1 FROM harness_product_team_tasks
      WHERE project=? AND requestId=? AND binding=? AND dispatch=? AND snapshot=?
        AND cancelled=0 AND invalidated=0 AND receipt IS NULL`)
      .get(row.project,row.requestId,row.binding,row.dispatch,expected);
    if (!active) return;
    // The adapter serializes the original dispatch and reconciles its issue
    // checkpoint. A failed send can be read back on the next poll.
    const resumed = await this.request<Task>(row.project,'/tasks','POST',dispatch);
    this.checkIdentity(resumed,binding,dispatch);
    if (!resourceTerminalStates.includes(resumed.status)) {
      const plan = resumed.paperclip?.planIssueId;
      const waiting = resourceWaitFor(resumed);
      const confirmed = stage==='plan' ? isUuid(plan) || waiting?.stages.includes('plan')
        : plan===snapshot.paperclip.planIssueId && replanStates.includes(resumed.status);
      if (!confirmed || (resumed.resourceWait!==undefined && !waiting))
        throw new AppError('team_adapter_unavailable',503);
    }
    const saved = this.store.db.prepare(`UPDATE harness_product_team_tasks SET snapshot=?
      WHERE project=? AND requestId=? AND binding=? AND dispatch=? AND snapshot=?
        AND cancelled=0 AND invalidated=0 AND receipt IS NULL`)
      .run(JSON.stringify(resumed),row.project,row.requestId,row.binding,row.dispatch,expected);
    return saved.changes ? resumed : undefined;
  }

  private async reconcile(project: string, resumeResources: boolean) {
    const row = this.row(project);
    if (!row || row.receipt || row.invalidated) return;
    const binding = JSON.parse(row.binding) as Binding;
    const dispatch = JSON.parse(row.dispatch) as Dispatch;
    const path = '/tasks/' + encodeURIComponent(row.requestId);
    const state = this.sourceState(binding,dispatch);
    if (row.cancelled || !state || ['cancelled','failed'].includes(String(state.status)) ||
        (state.status==='interrupted' && !row.createStarted && !row.snapshot)) {
      this.store.db.prepare('UPDATE harness_product_team_tasks SET cancelled=1 WHERE project=? AND receipt IS NULL').run(project);
      if (row.createStarted) {
        try { await this.request(project,path+'/invalidate','POST',{generation:dispatch.generation}); }
        catch (error) { if (!(error instanceof AppError) || error.status!==404) throw error; }
      }
      this.store.db.prepare('UPDATE harness_product_team_tasks SET invalidated=1,deliveryError=NULL WHERE project=?').run(project);
      return;
    }
    if (state.archived || this.store.db.prepare('SELECT 1 FROM harness_paused_projects WHERE project=?').get(project)) return;
    let snapshot: Task;
    const readExisting = Boolean(row.snapshot) || state.status==='interrupted';
    if (readExisting) {
      try { snapshot = await this.request<Task>(project,path); }
      catch (error) {
        // A disconnected worker may have lost the create response. Recover the same task without dispatching again.
        if (state.status!=='interrupted' || row.snapshot ||
            !(error instanceof AppError) || error.code!=='task_not_found' || error.status!==404) throw error;
        this.store.db.prepare(`UPDATE harness_product_team_tasks SET cancelled=1,invalidated=1,deliveryError=NULL
          WHERE project=? AND requestId=? AND receipt IS NULL`).run(project,row.requestId);
        return;
      }
    }
    else {
      try { await this.bind(binding); }
      catch (error) {
        // With no create attempt, the adapter cannot own a task for this request.
        this.store.db.prepare(`DELETE FROM harness_product_team_tasks WHERE project=? AND requestId=?
          AND createStarted=0 AND cancelled=0`).run(project,row.requestId);
        throw error;
      }
      const active = this.row(project);
      if (active?.cancelled) return;
      this.assertOpen(project);
      this.store.db.prepare('UPDATE harness_product_team_tasks SET createStarted=1 WHERE project=?').run(project);
      snapshot = await this.request<Task>(project,'/tasks','POST',dispatch);
    }
    this.checkIdentity(snapshot,binding,dispatch);
    const saved = this.store.db.prepare(`UPDATE harness_product_team_tasks SET snapshot=?
      WHERE project=? AND requestId=? AND binding=? AND dispatch=? AND snapshot IS ?
        AND cancelled=0 AND invalidated=0 AND receipt IS NULL`)
      .run(JSON.stringify(snapshot),project,row.requestId,row.binding,row.dispatch,row.snapshot);
    if (!saved.changes) return;
    if (resumeResources && readExisting) {
      const resumed = await this.resumeResourceWait(row,binding,dispatch,snapshot);
      if (!resumed) return;
      snapshot = resumed;
    }
    if (!row.snapshot || !['completed','interrupted'].includes(String(state.status)) ||
        !['approved','delivered'].includes(snapshot.status)) {
      this.store.db.prepare('UPDATE harness_product_team_tasks SET deliveryError=NULL WHERE project=?').run(project);
      return;
    }
    const approval = snapshot.reviews.approval, issueId = snapshot.paperclip.issueId;
    if (!approval?.passed || !uuid.test(approval.runId) || !issueId || !sha.test(approval.sha) ||
        approval.sha!==snapshot.candidate?.sha || approval.reviewer===snapshot.candidate.owner)
      throw new AppError('team_receipt_conflict',409);
    if (this.row(project)?.cancelled) return;
    const source = this.sourceState(binding,dispatch);
    if (!source || source.archived || !['completed','interrupted'].includes(String(source.status))) return;
    this.assertOpen(project);
    if (snapshot.status==='approved') {
      const key = hashBytes(JSON.stringify([row.requestId,dispatch.generation,issueId,approval.sha,approval.runId]));
      try {
        snapshot = await this.request<Task>(project,path+'/finalize','POST',
          {generation:dispatch.generation,issueId,sha:approval.sha,runId:approval.runId},30_000,key);
      } catch (error) {
        if (!(error instanceof AppError) || !['already_finalized','team_already_delivered'].includes(error.code)) throw error;
        snapshot = await this.request<Task>(project,path);
      }
    }
    this.checkIdentity(snapshot,binding,dispatch);
    const result = snapshot.delivery;
    if (snapshot.status!=='delivered' || !result || !uuid.test(result.receiptId) ||
        result.sha!==approval.sha || result.runId!==approval.runId || result.issueId!==issueId ||
        result.decisionId!==snapshot.paperclip.decisionId || !result.decisionId)
      throw new AppError('team_receipt_conflict',409);
    const artifact = await this.request<Artifact>(project,path+'/artifact','GET',undefined,30_000);
    if (typeof artifact.content!=='string' || typeof artifact.name!=='string' || artifact.sha!==result.sha ||
        artifact.name!==result.artifact.name || artifact.sha256!==result.artifact.sha256 || artifact.bytes!==result.artifact.bytes ||
        Buffer.byteLength(artifact.content)!==artifact.bytes || hashBytes(artifact.content)!==artifact.sha256)
      throw new AppError('team_artifact_changed',409);
    this.store.atomic(() => {
      const current = this.row(project);
      const source = this.sourceState(binding,dispatch);
      if (!current || current.dispatch!==row.dispatch || current.binding!==row.binding || current.cancelled || current.receipt ||
          !source || !['completed','interrupted'].includes(String(source.status)) || source.archived) return;
      this.assertOpen(project);
      this.store.db.prepare('UPDATE harness_product_team_tasks SET snapshot=?,receipt=?,artifact=?,deliveryError=NULL WHERE project=?')
        .run(JSON.stringify(snapshot),result.receiptId,JSON.stringify(artifact),project);
      this.delivery.approvedTeam(project,dispatch.taskId,dispatch.sourceTurnId,result.receiptId,artifact.name,artifact.sha);
    });
  }
}
