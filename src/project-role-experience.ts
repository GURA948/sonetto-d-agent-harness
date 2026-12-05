import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { AppError } from './errors.js';
import { admissionUuid, directoryDigest } from './project-admission.js';
import { hashBytes } from './safe-archive.js';
import { ExperiencePolicy, experienceId, experiencePolicyActions, experienceSlot, independentEvidence, initializeExperiencePolicy,
  roleExperiencePolicyTables, type ExperienceRef, type GeneralRow, type ProjectRef } from './project-role-experience-policy.js';
import type { StateStore } from './state.js';
import { noProjectExperienceKey, noProjectExperienceTable, noProjectInputsCurrent,
  noProjectRoleLane, noProjectRoleTable, noProjectSourceMessage, projectedNoProjectInputs, storedNoProjectExperience } from './no-project-role.js';

const events='harness_role_experience_events';
export const roleExperienceItems='harness_role_experience_items';
const items=roleExperienceItems;
const cuts='harness_role_experience_cuts';
const commands='harness_role_experience_commands';
export const roleExperienceTables=[events,items,cuts,commands] as const;
export const roleExperienceReads='harness_role_experience_reads';
type Scope={actor:string;project:string;roleId:string};
type Source=Scope&{jobId:string;attemptId:string;sourceTurn:string};
type Ref=ExperienceRef;
type ContextEntry=Ref&{content:string;appliesTo:string;slot:string;subject?:string;condition?:string};
type Proposal={key:string;content:string;appliesTo:string};
type Item=Scope&Ref&{job:string;contributionKey:string;state:'candidate'|'effective'|'withdrawn'|'withheld';
  content:string|null;appliesTo:string|null;revision:number;createdAt:number;updatedAt:number};
type Visible=Pick<Item,'id'|'version'|'revision'|'contributionKey'|'state'|'content'|'appliesTo'|'createdAt'|'updatedAt'>;
type Read={refs:string;sends:number};
type Receipt={id:string;version:string;revision:number;state:Item['state']};

