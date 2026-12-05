import { randomUUID } from 'node:crypto';
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import { AppError } from './errors.js';
import { admissionUuid, directoryDigest, readFrozenAdmission } from './project-admission.js';
import { hashBytes } from './safe-archive.js';
import { noProjectExperienceKey, noProjectRoleTable } from './no-project-role.js';

const policy='harness_role_experience_policy';
const receipts='harness_role_experience_policy_receipts';
const blocks='harness_role_experience_policy_blocks';
export const roleExperiencePolicyTables=[policy,receipts,blocks] as const;
export const experiencePolicyActions=['setGeneralAccess','classifyProject','proposeGeneral','reviewGeneral','publishGeneral','withdrawGeneral'] as const;
export type ExperienceScope={actor:string;project:string;roleId:string};
export type ProjectRef={id:string;version:string};
export type ExperienceRef=ProjectRef&({kind?:never;accessVersion?:never;classificationVersion?:string}|
  {kind:'general';accessVersion:string;classificationVersion?:never});
type Placement={subject:string;condition:string};
type Access={read:boolean;publish:boolean};
type Classification=Placement&{item:ProjectRef;mode:'standard'|'exception';reason:string};
type General=Placement&{source:ProjectRef;independentSource:ProjectRef|null;content:string|null;appliesTo:string|null;
  state:'proposed'|'approved'|'rejected'|'published'|'withdrawn'|'needs_review';reason:string|null;reviewReason:string|null};
type Data=Access|Classification|General;
type Kind='access'|'classification'|'general';
type Row=Record<string,SQLOutputValue>;
type RecordRow<T>=ExperienceScope&ProjectRef&{kind:Kind;data:T};
export type GeneralRow=RecordRow<General>;
export type PolicyReceipt={requestId:string;action:typeof experiencePolicyActions[number];id:string;version:string;state:string};

const invalid=()=>new AppError('invalid_role_experience');
const missing=()=>new AppError('role_experience_not_found',404);
const stale=()=>new AppError('role_experience_version_conflict',409);
const sourceStale=()=>new AppError('role_experience_source_stale',409);
const denied=()=>new AppError('role_experience_general_forbidden',403);
const args=(s:ExperienceScope)=>[s.actor,s.project,s.roleId] as const;
export const experienceSlot=(p:Placement)=>JSON.stringify([p.subject,p.condition]);
export function strict(value:unknown,keys:readonly string[]) {
  if (!value || typeof value!=='object' || Array.isArray(value) || Object.keys(value).length!==keys.length ||
      keys.some(key=>!Object.hasOwn(value,key))) throw invalid();
  return value as Record<string,unknown>;
}
export function experienceId(value:unknown) {
  if (typeof value!=='string' || !admissionUuid.test(value)) throw invalid();
  return value;
}
function slug(value:unknown) {
  if (typeof value!=='string' || !/^[a-z0-9][a-z0-9-]{0,47}$/.test(value)) throw invalid();
  return value;
}
function boolean(value:unknown) {
  if (typeof value!=='boolean') throw invalid();
  return value;
}
function safeText(value:unknown,max:number,clean:(s:string)=>string) {
  if (typeof value!=='string' || value.includes('\0') || Buffer.byteLength(value)>max) throw invalid();
  const result=clean(value.trim());
  if (!result.trim() || Buffer.byteLength(result)>max) throw invalid();
  return result;
}
function reference(value:unknown) {
  const ref=strict(value,['id','version']);
  return {id:experienceId(ref.id),version:experienceId(ref.version)};
}
const sameRef=(a:ProjectRef,b:ProjectRef)=>a.id===b.id && a.version===b.version;
const within=(a:ExperienceScope,b:ExperienceScope)=>a.actor===b.actor && a.project===b.project && a.roleId===b.roleId;
const parse=<T>(row:Row)=>({...row,data:JSON.parse(String(row.data))}) as RecordRow<T>;

export function independentEvidence(first:string,second:string) {
  const evidence=(result:string)=>(JSON.parse(result).evidence as {sha256:string}[]).map(entry=>entry.sha256);
  const a=evidence(first),b=evidence(second);
  return !!a.length && !!b.length && !a.some(sha=>b.includes(sha));
}

export function initializeExperiencePolicy(db:DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS ${policy}(id TEXT PRIMARY KEY NOT NULL,actor TEXT NOT NULL,project TEXT NOT NULL,
    roleId TEXT NOT NULL,kind TEXT NOT NULL CHECK(kind IN ('access','classification','general')),version TEXT NOT NULL,data TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS role_experience_policy_scope ON ${policy}(actor,project,roleId,kind);
    CREATE UNIQUE INDEX IF NOT EXISTS role_experience_policy_access ON ${policy}(actor,project,roleId) WHERE kind='access';
    CREATE TABLE IF NOT EXISTS ${receipts}(actor TEXT NOT NULL,project TEXT NOT NULL,roleId TEXT NOT NULL,requestId TEXT NOT NULL,
      fingerprint TEXT NOT NULL,result TEXT NOT NULL,PRIMARY KEY(actor,project,roleId,requestId));
    CREATE TABLE IF NOT EXISTS ${blocks}(actor TEXT NOT NULL,project TEXT NOT NULL,roleId TEXT NOT NULL,id TEXT NOT NULL,
      version TEXT NOT NULL,PRIMARY KEY(actor,project,roleId,id,version));`);
}

export class ExperiencePolicy {
  constructor(private readonly db:DatabaseSync,private readonly clean:(s:string)=>string) {}

  private one<T>(id:string,kind:Kind) {
    const row=this.db.prepare(`SELECT * FROM ${policy} WHERE id=? AND kind=?`).get(id,kind);
    return row ? parse<T>(row) : undefined;
  }
  private accessRecord(scope:ExperienceScope) {
    const row=this.db.prepare(`SELECT * FROM ${policy} WHERE actor=? AND project=? AND roleId=? AND kind='access'`).get(...args(scope));
    return row ? parse<Access>(row) : undefined;
  }
  blocked(scope:ExperienceScope,ref:ProjectRef) {
    return Boolean(this.db.prepare(`SELECT 1 FROM ${blocks} WHERE actor=? AND project=? AND roleId=? AND id=? AND version=?`)
      .get(...args(scope),ref.id,ref.version));
  }
  block(scope:ExperienceScope,ref:ProjectRef) {
    this.db.prepare(`INSERT OR IGNORE INTO ${blocks} VALUES(?,?,?,?,?)`).run(...args(scope),ref.id,ref.version);
  }
  access(scope:ExperienceScope) {
    const row=this.accessRecord(scope);
    const usable=row && !this.blocked(scope,row);
    return {version:row?.version??null,read:usable ? row.data.read : false,publish:usable ? row.data.publish : false};
  }
  classification(scope:ExperienceScope,ref:ProjectRef) {
    const row=this.one<Classification>(ref.id,'classification');
    return row && within(scope,row) && sameRef(row.data.item,ref) && !this.blocked(scope,row) ? row : undefined;
  }
  hasClassification(scope:ExperienceScope,ref:ProjectRef) {
    const row=this.one<Classification>(ref.id,'classification');
    return row && within(scope,row);
  }
  hasClassificationReceipt(scope:ExperienceScope,itemId:string) {
    // A restored snapshot may predate the first classification but still carry its original live receipt.
    return Boolean(this.db.prepare(`SELECT 1 FROM ${receipts} WHERE actor=? AND project=? AND roleId=?
      AND json_extract(result,'$.action')='classifyProject' AND json_extract(result,'$.id')=? LIMIT 1`).get(...args(scope),itemId));
  }
  general(id:string) { return this.one<General>(id,'general'); }
  generalFor(scope:ExperienceScope,originOnly=false) {
    return this.db.prepare(`SELECT * FROM ${policy} WHERE actor=? AND roleId=? AND kind='general'
      ${originOnly ? 'AND project=?' : ''} ORDER BY id`).all(scope.actor,scope.roleId,...(originOnly ? [scope.project] : [])).map(parse<General>);
  }
  originPermits(row:GeneralRow) {
    return this.access(row).publish && !this.blocked(row,row);
  }
  private save(scope:ExperienceScope,kind:Kind,id:string,data:Data,previous?:ProjectRef) {
    if (previous) this.block(scope,previous);
    const version=randomUUID();
    this.db.prepare(`INSERT INTO ${policy} VALUES(?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET version=excluded.version,data=excluded.data`)
      .run(id,...args(scope),kind,version,JSON.stringify(data));
    return {id,version};
  }
  receipt(scope:ExperienceScope,requestId:string) {
    const row=this.db.prepare(`SELECT fingerprint,result FROM ${receipts} WHERE actor=? AND project=? AND roleId=? AND requestId=?`)
      .get(...args(scope),requestId);
    return row && {fingerprint:row.fingerprint,result:JSON.parse(String(row.result)) as PolicyReceipt};
  }

  change(scope:ExperienceScope,value:Record<string,unknown>,checkSource:(ref:ProjectRef,promotion:boolean)=>void,
    independent:(source:ProjectRef,other:ProjectRef)=>boolean) {
    const action=value.action as PolicyReceipt['action'];
    if (!experiencePolicyActions.includes(action)) throw invalid();
    const requestId=experienceId(value.requestId);
    const fingerprint=hashBytes(JSON.stringify(Object.fromEntries(Object.entries(value).sort(([a],[b])=>a.localeCompare(b))
      .map(([key,field])=>[key,key==='independentSource' && field!==null ? reference(field) : field]))));
    const previous=this.receipt(scope,requestId);
    if (previous) {
      if (previous.fingerprint!==fingerprint) throw new AppError('role_experience_request_conflict',409);
      return previous.result;
    }
    const reason=()=>safeText(value.reason,600,this.clean);
    const placement=()=>({subject:slug(value.subject),condition:slug(value.condition)});
    const ref=()=>({id:experienceId(value.id),version:experienceId(value.expectedVersion)});
    let result:ProjectRef&{state:string};
    if (action==='setGeneralAccess') {
      strict(value,['action','requestId','expectedVersion','read','publish']);
      if (value.expectedVersion!==null) experienceId(value.expectedVersion);
      const data={read:boolean(value.read),publish:boolean(value.publish)}, current=this.accessRecord(scope);
      if ((current?.version??null)!==value.expectedVersion) throw stale();
      if (scope.project===noProjectExperienceKey && current?.data.publish && !data.publish) {
        for (const row of this.generalFor(scope,true))
          if (row.data.state==='approved' || row.data.state==='published') this.block(scope,row);
      }
      result={...this.save(scope,'access',current?.id??randomUUID(),data,current),state:'saved'};
    } else if (action==='classifyProject') {
      strict(value,['action','requestId','id','expectedVersion','expectedClassificationVersion','subject','condition','mode','reason']);
      if (value.expectedClassificationVersion!==null) experienceId(value.expectedClassificationVersion);
      const item=ref(), mode=value.mode;
      if (mode!=='standard' && mode!=='exception') throw invalid();
      checkSource(item,false);
      const current=this.one<Classification>(item.id,'classification');
      const expected=this.classification(scope,item)?.version??null;
      if (expected!==value.expectedClassificationVersion) throw stale();
      result={...this.save(scope,'classification',item.id,{item,...placement(),mode,reason:reason()},current),state:mode};
    } else if (action==='proposeGeneral') {
      strict(value,['action','requestId','sourceItemId','sourceVersion','subject','condition','content','appliesTo','reason']);
      const source={id:experienceId(value.sourceItemId),version:experienceId(value.sourceVersion)};
      checkSource(source,true);
      const data:General={...placement(),source,independentSource:null,content:safeText(value.content,1000,this.clean),
        appliesTo:safeText(value.appliesTo,360,this.clean),reason:reason(),reviewReason:null,state:'proposed'};
      result={...this.save(scope,'general',randomUUID(),data),state:data.state};
    } else {
      strict(value,['action','requestId','id','expectedVersion',...(action==='reviewGeneral' ? ['decision','reason','independentSource'] : [])]);
      const expected=ref(), current=this.general(expected.id);
      if (!current || !within(scope,current)) throw missing();
      if (current.version!==expected.version || (this.blocked(scope,current) &&
          !(scope.project===noProjectExperienceKey && action==='withdrawGeneral'))) throw stale();
      const data={...current.data};
      if (action!=='withdrawGeneral' && !this.access(scope).publish) throw denied();
      if (action==='reviewGeneral') {
        if (value.decision!=='approve' && value.decision!=='reject') throw invalid();
        if (data.state!=='proposed' && data.state!=='needs_review') throw new AppError('role_experience_state_conflict',409);
        if (!data.content || !data.appliesTo) throw sourceStale();
        const other=value.independentSource===null ? null : reference(value.independentSource);
        if (value.decision==='approve') {
          checkSource(data.source,true);
          if (other) {
            checkSource(other,true);
            if (!independent(data.source,other)) throw sourceStale();
          }
        } else if (other) throw invalid();
        data.independentSource=other;
        data.reviewReason=reason();
        data.state=value.decision==='approve' ? 'approved' : 'rejected';
      } else if (action==='publishGeneral') {
        if (data.state!=='approved') throw new AppError('role_experience_state_conflict',409);
        checkSource(data.source,true);
        if (data.independentSource) checkSource(data.independentSource,true);
        data.state='published';
      } else {
        if (data.state==='withdrawn') throw new AppError('role_experience_state_conflict',409);
        data.state='withdrawn';
        data.content=data.appliesTo=data.reason=data.reviewReason=null;
      }
      result={...this.save(scope,'general',current.id,data,current),state:data.state};
    }
    const receipt={requestId,action,...result};
    this.db.prepare(`INSERT INTO ${receipts} VALUES(?,?,?,?,?,?)`).run(...args(scope),requestId,fingerprint,JSON.stringify(receipt));
    return receipt;
  }
}

export function roleExperiencePolicyPrivacy(db:DatabaseSync) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(policy)) return;
  const state=db.prepare(`SELECT id,version FROM ${policy} ORDER BY id`).all();
  const barriers=db.prepare(`SELECT * FROM ${blocks} ORDER BY actor,project,roleId,id,version`).all();
  return state.length || barriers.length ? ['role-experience-policy',hashBytes(JSON.stringify([state,barriers]))] : undefined;
}

export function mergeRoleExperiencePolicy(live:DatabaseSync,target:DatabaseSync,actor:string|undefined) {
  if (!actor || !live.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(policy)) return;
  const block=target.prepare(`INSERT OR IGNORE INTO ${blocks} VALUES(?,?,?,?,?)`);
  const project=target.prepare('SELECT 1 FROM harness_windows_projects WHERE project=? AND owner=?');
  for (const row of live.prepare(`SELECT * FROM ${blocks} WHERE actor=?`).all(actor))
    if (row.project===noProjectExperienceKey || project.get(row.project!,actor)) block.run(...Object.values(row));
  const prior=target.prepare(`SELECT fingerprint,result FROM ${receipts} WHERE actor=? AND project=? AND roleId=? AND requestId=?`);
  const add=target.prepare(`INSERT INTO ${receipts} VALUES(?,?,?,?,?,?)`);
  for (const row of live.prepare(`SELECT * FROM ${receipts} WHERE actor=?`).all(actor)) {
    if (row.project!==noProjectExperienceKey && !project.get(row.project!,actor)) continue;
    const old=prior.get(row.actor!,row.project!,row.roleId!,row.requestId!);
    if (!old) add.run(...Object.values(row));
    else if (old.fingerprint!==row.fingerprint || old.result!==row.result) throw new AppError('role_experience_restore_conflict',409);
  }
}

export function closeRestoredNoProjectAccess(target:DatabaseSync,actor:string|undefined) {
  if (!actor) return;
  target.prepare(`INSERT OR IGNORE INTO ${blocks} SELECT actor,project,roleId,id,version FROM ${policy}
    WHERE actor=? AND project=? AND kind='access'`).run(actor,noProjectExperienceKey);
}

export function validateRoleExperiencePolicyBackup(tables:Record<string,Row[]>,actor:string|undefined) {
  const projects=new Map(tables.harness_windows_projects!.map(row=>[row.project,row]));
  const items=new Map(tables.harness_role_experience_items!.map(row=>[row.id,row]));
  const itemCuts=new Set(tables.harness_role_experience_cuts!.map(row=>JSON.stringify([row.id,row.version])));
  const tasks=new Map(tables.harness_role_tasks!.map(row=>[row.jobId,row]));
  const runs=new Map(tables.harness_role_task_runs!.map(row=>[row.job,row]));
  const noProjectRoles=new Set<string>();
  for (const row of tables.harness_team_catalog_templates??[]) {
    const template=JSON.parse(String(row.template));
    for (const role of template.roles??[]) noProjectRoles.add(String(role.roleId));
  }
  for (const scope of tables[noProjectRoleTable]??[]) {
    const task=tasks.get(scope.job);
    if (task?.actor===actor) noProjectRoles.add(String(task?.roleId));
  }
  const admissions=new Map<string,Set<string>>();
  const roots=new Set(tables.harness_project_tasks!.map(row=>JSON.stringify([row.root,row.session])));
  for (const row of tables.harness_project_admissions!) {
    if (row.actor!==actor || typeof row.rootSessionId!=='string' || typeof row.configuration!=='string') continue;
    if (row.originSessionId!=null || !roots.has(JSON.stringify([row.rootSessionId,row.sessionId]))) continue;
    const set=admissions.get(row.rootSessionId)??new Set<string>();
    for (const role of Object.values(readFrozenAdmission(row.configuration).template?.catalog?.roleIds??{})) set.add(role);
    admissions.set(row.rootSessionId,set);
  }
  const scope=(row:Row,requireRole=true)=>{
    if (row.project===noProjectExperienceKey) {
      if (!actor || row.actor!==actor || (requireRole && !noProjectRoles.has(String(row.roleId)))) throw invalid();
      experienceId(row.roleId);
      return;
    }
    const project=projects.get(row.project);
    if (!project || !actor || row.actor!==actor || project.owner!==actor ||
        requireRole && !admissions.get(String(project.rootSessionId))?.has(String(row.roleId))) throw invalid();
    experienceId(row.roleId);
    if (typeof row.project!=='string' || !row.project.startsWith('windows-') || !admissionUuid.test(row.project.slice(8))) throw invalid();
  };
  const owns=(row:Row,ref:ProjectRef)=>{
    const item=items.get(ref.id);
    if (!item || row.actor!==item.actor || row.project!==item.project || row.roleId!==item.roleId ||
        (item.version!==ref.version && !itemCuts.has(JSON.stringify([ref.id,ref.version])))) throw invalid();
  };
  function identity(row:Row,id:unknown,version:unknown) {
    return JSON.stringify([row.actor,row.project,row.roleId,id,version]);
  }
  const outcomes=new Map<string,PolicyReceipt>();
  for (const row of tables[receipts]!) {
    scope(row,false); experienceId(row.requestId);
    const result=strict(JSON.parse(String(row.result)),['requestId','action','id','version','state']);
    if (result.requestId!==row.requestId || !directoryDigest.test(String(row.fingerprint)) ||
        !experiencePolicyActions.includes(result.action as PolicyReceipt['action']) || typeof result.state!=='string') throw invalid();
    experienceId(result.id); experienceId(result.version);
    const key=identity(row,result.id,result.version);
    if (outcomes.has(key)) throw invalid();
    outcomes.set(key,result as PolicyReceipt);
  }
  const unchanged=(s:string)=>s;
  const rowIds=new Set<SQLOutputValue>();
  for (const row of tables[policy]!) {
    scope(row); experienceId(row.id); experienceId(row.version);
    if (rowIds.has(row.id!)) throw invalid();
    rowIds.add(row.id!);
    const outcome=outcomes.get(identity(row,row.id,row.version));
    if (!outcome) throw invalid();
    const input=JSON.parse(String(row.data));
    if (row.kind==='access') {
      if (outcome.action!=='setGeneralAccess' || outcome.state!=='saved') throw invalid();
      const data=strict(input,['read','publish']); boolean(data.read); boolean(data.publish);
    } else if (row.kind==='classification') {
      if (row.project===noProjectExperienceKey) throw invalid();
      const data=strict(input,['item','subject','condition','mode','reason']), item=reference(data.item);
      owns(row,item);
      if (item.id!==row.id || (data.mode!=='exception' && data.mode!=='standard') ||
          outcome.action!=='classifyProject' || outcome.state!==data.mode) throw invalid();
      slug(data.subject); slug(data.condition); safeText(data.reason,600,unchanged);
    } else if (row.kind==='general') {
      const data=strict(input,['subject','condition','source','independentSource','content','appliesTo','state','reason','reviewReason']);
      slug(data.subject); slug(data.condition);
      if (row.project===noProjectExperienceKey && !['needs_review','withdrawn','rejected'].includes(String(data.state))) throw invalid();
      const original=reference(data.source);
      owns(row,original);
      if (data.independentSource!==null) {
        const other=reference(data.independentSource);
        owns(row,other);
        const a=items.get(original.id)!.job,b=items.get(other.id)!.job;
        if (other.id===original.id || tasks.get(a)?.sourceTurn===tasks.get(b)?.sourceTurn ||
            !independentEvidence(String(runs.get(a)?.result),String(runs.get(b)?.result)))
          throw invalid();
      }
      const actions:Record<string,PolicyReceipt['action']>={proposed:'proposeGeneral',approved:'reviewGeneral',rejected:'reviewGeneral',
        published:'publishGeneral',withdrawn:'withdrawGeneral'};
      if (!Object.hasOwn(actions,outcome.state) || actions[outcome.state]!==outcome.action ||
          (data.state!=='needs_review' && data.state!==outcome.state)) throw invalid();
      if (data.state==='withdrawn' || data.state==='needs_review' || data.state==='rejected' && data.content===null) {
        if ([data.content,data.appliesTo,data.reason,data.reviewReason].some(field=>field!==null)) throw invalid();
      } else {
        safeText(data.content,1000,unchanged);safeText(data.appliesTo,360,unchanged);safeText(data.reason,600,unchanged);
        if (data.state==='proposed' ? data.reviewReason!==null : typeof data.reviewReason!=='string') throw invalid();
        if (data.reviewReason!==null) safeText(data.reviewReason,600,unchanged);
      }
    } else throw invalid();
  }
  for (const row of tables[blocks]!) {
    scope(row,false); experienceId(row.id); experienceId(row.version);
  }
}