export function initializeRoleExperienceSchema(db:DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS ${events}(job TEXT PRIMARY KEY NOT NULL REFERENCES harness_role_tasks(jobId),
    attemptId TEXT NOT NULL, authorizationRevision INTEGER NOT NULL, resultDigest TEXT NOT NULL,
    proposalDigest TEXT NOT NULL, dependsOn TEXT NOT NULL, createdAt INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS ${items}(id TEXT PRIMARY KEY NOT NULL,actor TEXT NOT NULL,project TEXT NOT NULL,roleId TEXT NOT NULL,
    job TEXT NOT NULL REFERENCES ${events}(job),contributionKey TEXT NOT NULL,state TEXT NOT NULL CHECK(state IN ('candidate','effective','withdrawn','withheld')),
    content TEXT,appliesTo TEXT,version TEXT NOT NULL,revision INTEGER NOT NULL,createdAt INTEGER NOT NULL,updatedAt INTEGER NOT NULL,
    UNIQUE(job,contributionKey),CHECK((state IN ('withdrawn','withheld') AND content IS NULL AND appliesTo IS NULL)
      OR (state IN ('effective','candidate') AND content IS NOT NULL AND appliesTo IS NOT NULL)));
  CREATE INDEX IF NOT EXISTS role_experience_scope ON ${items}(actor,project,roleId,state,createdAt,id);
  CREATE TABLE IF NOT EXISTS ${cuts}(id TEXT NOT NULL REFERENCES ${items}(id),version TEXT NOT NULL,PRIMARY KEY(id,version));
  CREATE TABLE IF NOT EXISTS ${commands}(actor TEXT NOT NULL,project TEXT NOT NULL,roleId TEXT NOT NULL,requestId TEXT NOT NULL,
    id TEXT NOT NULL REFERENCES ${items}(id),fingerprint TEXT NOT NULL,result TEXT NOT NULL,PRIMARY KEY(actor,project,roleId,requestId));
  CREATE TABLE IF NOT EXISTS ${roleExperienceReads}(job TEXT PRIMARY KEY NOT NULL REFERENCES harness_role_tasks(jobId),
    refs TEXT NOT NULL,sends INTEGER NOT NULL DEFAULT 0);`);
  initializeExperiencePolicy(db);
}

function invalid() { return new AppError('invalid_role_experience'); }
function object(value:unknown,keys:string[]) {
  if (!value || typeof value!=='object' || Array.isArray(value) || Object.keys(value).length!==keys.length ||
      !keys.every(key=>Object.hasOwn(value,key))) throw invalid();
  return value as Record<string,unknown>;
}
function id(value:unknown) {
  if (typeof value!=='string' || !admissionUuid.test(value)) throw invalid();
  return value;
}
function text(value:unknown,limit:number) {
  if (typeof value!=='string' || !value.trim() || value.includes('\0') || Buffer.byteLength(value)>limit) throw invalid();
  return value.trim();
}
function proposalKey(value:unknown) {
  if (typeof value!=='string' || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(value)) throw invalid();
  return value;
}
function digest(value:unknown) { return hashBytes(JSON.stringify(value)); }
function scopeArgs(scope:Scope) { return [scope.actor,scope.project,scope.roleId] as const; }
function sameScope(a:Scope,b:Scope) { return a.actor===b.actor && a.project===b.project && a.roleId===b.roleId; }
function resultProof(source:Source,authorizationRevision:number,result:string) {
  if (source.project!==noProjectExperienceKey) return hashBytes(result);
  const report=JSON.parse(result);
  return digest(['role_no_project_evidence_v1',source.actor,source.roleId,source.jobId,source.attemptId,source.sourceTurn,
    authorizationRevision,report.evidence.map(({index,sha256}:{index:number;sha256:string})=>[index,sha256])]);
}

function matchScope(value:Record<string,unknown>,subject:Record<string,unknown>) {
  return value.actor===subject.actor && value.project===subject.project && value.roleId===subject.roleId;
}

export function experienceProposals(value:unknown,clean:(text:string)=>string):Proposal[] {
  if (value===undefined) return [];
  if (!Array.isArray(value) || value.length>4) throw invalid();
  const proposals=value.map(raw=>{
    const item=object(raw,['key','content','appliesTo']);
    return {key:proposalKey(item.key),content:text(clean(text(item.content,1000)),1000),
      appliesTo:text(clean(text(item.appliesTo,360)),360)};
  });
  if (new Set(proposals.map(item=>item.key)).size!==proposals.length) throw invalid();
  return proposals;
}

function refs(value:unknown):Ref[] {
  if (!Array.isArray(value) || value.length>6) throw invalid();
  const result=value.map((raw):Ref=>{
    if (raw?.kind==='general') {
      const item=object(raw,['id','version','kind','accessVersion']);
      return {id:id(item.id),version:id(item.version),kind:'general',accessVersion:id(item.accessVersion)};
    }
    const classified=raw && Object.hasOwn(raw,'classificationVersion');
    const item=object(raw,['id','version',...(classified ? ['classificationVersion'] : [])]);
    return {id:id(item.id),version:id(item.version),...(classified ? {classificationVersion:id(item.classificationVersion)} : {})};
  });
  if (new Set(result.map(item=>item.id)).size!==result.length) throw invalid();
  return result;
}

export class ProjectRoleExperience {
  private readonly policy:ExperiencePolicy;
  constructor(private readonly store:StateStore,private readonly clean:(value:string)=>string) {
    this.policy=new ExperiencePolicy(store.db,clean);
  }

  private item(memoryId:string) {
    return this.store.db.prepare(`SELECT * FROM ${items} WHERE id=?`).get(memoryId) as Item|undefined;
  }

  private read(job:string) {
    return this.store.db.prepare(`SELECT refs,sends FROM ${roleExperienceReads} WHERE job=?`).get(job) as Read|undefined;
  }

  private provenance(job:string) {
    const row=this.store.db.prepare(`SELECT e.*,role.jobId,role.id AS taskId,role.instanceId,role.sourceSession,role.sourceTurn,
      role.actor,role.project,role.roleId,run.result,
      (EXISTS (SELECT 1 FROM harness_windows_projects p JOIN harness_project_admissions a ON a.rootSessionId=p.rootSessionId
        JOIN sessions parent ON parent.id=role.sourceSession JOIN turns input ON input.id=role.sourceTurn AND input.sessionId=parent.id
        JOIN turns output ON output.id=role.jobId
        WHERE p.project=role.project AND p.owner=role.actor AND a.sessionId=parent.id AND a.actor=p.owner
        AND parent.deletedAt IS NULL AND input.status IN ('queued','running','completed') AND output.status='completed'
        AND NOT EXISTS(SELECT 1 FROM turn_annotations t WHERE t.turnId IN (input.id,output.id)
          AND (t.deletedAt IS NOT NULL OR t.editedAt IS NOT NULL)))) AS live
      FROM ${events} e JOIN harness_role_tasks role ON role.jobId=e.job JOIN harness_role_task_runs run ON run.job=e.job
      WHERE e.job=?`).get(job) as (Source&{taskId:string;instanceId:string;sourceSession:string;sourceTurn:string;authorizationRevision:number;
        resultDigest:string;dependsOn:string;result:string;live:number})|undefined;
    if (!row || row.project!==noProjectRoleLane) return row;
    const scope=this.store.db.prepare(`SELECT c.inputs FROM ${noProjectRoleTable} c
      JOIN ${noProjectExperienceTable} choice ON choice.job=c.job
      JOIN harness_role_tasks r ON r.jobId=c.job JOIN harness_chats root ON root.session=r.rootSession
      JOIN sessions parent ON parent.id=r.sourceSession JOIN turns input ON input.id=r.sourceTurn AND input.sessionId=parent.id
      JOIN turns output ON output.id=r.jobId
      WHERE c.job=? AND c.actor=r.actor AND c.requestId=r.requestId AND c.scopeKind='role_no_project' AND c.historyOnly=0
      AND root.project=r.project AND root.assistant=c.assistantRole AND parent.deletedAt IS NULL AND input.message=?
      AND (c.kind='main' AND r.rootSession=r.sourceSession OR c.kind='side' AND EXISTS (
        SELECT 1 FROM harness_assistant_sides side WHERE side.session=parent.id AND side.main=root.session AND side.assistant=c.assistantRole))
      AND output.status='completed'
      AND NOT EXISTS (SELECT 1 FROM turn_annotations a WHERE a.turnId IN (input.id,output.id)
        AND (a.deletedAt IS NOT NULL OR a.editedAt IS NOT NULL))`).get(job,noProjectSourceMessage);
    const live=scope && noProjectInputsCurrent(this.store.db,job,projectedNoProjectInputs(JSON.parse(String(scope.inputs))),
      text=>this.clean(this.store.life.protectedText(text))===text);
    return {...row,project:noProjectExperienceKey,live:live ? 1 : 0};
  }

  private usable(scope:Scope,item:Item,checked=new Map<string,boolean>(),depth=0):boolean {
    if (!sameScope(scope,item) || item.state==='withdrawn' || item.state==='withheld' || depth>=256) return false;
    const previous=checked.get(item.id);
    if (previous!==undefined) return previous;
    checked.set(item.id,false);
    if (this.store.db.prepare(`SELECT 1 FROM ${cuts} WHERE id=? AND version=?`).get(item.id,item.version)) return false;
    const source=this.provenance(item.job);
    if (!source?.live || !sameScope(scope,source) || source.resultDigest!==resultProof(source,source.authorizationRevision,source.result)) return false;
    const current=refs(JSON.parse(source.dependsOn)).every(ref=>this.activeRef(scope,ref,checked,depth+1));
    checked.set(item.id,current);
    return current;
  }

  private activeRef(scope:Scope,ref:Ref,checked:Map<string,boolean>,depth=0) {
    if (ref.kind==='general') {
      const row=this.policy.general(ref.id);
      const access=this.policy.access(scope);
      return !!row && row.actor===scope.actor && row.roleId===scope.roleId && row.version===ref.version &&
        access.read && access.version===ref.accessVersion && !this.policy.blocked(scope,row) && this.generalActive(row,checked,depth) &&
        this.receivable(scope,row,checked,depth);
    }
    if (scope.project===noProjectExperienceKey) return false;
    const item=this.projectRef(scope,ref,checked,depth);
    if (!item || this.projectDisputed(scope,item,checked,depth)) return false;
    const {placement,slot,classificationVersion}=this.projectPlacement(scope,item);
    if (classificationVersion!==ref.classificationVersion ||
        classificationVersion===undefined && this.policy.hasClassificationReceipt(scope,item.id)) return false;
    return !placement || placement.mode==='exception' || !this.policy.access(scope).read ||
      !this.policy.generalFor(scope).some(row=>experienceSlot(row.data)===slot && row.data.content!==item.content &&
        !this.policy.blocked(scope,row) && this.generalActive(row,checked,depth+1));
  }

  private projectRef(scope:Scope,ref:ProjectRef,checked:Map<string,boolean>,depth=0) {
    const item=this.item(ref.id);
    return item && item.state==='effective' && item.version===ref.version && !this.policy.blocked(scope,item) &&
      this.usable(scope,item,checked,depth) ? item : undefined;
  }

  private projectPlacement(scope:Scope,item:Item) {
    const classification=this.policy.classification(scope,item);
    const placement=classification?.data;
    // Before v2, proposals from the same submission and identical conditions shared an implicit slot.
    const slot=placement ? experienceSlot(placement) : JSON.stringify([item.job,item.appliesTo!.normalize('NFKC').trim().toLowerCase()]);
    return {item,placement,slot,classificationVersion:classification?.version};
  }

  private supportingProjectRef(scope:Scope,ref:ProjectRef,checked:Map<string,boolean>,depth:number) {
    const item=this.projectRef(scope,ref,checked,depth);
    if (!item) return false;
    const proof=this.provenance(item.job);
    return !!proof && !!JSON.parse(proof.result).evidence?.length && !this.projectDisputed(scope,item,checked,depth);
  }

  private projectDisputed(scope:Scope,item:Item,checked:Map<string,boolean>,depth:number) {
    const {slot,placement}=this.projectPlacement(scope,item);
    const peers=this.scoped(scope,'effective').filter(peer=>peer.id!==item.id && peer.content!==item.content &&
      this.projectPlacement(scope,peer).slot===slot && !this.policy.blocked(scope,peer) && this.usable(scope,peer,checked,depth+1));
    if (!placement && this.policy.hasClassification(scope,item)) return true;
    return placement?.mode==='exception' ? peers.some(peer=>this.projectPlacement(scope,peer).placement?.mode==='exception') :
      !!peers.length;
  }

  private receivable(scope:Scope,row:GeneralRow,checked:Map<string,boolean>,depth:number) {
    const slot=experienceSlot(row.data);
    const local=(scope.project===noProjectExperienceKey ? [] : this.scoped(scope,'effective')).map(item=>this.projectPlacement(scope,item)).filter(entry=>entry.slot===slot &&
      !this.policy.blocked(scope,entry.item) && this.usable(scope,entry.item,checked,depth));
    if (local.some(entry=>entry.placement?.mode==='exception' || entry.item.content!==row.data.content)) return false;
    return !this.policy.generalFor(scope).some(other=>other.id!==row.id && experienceSlot(other.data)===slot &&
      other.data.content!==row.data.content && !this.policy.blocked(scope,other) && this.generalActive(other,checked,depth+1));
  }

  private generalActive(row:GeneralRow,checked:Map<string,boolean>,depth=0):boolean {
    if (row.data.state!=='published' || !row.data.content || !row.data.appliesTo || depth>=256 ||
        !this.policy.originPermits(row) || this.clean(row.data.content)!==row.data.content || this.clean(row.data.appliesTo)!==row.data.appliesTo) return false;
    const current=checked.get(row.id);
    if (current!==undefined) return current;
    checked.set(row.id,false);
    const alive=this.supportingProjectRef(row,row.data.source,checked,depth+1) ||
      !!row.data.independentSource && this.supportingProjectRef(row,row.data.independentSource,checked,depth+1);
    checked.set(row.id,alive);
    return alive;
  }

  private reviewSourcesCurrent(row:GeneralRow,checked:Map<string,boolean>) {
    return !this.policy.blocked(row,row) && this.supportingProjectRef(row,row.data.source,checked,0) &&
      (!row.data.independentSource || this.supportingProjectRef(row,row.data.independentSource,checked,0));
  }

  private adjudication(scope:Scope) {
    const checked=new Map<string,boolean>();
    const project=(scope.project===noProjectExperienceKey ? [] : this.scoped(scope,'effective'))
      .filter(item=>this.usable(scope,item,checked)).map(item=>this.projectPlacement(scope,item));
    const general=this.policy.access(scope).read ?
      this.policy.generalFor(scope).filter(row=>this.generalActive(row,checked)).map(row=>({row,slot:experienceSlot(row.data)})) : [];
    const projectStates=new Map<string,'disputed'>();
    const generalStates=new Map<string,'disputed'|'overridden'>();
    const slots=new Set([...project.map(row=>row.slot),...general.map(row=>row.slot)]);
    for (const slot of slots) {
      const local=project.filter(row=>row.slot===slot), inherited=general.filter(row=>row.slot===slot);
      const exceptions=local.filter(row=>row.placement?.mode==='exception');
      if (exceptions.length && new Set(exceptions.map(row=>row.item.content)).size===1) {
        for (const entry of inherited) generalStates.set(entry.row.id,'overridden');
        for (const entry of local) if (entry.placement?.mode!=='exception' && entry.item.content!==exceptions[0]!.item.content)
          projectStates.set(entry.item.id,'disputed');
      } else if (new Set([...local.map(row=>row.item.content),...inherited.map(row=>row.row.data.content)]).size>1) {
        for (const entry of local) projectStates.set(entry.item.id,'disputed');
        for (const entry of inherited) generalStates.set(entry.row.id,'disputed');
      }
    }
    for (const {item,placement} of project)
      if (this.policy.blocked(scope,item) || !placement && (this.policy.hasClassification(scope,item) ||
          this.policy.hasClassificationReceipt(scope,item.id))) projectStates.set(item.id,'disputed');
    for (const {row} of general) if (this.policy.blocked(scope,row)) generalStates.set(row.id,'disputed');
    return {project,general,projectStates,generalStates};
  }

  private contextEntries(scope:Scope):ContextEntry[] {
    const {project,general,projectStates,generalStates}=this.adjudication(scope);
    const local=project.filter(({item})=>!projectStates.has(item.id)).map(({item,slot,placement,classificationVersion})=>({
      id:item.id,version:item.version,content:item.content!,appliesTo:item.appliesTo!,slot,
      ...(placement && classificationVersion!==undefined ? {classificationVersion,subject:placement.subject,condition:placement.condition} : {}),
    }));
    const accessVersion=this.policy.access(scope).version;
    const inherited=accessVersion===null ? [] : general.filter(({row,slot})=>!generalStates.has(row.id) &&
      !local.some(item=>item.slot===slot && item.content===row.data.content)).map(({row,slot})=>({
      id:row.id,version:row.version,kind:'general' as const,accessVersion,content:row.data.content!,appliesTo:row.data.appliesTo!,slot,
      subject:row.data.subject,condition:row.data.condition,
    }));
    return [...local,...inherited];
  }

  private contextContains(entries:ContextEntry[],ref:Ref) {
    return entries.some(row=>row.id===ref.id && row.version===ref.version && row.accessVersion===ref.accessVersion &&
      row.classificationVersion===ref.classificationVersion);
  }

  private scoped(scope:Scope,state?:Item['state']) {
    return this.store.db.prepare(`SELECT * FROM ${items} WHERE actor=? AND project=? AND roleId=?${state ? ' AND state=?' : ''}
      ORDER BY createdAt DESC,id`).all(...scopeArgs(scope),...(state ? [state] : [])) as Item[];
  }

  archiveRows<T extends Record<string,unknown>>(rows:T[]):T[] {
    const checked=new Map<string,boolean>();
    return rows.map(row=>{
      const item=row as unknown as Item;
      if (item.state==='withdrawn' || (this.usable(item,item,checked) &&
          this.clean(item.content!)===item.content && this.clean(item.appliesTo!)===item.appliesTo)) return row;
      return {...row,state:'withheld',content:null,appliesTo:null};
    });
  }

  archivePolicyRows<T extends Record<string,unknown>>(rows:T[]):T[] {
    const checked=new Map<string,boolean>();
    return rows.map(row=>{
      if (row.kind==='classification') {
        const data=JSON.parse(String(row.data));
        return {...row,data:JSON.stringify({...data,reason:this.clean(data.reason) || '[withheld]'})};
      }
      if (row.kind!=='general') return row;
      const item=this.policy.general(String(row.id))!;
      const data={...item.data};
      if (data.state==='withdrawn' || data.state==='needs_review') return row;
      const safe=[data.content,data.appliesTo,data.reason,data.reviewReason].every(field=>field===null || this.clean(field)===field);
      const live=data.state==='published' ? this.generalActive(item,checked) : this.reviewSourcesCurrent(item,checked);
      return safe && live ? row : {...row,data:JSON.stringify({...data,state:data.state==='rejected' ? 'rejected' : 'needs_review',
        content:null,appliesTo:null,reason:null,reviewReason:null})};
    });
  }

  clearWithheldContent() {
    const pending=this.store.db.prepare(`SELECT * FROM ${items} WHERE state IN ('candidate','effective')`).all();
    const clear=this.store.db.prepare(`UPDATE ${items} SET state='withheld',content=NULL,appliesTo=NULL WHERE id=?`);
    for (const item of this.archiveRows(pending)) if (item.state==='withheld') clear.run(item.id!);
    const [table]=roleExperiencePolicyTables;
    const policies=this.store.db.prepare(`SELECT * FROM ${table}`).all();
    const storePolicy=this.store.db.prepare(`UPDATE ${table} SET data=? WHERE id=?`);
    for (const row of this.archivePolicyRows(policies)) storePolicy.run(row.data!,row.id!);
  }

  preserveDisputesFrom(live:ProjectRoleExperience,actor:string|undefined) {
    if (!actor) return;
    const [table]=roleExperiencePolicyTables;
    if (!live.store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)) return;
    const present=this.store.db.prepare('SELECT 1 FROM harness_windows_projects WHERE project=? AND owner=?');
    const scopes=live.store.db.prepare(`SELECT project,roleId FROM ${items} WHERE actor=?
      UNION SELECT project,roleId FROM ${table} WHERE actor=?`).all(actor,actor);
    for (const {project,roleId} of scopes) {
      if (project!==noProjectExperienceKey && !present.get(project!,actor)) continue;
      const scope={actor,project:String(project),roleId:String(roleId)};
      const older=this.adjudication(scope), now=live.adjudication(scope);
      for (const {item} of older.project) {
        if (!older.projectStates.has(item.id) && now.projectStates.has(item.id) &&
            now.project.some(current=>current.item.id===item.id && current.item.version===item.version)) this.policy.block(scope,item);
      }
      for (const {row} of older.general) {
        if (!older.generalStates.has(row.id) && now.generalStates.has(row.id) &&
            now.general.some(current=>current.row.id===row.id && current.row.version===row.version)) this.policy.block(scope,row);
      }
    }
  }

  generalAccess(scope:Scope) { return this.policy.access(scope); }

  startContext(source:Source,goal:string,read=true) {
    const prior=this.read(source.jobId);
    const entries=read ? this.contextEntries(source) : [];
    let selected:Ref[];
    if (prior) selected=refs(JSON.parse(prior.refs));
    else {
      const terms=(goal.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu)??[]).slice(0,20);
      const score=(item:(typeof entries)[number])=>{
        const haystack=[item.content,item.appliesTo,item.subject,item.condition].join(' ').toLowerCase();
        return terms.filter(term=>haystack.includes(term)).length;
      };
      let remaining=2400;
      selected=[];
      for (const item of entries.sort((a,b)=>score(b)-score(a))) {
        const size=Buffer.byteLength(item.content)+Buffer.byteLength(item.appliesTo)+
          Buffer.byteLength(item.subject??'')+Buffer.byteLength(item.condition??'');
        if (size>remaining) continue;
        const {id,version,kind,accessVersion,classificationVersion}=item;
        selected.push(kind==='general' ? {id,version,kind,accessVersion} :
          {id,version,...(classificationVersion===undefined ? {} : {classificationVersion})});
        remaining-=size;
        if (selected.length===6) break;
      }
      this.store.db.prepare(`INSERT INTO ${roleExperienceReads}(job,refs) VALUES(?,?)`).run(source.jobId,JSON.stringify(selected));
    }
    if (!selected.every(ref=>this.contextContains(entries,ref))) return;
    return selected.map(({id,version})=>{
      const item=entries.find(row=>row.id===id)!;
      return {id,version,content:item.content,appliesTo:item.appliesTo,
        ...(item.subject===undefined ? {} : {subject:item.subject,condition:item.condition})};
    });
  }

  contextCurrent(source:Source) {
    const read=this.read(source.jobId);
    if (!read) return true;
    const selected=refs(JSON.parse(read.refs));
    if (!selected.length) return true;
    const entries=this.contextEntries(source);
    return selected.every(ref=>this.contextContains(entries,ref));
  }

  admitRequest(source:Source) {
    return this.store.db.prepare(`UPDATE ${roleExperienceReads} SET sends=sends+1 WHERE job=?`).run(source.jobId).changes===1;
  }

  captureCompletion(source:Source,authorizationRevision:number,result:string,proposals:Proposal[]) {
    const read=this.read(source.jobId);
    if (!read || read.sends===0) throw new AppError('role_experience_context_required',409);
    const now=Date.now();
    this.store.db.prepare(`INSERT INTO ${events} VALUES(?,?,?,?,?,?,?)`)
      .run(source.jobId,source.attemptId,authorizationRevision,resultProof(source,authorizationRevision,result),digest(proposals),read.refs,now);
    const insert=this.store.db.prepare(`INSERT INTO ${items} VALUES(?,?,?,?,?,?,'candidate',?,?,?,1,?,?)`);
    for (const proposal of proposals) {
      insert.run(randomUUID(),...scopeArgs(source),source.jobId,proposal.key,proposal.content,proposal.appliesTo,randomUUID(),now,now);
    }
  }

  completedReplay(source:Source,proposals:Proposal[]) {
    const event=this.store.db.prepare(`SELECT proposalDigest FROM ${events} WHERE job=?`).get(source.jobId);
    return event?.proposalDigest===digest(proposals);
  }

  list(scope:Scope,params:URLSearchParams) {
    const keys=['id','offset','limit','version','format','q'];
    if ([...params.keys()].some(key=>!keys.includes(key) || params.getAll(key).length!==1)) throw invalid();
    const rawId=params.get('id');
    const rawFormat=params.get('format'),query=params.get('q');
    if (rawId!==null) {
      if (params.size!==1) throw invalid();
      const found=this.item(id(rawId));
      if (!found || !sameScope(scope,found)) throw new AppError('role_experience_not_found',404);
      return {item:this.visible(scope,found)};
    }
    if (rawFormat!==null && (rawFormat!=='markdown' || params.size!==1)) throw invalid();
    const checked=new Map<string,boolean>();
    const all=this.scoped(scope).map(item=>this.visible(scope,item,checked));
    const version=digest([scopeArgs(scope),this.store.permissions.revision(),query,
      all.map(item=>[item.id,item.version,item.state])]);
    if (rawFormat) {
      const {projectStates}=this.adjudication(scope);
      const entries=all.filter(item=>item.state==='effective' && !projectStates.has(item.id));
      return {file:'MEMORY.md',version:projectStates.size ? digest([version,[...projectStates.keys()]]) : version,markdown:'# Role experience\n\n'+entries
        .map(item=>'- '+item.content+'\n  Applies to: '+item.appliesTo).join('\n')+'\n'};
    }
    const value=(name:string,fallback:number,max:number)=>{
      const raw=params.get(name);
      if (raw===null) return fallback;
      if (!/^(?:0|[1-9][0-9]{0,5})$/.test(raw) || Number(raw)>max) throw invalid();
      return Number(raw);
    };
    const offset=value('offset',0,999999),limit=value('limit',25,100);
    if (!limit || (query!==null && Buffer.byteLength(query)>160)) throw invalid();
    const expected=params.get('version');
    if ((offset || expected!==null) && expected!==version) throw new AppError('role_experience_page_stale',409);
    const matched=query ? all.filter(item=>(item.content+' '+item.appliesTo).toLowerCase().includes(query.toLowerCase())) : all;
    return {version,items:matched.slice(offset,offset+limit),nextOffset:offset+limit<matched.length?offset+limit:null};
  }

  private visible(scope:Scope,item:Item,checked?:Map<string,boolean>) {
    const {id,version,revision,contributionKey,createdAt,updatedAt}=item;
    const readable=this.usable(scope,item,checked);
    const state=readable || item.state==='withdrawn' ? item.state : 'withheld';
    const data:Visible={id,version,revision,contributionKey,createdAt,updatedAt,state,
      content:readable ? item.content : null,appliesTo:readable ? item.appliesTo : null};
    const source=readable ? this.provenance(item.job) : undefined;
    return {...data,...(source ? {source:{taskId:source.taskId,instanceId:source.instanceId,attemptId:source.attemptId,
      sourceSessionId:source.sourceSession,sourceTurnId:source.sourceTurn,authorizationRevision:source.authorizationRevision,
      evidence:JSON.parse(source.result).evidence}} : {})};
  }

  management(scope:Scope,params:URLSearchParams,value?:Record<string,unknown>) {
    if (value!==undefined) {
      if (params.size) throw invalid();
      return this.store.atomic(()=>{
        const requestId=experienceId(value.requestId);
        if (scope.project===noProjectExperienceKey && value.action==='classifyProject') throw invalid();
        if (experiencePolicyActions.includes(value.action as typeof experiencePolicyActions[number])) {
          if (this.command(scope,requestId)) throw new AppError('role_experience_request_conflict',409);
          return this.policy.change(scope,value,(ref,promotion)=>this.checkSource(scope,ref,promotion),(a,b)=>this.independent(scope,a,b));
        }
        if (this.policy.receipt(scope,requestId)) throw new AppError('role_experience_request_conflict',409);
        const result=this.change(scope,value);
        return {requestId,action:value.action,...result};
      });
    }
    const requestId=params.get('requestId');
    if (requestId!==null) {
      if (params.size!==1) throw invalid();
      experienceId(requestId);
      const command=this.command(scope,requestId);
      const prior=command ? JSON.parse(String(command.result)) as Receipt : undefined;
      return {receipt:this.policy.receipt(scope,requestId)?.result??(prior ?
        {requestId,action:prior.state==='withdrawn' ? 'withdraw' : prior.revision===2 ? 'publish' : 'correct',...prior} : null)};
    }
    if ([...params.keys()].some(key=>!['offset','limit','version'].includes(key) || params.getAll(key).length!==1)) throw invalid();
    const number=(key:string,fallback:number,max:number)=>{
      const value=params.get(key);
      if (value===null) return fallback;
      if (!/^(?:0|[1-9][0-9]{0,5})$/.test(value) || Number(value)>max) throw invalid();
      return Number(value);
    };
    const offset=number('offset',0,999999),limit=number('limit',25,100);
    if (!limit) throw invalid();
    const {projectStates,generalStates,general}=this.adjudication(scope);
    const checked=new Map<string,boolean>();
    const projectItems=this.scoped(scope).map(raw=>{
      const item=this.visible(scope,raw,checked);
      const policy=this.policy.classification(scope,item);
      return {...item,state:projectStates.get(item.id)??item.state,classification:policy ?
        {version:policy.version,subject:policy.data.subject,condition:policy.data.condition,mode:policy.data.mode,reason:policy.data.reason} : null};
    });
    const allowed=new Set(general.map(({row})=>row.id));
    const access=this.policy.access(scope);
    const generalItems=this.policy.generalFor(scope,!access.read).flatMap(row=>{
      const origin=row.project===scope.project;
      const {subject,condition,source,independentSource,reason,reviewReason,content,appliesTo}=row.data;
      if (!origin && !allowed.has(row.id)) return [];
      const state=row.data.state;
      const stale=state==='published' ? !this.generalActive(row,checked) :
        (state==='proposed' || state==='approved') && !this.reviewSourcesCurrent(row,checked);
      const disposition=generalStates.get(row.id)??(stale ? 'needs_review' : state);
      const canSee=origin ? content!==null && !this.policy.blocked(row,row) && disposition!=='needs_review' &&
        (state!=='rejected' || this.reviewSourcesCurrent(row,checked)) : disposition==='published';
      return [{id:row.id,version:row.version,subject,condition,state:disposition,origin,content:canSee ? content : null,
        appliesTo:canSee ? appliesTo : null,...(origin && canSee ? {source,independentSource,reason,reviewReason} : {})}];
    });
    const version=digest([access,projectItems.map(row=>[row.id,row.version,row.state,row.classification?.version]),
      generalItems.map(row=>[row.id,row.version,row.state,!!row.content])]);
    if ((offset || params.has('version')) && params.get('version')!==version) throw new AppError('role_experience_page_stale',409);
    const page={roleId:scope.roleId,version,generalItems:generalItems.slice(offset,offset+limit),access,
      nextOffset:offset+limit<Math.max(projectItems.length,generalItems.length) ? offset+limit : null};
    const sourceItems=projectItems.slice(offset,offset+limit);
    return scope.project===noProjectExperienceKey
      ? {roleNoProjectExperienceVersion:1,scopeKind:'role_no_project',...page,sourceItems}
      : {projectId:scope.project,...page,projectItems:sourceItems};
  }

  private command(scope:Scope,requestId:string) {
    return this.store.db.prepare(`SELECT fingerprint,result FROM ${commands} WHERE actor=? AND project=? AND roleId=? AND requestId=?`)
      .get(...scopeArgs(scope),requestId);
  }

  private checkSource(scope:Scope,ref:ProjectRef,promotion:boolean) {
    const item=this.item(ref.id);
    if (!item || !sameScope(scope,item)) throw new AppError('role_experience_not_found',404);
    const evidence=item && this.provenance(item.job);
    if (item.version!==ref.version || item.state!=='effective' || !this.usable(scope,item) || this.policy.blocked(scope,item) ||
        !evidence || !JSON.parse(evidence.result).evidence?.length || promotion && this.projectDisputed(scope,item,new Map(),0))
      throw new AppError('role_experience_source_stale',409);
  }

  private independent(scope:Scope,original:ProjectRef,other:ProjectRef) {
    const a=this.item(original.id)!,b=this.item(other.id)!;
    const first=this.provenance(a.job)!,second=this.provenance(b.job)!;
    if (first.sourceTurn===second.sourceTurn || !independentEvidence(first.result,second.result)) return false;
    const originTurns=(ref:Ref,visited:Set<string>,turns:Set<string>,depth=0):boolean=>{
      if (depth>=256) return false;
      if (visited.has(ref.id)) return true;
      visited.add(ref.id);
      if (ref.kind==='general') {
        const row=this.policy.general(ref.id);
        return !!row && sameScope(scope,row) && originTurns(row.data.source,visited,turns,depth+1) &&
          (!row.data.independentSource || originTurns(row.data.independentSource,visited,turns,depth+1));
      }
      const item=this.item(ref.id), source=item && this.provenance(item.job);
      if (!source) return false;
      turns.add(source.sourceTurn);
      return refs(JSON.parse(source.dependsOn)).every(dep=>originTurns(dep,visited,turns,depth+1));
    };
    const firstTurns=new Set<string>(),secondTurns=new Set<string>();
    return originTurns(original,new Set(),firstTurns) && originTurns(other,new Set(),secondTurns) &&
      ![...firstTurns].some(turn=>secondTurns.has(turn));
  }

  change(scope:Scope,value:unknown) {
    const action=(value as Record<string,unknown>|null)?.action;
    if (action!=='publish' && action!=='correct' && action!=='withdraw') throw invalid();
    const input=object(value,['action','requestId','id','expectedVersion',...(action==='correct' ? ['content','appliesTo'] : [])]);
    const requestId=id(input.requestId),memoryId=id(input.id),expected=id(input.expectedVersion);
    const correction=action==='correct' ? {content:text(this.clean(text(input.content,1000)),1000),
      appliesTo:text(this.clean(text(input.appliesTo,360)),360)} : undefined;
    const fingerprint=digest([action,memoryId,expected,correction??null]);
    return this.store.atomic(()=>{
      if (this.policy.receipt(scope,requestId)) throw new AppError('role_experience_request_conflict',409);
      const previous=this.command(scope,requestId);
      if (previous) {
        if (previous.fingerprint!==fingerprint) throw new AppError('role_experience_request_conflict',409);
        return JSON.parse(String(previous.result)) as Receipt;
      }
      const current=this.item(memoryId);
      if (!current || !sameScope(scope,current)) throw new AppError('role_experience_not_found',404);
      if (current.version!==expected || current.state==='withdrawn') throw new AppError('role_experience_version_conflict',409);
      if (action!=='withdraw' && !this.usable(scope,current)) throw new AppError('role_experience_source_stale',409);
      if ((action==='publish' && current.state!=='candidate') || (action==='correct' && current.state!=='effective'))
        throw new AppError('role_experience_state_conflict',409);
      const state=action==='withdraw' ? 'withdrawn' : 'effective';
      const result:Receipt={id:memoryId,state,version:randomUUID(),revision:current.revision+1};
      this.store.db.prepare(`INSERT OR IGNORE INTO ${cuts} VALUES(?,?)`).run(memoryId,current.version);
      this.store.db.prepare(`UPDATE ${items} SET state=?,version=?,revision=?,content=?,appliesTo=?,updatedAt=? WHERE id=?`)
        .run(state,result.version,result.revision,state==='withdrawn' ? null : correction?.content??current.content,
          state==='withdrawn' ? null : correction?.appliesTo??current.appliesTo,Date.now(),memoryId);
      this.store.db.prepare(`INSERT INTO ${commands} VALUES(?,?,?,?,?,?,?)`)
        .run(...scopeArgs(scope),requestId,memoryId,fingerprint,JSON.stringify(result));
      return result;
    });
  }
}

export function validateRoleExperienceBackup(tables:Record<string,Record<string,unknown>[]>,actor:string|undefined) {
  const tasks=new Map(tables.harness_role_tasks!.map(row=>[row.jobId,row]));
  const runs=new Map(tables.harness_role_task_runs!.map(row=>[row.job,row]));
  const choices=new Map((tables[noProjectExperienceTable]??[]).map(row=>[row.job,storedNoProjectExperience(row)]));
  const scopedTask=(task:Record<string,unknown>)=>choices.has(task.jobId) ? {...task,project:noProjectExperienceKey} : task;
  const saved=new Map(tables[items]!.map(row=>[row.id,row]));
  const completed=new Map(tables[events]!.map(row=>[row.job,row]));
  const archivedCuts=new Set(tables[cuts]!.map(row=>JSON.stringify([row.id,row.version])));
  const [policyTable,,policyBlocks]=roleExperiencePolicyTables;
  const policies=tables[policyTable]??[];
  const general=new Map(policies.filter(row=>row.kind==='general').map(row=>[row.id,row]));
  const classifications=new Map(policies.filter(row=>row.kind==='classification').map(row=>[row.id,row]));
  const scopeKey=(row:Record<string,unknown>)=>JSON.stringify([row.actor,row.project,row.roleId]);
  const access=new Map(policies.filter(row=>row.kind==='access').map(row=>[scopeKey(row),row]));
  const generalCuts=new Set((tables[policyBlocks]??[]).map(row=>JSON.stringify([row.actor,row.project,row.roleId,row.id,row.version])));
  for (const [job,choice] of choices) {
    if (!choice.readGeneral) continue;
    const original=tasks.get(job);
    const task=original && scopedTask(original);
    const permit=task && access.get(scopeKey(task));
    if (!permit || (permit.version===choice.grantVersion ? JSON.parse(String(permit.data)).read!==true :
        !generalCuts.has(JSON.stringify([permit.actor,permit.project,permit.roleId,permit.id,choice.grantVersion])))) throw invalid();
  }
  if (saved.size!==tables[items]!.length || completed.size!==tables[events]!.length || archivedCuts.size!==tables[cuts]!.length) throw invalid();
  if ([...tasks.values()].some(task=>JSON.parse(String(task.description)).experienceVersion===1 &&
      runs.get(task.jobId)?.result && !completed.has(task.jobId))) throw invalid();
  for (const event of completed.values()) {
    const original=tasks.get(event.job), task=original && scopedTask(original),run=runs.get(event.job);
    if (!task || task.actor!==actor || JSON.parse(String(task.description)).experienceVersion!==1 || !run?.result ||
        task.attemptId!==event.attemptId || run.authorizationRevision!==event.authorizationRevision ||
        resultProof(task as Source,Number(event.authorizationRevision),String(run.result))!==event.resultDigest ||
        !directoryDigest.test(String(event.proposalDigest))) throw invalid();
    const selected=refs(JSON.parse(String(event.dependsOn)));
    const choice=choices.get(event.job);
    if (choice && ((!choice.readGeneral && selected.length) || selected.some(ref=>ref.kind!=='general' ||
        ref.accessVersion!==choice.grantVersion))) throw invalid();
    for (const ref of selected) {
      if (ref.kind==='general') {
        const prior=general.get(ref.id);
        const permission=access.get(scopeKey(task));
        if (!prior || prior.actor!==task.actor || prior.roleId!==task.roleId || (prior.version!==ref.version &&
            !generalCuts.has(JSON.stringify([prior.actor,prior.project,prior.roleId,ref.id,ref.version]))) || !permission ||
            (permission.version!==ref.accessVersion &&
            !generalCuts.has(JSON.stringify([task.actor,task.project,task.roleId,permission.id,ref.accessVersion])))) throw invalid();
        continue;
      }
      const prior=saved.get(ref.id);
      if (!prior || prior.job===event.job || !matchScope(task,prior) ||
          (prior.version!==ref.version && !archivedCuts.has(JSON.stringify([ref.id,ref.version])))) throw invalid();
      if (ref.classificationVersion!==undefined) {
        const classification=classifications.get(ref.id);
        const current=classification && matchScope(task,classification) && classification.version===ref.classificationVersion &&
          JSON.parse(String(classification.data))?.item?.version===ref.version;
        if (!current && !generalCuts.has(JSON.stringify([task.actor,task.project,task.roleId,ref.id,ref.classificationVersion])))
          throw invalid();
      }
    }
  }
  for (const item of saved.values()) {
    const original=tasks.get(item.job),task=original && scopedTask(original);
    if (choices.has(item.job) && (!choices.get(item.job)?.collectCandidates ||
        (item.state!=='withdrawn' && item.state!=='withheld'))) throw invalid();
    if (!task || !completed.has(item.job) || !matchScope(task,item) || item.actor!==actor ||
        typeof item.revision!=='number' || item.revision<1) throw invalid();
    id(item.id); id(item.version); proposalKey(item.contributionKey);
    if (item.state==='candidate' || item.state==='effective') { text(item.content,1000); text(item.appliesTo,360); }
    else if ((item.state!=='withdrawn' && item.state!=='withheld') || item.content!==null || item.appliesTo!==null) throw invalid();
  }
  for (const cut of tables[cuts]!) {
    if (!saved.has(cut.id)) throw invalid();
    id(cut.version);
  }
  for (const command of tables[commands]!) {
    const item=saved.get(command.id);
    if (!item || !matchScope(command,item) || !directoryDigest.test(String(command.fingerprint))) throw invalid();
    id(command.requestId);
    const result=object(JSON.parse(String(command.result)),['id','state','version','revision']);
    if (result.id!==item.id || (result.state!=='effective' && result.state!=='withdrawn') ||
        typeof result.revision!=='number' || result.revision<2) throw invalid();
    id(result.version);
  }
}

export function mergeRoleExperienceCuts(source:DatabaseSync,target:DatabaseSync,actor:string|undefined) {
  if (!actor || !source.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(items)) return;
  const hasItem=target.prepare(`SELECT 1 FROM ${items} WHERE id=? AND actor=? AND project=? AND roleId=?`);
  const insert=target.prepare(`INSERT OR IGNORE INTO ${cuts} VALUES(?,?)`);
  for (const row of source.prepare(`SELECT c.id,c.version,m.actor,m.project,m.roleId FROM ${cuts} c JOIN ${items} m ON m.id=c.id
    WHERE m.actor=?`).all(actor)) {
    if (hasItem.get(row.id!,row.actor!,row.project!,row.roleId!)) insert.run(row.id!,row.version!);
  }
  const prior=target.prepare(`SELECT id,fingerprint,result FROM ${commands} WHERE actor=? AND project=? AND roleId=? AND requestId=?`);
  const add=target.prepare(`INSERT INTO ${commands} VALUES(?,?,?,?,?,?,?)`);
  for (const row of source.prepare(`SELECT * FROM ${commands} WHERE actor=?`).all(actor)) {
    if (!hasItem.get(row.id!,row.actor!,row.project!,row.roleId!)) continue;
    const current=prior.get(row.actor!,row.project!,row.roleId!,row.requestId!);
    if (!current) add.run(row.actor!,row.project!,row.roleId!,row.requestId!,row.id!,row.fingerprint!,row.result!);
    else if (current.id!==row.id || current.fingerprint!==row.fingerprint || current.result!==row.result)
      throw new AppError('role_experience_restore_conflict',409);
  }
}

export function roleExperiencePrivacy(db:DatabaseSync) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(cuts)) return;
  const all=db.prepare(`SELECT id,version FROM ${cuts} ORDER BY id,version`).all();
  return all.length ? ['role-experience-cuts',digest(all)] : undefined;
}
