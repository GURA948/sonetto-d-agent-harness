import { randomUUID } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { AppError } from './errors.js';
import { admissionUuid, templateIdPattern, templateVersionPattern, type AdmissionTemplate } from './project-admission.js';
import { hashBytes } from './safe-archive.js';
import type { StateStore } from './state.js';
import type { AgentPreset, WorkbenchModels } from './workbench-models.js';
import { teamTemplateConfiguration, type TeamTemplateConfiguration } from './team-template-config.js';
import { TEAM_CATALOG_SCOPES } from './portability-schema.js';

export const teamCatalogTables=['harness_team_catalog_authority','harness_team_catalog_templates','harness_team_catalog_receipts'] as const;
const [authorityTable,templatesTable,receiptsTable]=teamCatalogTables;
const authority='sqlite-v1';
const importLimit=16*1024*1024;
const roleSnapshotLimit=4*1024*1024-4096;
const roleCodePattern=/^[a-z][a-z0-9-]{1,30}$/;
const legacyRequestId=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const modelPattern=/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const toolTemplates=['readonly','implement','review'] as const;
const reservedCodes=new Set(['gura','sonetto','helper','developer','reviewer','helper-repair','none']);
type ToolTemplate=typeof toolTemplates[number];
type Fields=Record<string,unknown>;
type Role={roleId:string;key:string;code:string;name:string;purpose:string;instructions:string;toolTemplate:ToolTemplate;
  modelStrategy:'inherit'|'gura'|'fixed';model:string|null;reasoningLevel:string|null};
type Template={id:string;version:string;name:string;description:string;builtin:boolean;roles:Role[];defaultPreset?:AgentPreset;
  configuration?:TeamTemplateConfiguration};
const emptyConfiguration:TeamTemplateConfiguration={groupAgents:'',workflow:null};
type WriteMethod='POST'|'PUT'|'DELETE';
type WorkerWrite={commandId:string;assertAuthorized:()=>void};

const invalid=()=>new AppError('invalid_role_settings');

export function initializeTeamCatalogSchema(db:DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS ${authorityTable}(id INTEGER PRIMARY KEY NOT NULL CHECK(id=1),
    authority TEXT NOT NULL,owner TEXT NOT NULL,importDigest TEXT);
    CREATE TABLE IF NOT EXISTS ${templatesTable}(id TEXT PRIMARY KEY NOT NULL,template TEXT NOT NULL,
      deleted INTEGER NOT NULL CHECK(deleted IN (0,1)));
    CREATE TABLE IF NOT EXISTS ${receiptsTable}(requestId TEXT PRIMARY KEY NOT NULL,fingerprint TEXT NOT NULL,
      result TEXT NOT NULL);`);
}

function object(value:unknown):Fields {
  if (!value || typeof value!=='object' || Array.isArray(value)) throw invalid();
  return value as Fields;
}

function exact(data:Fields,columns:readonly string[]) {
  if (columns.length!==Object.keys(data).length || columns.some(key=>!Object.hasOwn(data,key))) throw invalid();
}

function text(value:unknown,limit:number,empty=false) {
  if (typeof value!=='string' || value.includes('\0') || Array.from(value).length>limit || (!empty && !value.trim())) throw invalid();
  return value;
}

function preset(value:unknown):AgentPreset|undefined {
  if (value===null || value===undefined) return;
  if (value==='standard' || value==='minimal') return value;
  throw invalid();
}

function modelPolicy(modelStrategy:unknown,model:unknown,reasoningLevel:unknown):Pick<Role,'modelStrategy'|'model'|'reasoningLevel'> {
  if (modelStrategy==='inherit' || modelStrategy==='gura') {
    if (model!==null || reasoningLevel!==null) throw invalid();
    return {modelStrategy,model,reasoningLevel};
  }
  if (modelStrategy!=='fixed' || typeof model!=='string' || !modelPattern.test(model) ||
      (reasoningLevel!==null && typeof reasoningLevel!=='string')) throw invalid();
  return {modelStrategy,model,reasoningLevel};
}

function toolTemplate(value:unknown):ToolTemplate {
  if (value==='readonly' || value==='implement' || value==='review') return value;
  throw invalid();
}

function bareRole({roleId:_,...role}:Role) { return role; }
function isPreset(template:Template,role:Role) { return template.builtin && role.code===`${template.id}-${role.key}`; }
function roleView(template:Template,role:Role) { return {...bareRole(role),preset:isPreset(template,role)}; }
function templateView(template:Template) {
  const {configuration:_,...projection}=template;
  return {...projection,roles:template.roles.map(role=>roleView(template,role))};
}

function configurationView(template:Template) {
  return {contractVersion:1 as const,templateId:template.id,version:template.version,
    roles:template.roles.map(({roleId,code,name,toolTemplate})=>({roleId,code,name,toolTemplate})),
    ...(template.configuration??emptyConfiguration)};
}

function readRole(value:unknown,imported:boolean):Role {
  const role=object(value);
  exact(role,['key','code','name','purpose','instructions','toolTemplate','modelStrategy','model','reasoningLevel',
    ...(!imported ? ['roleId'] : [])]);
  const key=text(role.key,31), code=text(role.code,31);
  const roleId=imported ? randomUUID() : text(role.roleId,36);
  if (!roleCodePattern.test(code) || !admissionUuid.test(roleId)) throw invalid();
  return {roleId,key,code,name:text(role.name,80),purpose:text(role.purpose,300),instructions:text(role.instructions,4000,true),
    toolTemplate:toolTemplate(role.toolTemplate),...modelPolicy(role.modelStrategy,role.model,role.reasoningLevel)};
}

export function frozenCatalogRole(template:AdmissionTemplate,roleId:string) {
  const code=Object.entries(template.catalog?.roleIds??{}).find(([,value])=>value===roleId)?.[0];
  const role=code && template.roles.find(candidate=>candidate.code===code);
  if (!role) throw new AppError('team_role_not_found',404);
  return readRole({...role,roleId},false);
}

function readTemplate(id:string,value:unknown,imported:boolean):Template {
  const row=object(value);
  exact(row,['id','version','name','description','builtin','roles',
    ...(Object.hasOwn(row,'defaultPreset') ? ['defaultPreset'] : []),...(!imported && Object.hasOwn(row,'configuration') ? ['configuration'] : [])]);
  if (row.id!==id || !templateIdPattern.test(id) || typeof row.version!=='string' || !templateVersionPattern.test(row.version) ||
      typeof row.builtin!=='boolean' || !Array.isArray(row.roles)) throw invalid();
  const roles=row.roles.map(role=>readRole(role,imported));
  if (new Set(roles.map(role=>role.code)).size!==roles.length || new Set(roles.map(role=>role.roleId)).size!==roles.length) throw invalid();
  const configuredPreset=preset(row.defaultPreset);
  const configuration=row.configuration===undefined ? undefined : object(row.configuration);
  if (configuration) exact(configuration,['groupAgents','workflow']);
  return {id,version:row.version,name:text(row.name,80),description:text(row.description,300,true),builtin:row.builtin,roles,
    ...(configuredPreset ? {defaultPreset:configuredPreset} : {}),...(configuration ? {
      configuration:teamTemplateConfiguration(configuration.groupAgents,configuration.workflow,new Set(roles.map(role=>role.roleId))),
    } : {})};
}

function canonical(value:unknown):unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value==='object')
    return Object.fromEntries(Object.entries(value).sort(([a],[b])=>a<b ? -1 : a>b ? 1 : 0).map(([key,item])=>[key,canonical(item)]));
  return value;
}
const fingerprint=(path:readonly string[],body:Fields)=>hashBytes(JSON.stringify(canonical({path,body})));

export function assertTeamCatalogOwner(db:DatabaseSync,actor:string|undefined) {
  if (!tableExists(db,authorityTable)) return;
  const saved=db.prepare(`SELECT owner FROM ${authorityTable} WHERE id=1`).get();
  if (saved && saved.owner!==actor) throw new AppError('team_catalog_scope',403);
}

export function validateTeamCatalogBackup(tables:Record<string,Fields[]>,actor:string|undefined) {
  const owners=tables[authorityTable]!;
  if (owners.length!==1 || owners[0]?.authority!==authority || owners[0].id!==1 ||
      (owners[0].importDigest!==null && !/^[a-f0-9]{64}$/.test(String(owners[0].importDigest)))) throw invalid();
  if (owners[0].owner!==actor) throw new AppError('team_catalog_scope',403);
  const ids=new Set<string>();
  for (const row of tables[templatesTable]!) {
    if (typeof row.id!=='string' || ids.has(row.id) || (row.deleted!==0 && row.deleted!==1)) throw invalid();
    readTemplate(row.id,JSON.parse(String(row.template)),false);
    ids.add(row.id);
  }
  const receipts=new Set<string>();
  for (const row of tables[receiptsTable]!) {
    const id=String(row.requestId);
    if (!legacyRequestId.test(id) || receipts.has(id) || !/^[a-f0-9]{64}$/.test(String(row.fingerprint))) throw invalid();
    object(JSON.parse(String(row.result)));
    receipts.add(id);
  }
}

// Sonetto's built-ins from team-system/team_templates.py at a6f1ee04, including the original initial CAS tokens.
function builtinTemplates():Template[] {
  const member=(group:string,key:string,name:string,purpose:string,instructions:string,tool:ToolTemplate):Role=>({
    roleId:randomUUID(),key,code:`${group}-${key}`,name,purpose,instructions,toolTemplate:tool,
    modelStrategy:'inherit',model:null,reasoningLevel:null});
  return [
    {id:'dev',version:'910e1d8e92c2c5d112eb68f7f7824b825285d7e3e59bb96736964b8bf13cf542',
      name:'开发小组',description:'实现、审查与交付',builtin:true,roles:[
        member('dev','helper','开发顾问','为实现提供边界分析和方案建议','核对需求、边界和约束，向实现者交付具体建议及可验证的检查项。','readonly'),
        member('dev','developer','实现员工','实现并验证项目改动','按获派工作项实现，运行验证并回报确切改动和证据。','implement'),
        member('dev','reviewer','审查员','独立检查候选 SHA','按提交 SHA 独立核对需求、变更与验证结果，在问题解决前不批准。','review'),
      ]},
    {id:'video',version:'e9862fa65c00f0b1c7cb1482429513ad9477f6af095abc19b38cf65667e8c32f',
      name:'剪视频小组',description:'策划、剪辑与审查',builtin:true,roles:[
        member('video','planner','视频策划','整理素材、受众与叙事要求','核对素材和交付要求，按受众、叙事和时长列出剪辑提纲与验收条件。','readonly'),
        member('video','editor','剪辑员工','按工作项组织素材并制作剪辑候选','根据已获授权的素材和工作项制作候选，记录源文件、交付版本和核对步骤。','implement'),
        member('video','reviewer','视频审查员','独立检查候选版本与交付规格','独立核对候选内容、素材归属及交付规格，记录依据和可复核问题。','review'),
      ]},
  ];
}

function tableExists(db:DatabaseSync,name:string) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
}

function loadImport(path:string) {
  if (!isAbsolute(path)) throw Error('Team catalog import requires an absolute path.');
  const stat=statSync(path);
  if (!stat.isFile() || stat.size>importLimit) throw Error('Invalid team catalog import file.');
  const bytes=readFileSync(path);
  if (bytes.byteLength>importLimit) throw Error('Invalid team catalog import file.');
  const archive=object(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes)));
  exact(archive,['templates','receipts']);
  return {digest:hashBytes(bytes),templates:object(archive.templates),receipts:object(archive.receipts)};
}

export class TeamCatalog {
  private constructor(private readonly store:StateStore,private readonly clean:(text:string)=>string,
    private readonly models?:WorkbenchModels) {}

  static configured(store:StateStore,env:NodeJS.ProcessEnv,owner:string|undefined,clean:(text:string)=>string,models?:WorkbenchModels) {
    const mode=env.MUSE_HARNESS_TEAM_CATALOG_AUTHORITY;
    const source=env.MUSE_HARNESS_TEAM_CATALOG_IMPORT;
    const db=store.db;
    const prior=tableExists(db,authorityTable) ? db.prepare(`SELECT * FROM ${authorityTable} WHERE id=1`).get() : undefined;
    if (mode===undefined && !prior && source===undefined) return;
    if (mode!==authority || !owner) throw Error('The SQLite team catalog requires explicit authority and an authenticated owner.');
    if (prior && (prior.authority!==authority || prior.owner!==owner)) throw Error('The team catalog belongs to a different authority or owner.');
    const imported=source===undefined ? undefined : loadImport(source);
    if (prior) {
      if (imported && prior.importDigest!==imported.digest) throw Error('A different team catalog import has already been accepted.');
      TeamCatalog.initializePermissions(store);
      return new TeamCatalog(store,clean,models);
    }
    if (!imported && (env.MUSE_PAPERCLIP_ADAPTER_URL || tableExists(db,'harness_product_team_roles')))
      throw Error('The existing Paperclip template catalog requires a complete authorized export.');
    const catalog=new TeamCatalog(store,clean,models);
    store.atomic(()=>{
      initializeTeamCatalogSchema(db);
      const concurrent=db.prepare(`SELECT owner,authority,importDigest FROM ${authorityTable} WHERE id=1`).get();
      if (concurrent) {
        if (concurrent.owner!==owner || concurrent.authority!==authority || concurrent.importDigest!==(imported?.digest??null))
          throw Error('A different team catalog has already been accepted.');
        return;
      }
      if (imported) catalog.importLegacy(imported);
      else for (const template of builtinTemplates()) catalog.save(template);
      db.prepare(`INSERT INTO ${authorityTable} VALUES(1,?,?,?)`).run(authority,owner,imported?.digest??null);
    });
    TeamCatalog.initializePermissions(store);
    return catalog;
  }

  private static initializePermissions(store:StateStore) {
    store.atomic(()=>{
      for (const scope of Object.values(TEAM_CATALOG_SCOPES))
        store.db.prepare('INSERT OR IGNORE INTO permissions VALUES(?,?,0,?)').run(scope,randomUUID(),Date.now());
    });
  }

  private importLegacy(imported:ReturnType<typeof loadImport>) {
    const db=this.store.db;
    const deletedTemplates='harness_product_team_template_deletions';
    const deletedRoles='harness_product_team_role_deletions';
    for (const [id,serialized] of Object.entries(imported.templates)) {
      const template=readTemplate(id,serialized,true);
      const deleted=tableExists(db,deletedTemplates) && Boolean(db.prepare(`SELECT 1 FROM ${deletedTemplates} WHERE template=?`).get(id));
      if (tableExists(db,deletedRoles)) {
        const hidden=new Set(db.prepare(`SELECT code FROM ${deletedRoles} WHERE template=?`).all(id).map(row=>row.code));
        template.roles=template.roles.filter(role=>!hidden.has(role.code));
      }
      this.save(template,deleted);
    }
    for (const [requestId,value] of Object.entries(imported.receipts)) {
      const {request,result}=object(value);
      const {path,body}=object(request);
      const data=object(body);
      if (!legacyRequestId.test(requestId) || data.requestId!==requestId || !Array.isArray(path)) throw invalid();
      let response;
      if (!path.length) {
        this.createInput(path,data);
        response=templateView(readTemplate(text(object(result).id,64),result,true));
      } else {
        if (path.length!==2 || path[1]!=='roles' || typeof path[0]!=='string' || !templateIdPattern.test(path[0])) throw invalid();
        this.createInput(path,data);
        const role=readRole(result,true);
        if (role.code!==data.code) throw invalid();
        response={...bareRole(role),preset:false};
      }
      this.saveReceipt(requestId,fingerprint(path,data),response);
    }
  }

  private read(id:string) {
    const row=this.store.db.prepare(`SELECT template FROM ${templatesTable} WHERE id=? AND deleted=0`).get(id);
    if (!row) throw new AppError('team_template_not_found',404);
    return readTemplate(id,JSON.parse(String(row.template)),false);
  }

  snapshot(id:string,includeConfiguration=false):AdmissionTemplate {
    const {version,roles,defaultPreset,configuration}=this.read(id);
    return {id,version,roles:roles.map(bareRole),...(defaultPreset ? {defaultPreset} : {}),...(includeConfiguration ? {catalog:{
      contractVersion:1,roleIds:Object.fromEntries(roles.map(role=>[role.code,role.roleId])),...(configuration??emptyConfiguration),
    }} : {})};
  }

  assertSnapshot(snapshot:AdmissionTemplate) {
    if (this.read(snapshot.id).version!==snapshot.version) throw new AppError('team_template_version_stale',409);
  }

  private save(template:Template,deleted=false) {
    if (Buffer.byteLength(JSON.stringify(template.roles.map(bareRole)))>roleSnapshotLimit) throw invalid();
    this.store.db.prepare(`INSERT INTO ${templatesTable} VALUES(?,?,?) ON CONFLICT(id)
      DO UPDATE SET template=excluded.template,deleted=excluded.deleted`).run(template.id,JSON.stringify(template),Number(deleted));
  }

  private saveReceipt(requestId:string,signature:string,result:unknown) {
    this.store.db.prepare(`INSERT INTO ${receiptsTable} VALUES(?,?,?)`).run(requestId,signature,JSON.stringify(result));
  }

  private priorReceipt(requestId:string,signature:string) {
    const row=this.store.db.prepare(`SELECT fingerprint,result FROM ${receiptsTable} WHERE requestId=?`).get(requestId);
    if (!row) return;
    if (row.fingerprint!==signature) throw new AppError('team_request_id_conflict',409);
    return JSON.parse(String(row.result)) as unknown;
  }

  configuration(id:string,data?:Fields,worker?:WorkerWrite) {
    if (!data) return configurationView(this.read(id));
    exact(data,['requestId','expectedVersion','groupAgents','workflow']);
    const requestId=text(data.requestId,36), expected=text(data.expectedVersion,128);
    if (!admissionUuid.test(requestId)) throw invalid();
    const signature=fingerprint([id,'config','v1'],data);
    return this.store.atomic(()=>{
      worker?.assertAuthorized();
      const prior=this.priorReceipt(requestId,signature);
      if (prior) return prior;
      const template=this.read(id);
      if (template.version!==expected) throw new AppError('team_template_version_conflict',409);
      const configuration=teamTemplateConfiguration(this.clean(text(data.groupAgents,24*1024,true)),data.workflow,
        new Set(template.roles.map(role=>role.roleId)));
      if (configuration.workflow) configuration.workflow.nodes=configuration.workflow.nodes.map(node=>({
        ...node,instruction:this.clean(node.instruction),name:this.clean(node.name),
      }));
      const next=teamTemplateConfiguration(configuration.groupAgents,configuration.workflow,new Set(template.roles.map(role=>role.roleId)));
      if (JSON.stringify(next)!==JSON.stringify(template.configuration??emptyConfiguration)) {
        template.configuration=next;
        template.version=randomUUID();
        this.save(template);
      }
      const result=configurationView(template);
      this.saveReceipt(requestId,signature,result);
      return result;
    });
  }

  private createInput(path:readonly string[],data:Fields) {
    if (!path.length) {
      exact(data,['requestId','name','description',...(Object.hasOwn(data,'defaultPreset') ? ['defaultPreset'] : [])]);
      return {template:{name:text(data.name,80).trim(),description:text(data.description,300,true),defaultPreset:preset(data.defaultPreset)}};
    }
    exact(data,['requestId','code','name','purpose','instruction','toolTemplate','model']);
    const code=text(data.code,31);
    if (!roleCodePattern.test(code) || reservedCodes.has(code)) throw invalid();
    return {role:{code,name:text(data.name,80).trim(),purpose:text(data.purpose,300).trim(),instructions:text(data.instruction,4000),
      toolTemplate:toolTemplate(data.toolTemplate),...(data.model==='gateway-default' ? modelPolicy('inherit',null,null) : modelPolicy('fixed',data.model,null))}};
  }

  private async checkModel(policy:Pick<Role,'modelStrategy'|'model'|'reasoningLevel'>) {
    if (policy.modelStrategy!=='fixed' || !this.models) return;
    if (!(await this.models.catalog()).some(row=>row.id===policy.model &&
      (policy.reasoningLevel===null || row.reasoning_levels.includes(policy.reasoningLevel))))
      throw new AppError('role_model_unavailable');
  }

  private async create(path:readonly string[],data:Fields,worker?:WorkerWrite) {
    const requestId=text(data.requestId,36);
    if (!legacyRequestId.test(requestId)) throw invalid();
    const signature=fingerprint(path,data);
    const prior=this.priorReceipt(requestId,signature);
    if (prior) return prior;
    const input=this.createInput(path,data);
    if (input.role) await this.checkModel(input.role);
    return this.store.atomic(()=>{
      worker?.assertAuthorized();
      const replay=this.priorReceipt(requestId,signature);
      if (replay) return replay;
      let result;
      if (input.role) {
        const candidate=input.role;
        const template=this.read(path[0]!);
        if (template.roles.some(role=>role.code===candidate.code)) throw new AppError('role_code_conflict',409);
        const role:Role={...candidate,roleId:randomUUID(),key:candidate.code,name:this.clean(candidate.name),
          purpose:this.clean(candidate.purpose),instructions:this.clean(candidate.instructions)};
        template.roles.push(role);
        template.version=randomUUID();
        this.save(template);
        result=roleView(template,role);
      } else {
        const {name,description,defaultPreset}=input.template;
        const template:Template={id:randomUUID(),version:randomUUID(),name:this.clean(name),description:this.clean(description),
          builtin:false,roles:[],...(defaultPreset ? {defaultPreset} : {})};
        this.save(template);
        result=templateView(template);
      }
      this.saveReceipt(requestId,signature,result);
      return result;
    });
  }

  private async mutate(method:WriteMethod,path:readonly string[],data:Fields,worker?:WorkerWrite) {
    if (method==='POST') return this.create(path,data,worker);
    const signature=worker && fingerprint(path,data);
    const replay=worker && this.priorReceipt(worker.commandId,signature!);
    if (replay) return replay;
    const [id,,code]=path;
    const template=this.read(id!);
    const role=code && template.roles.find(entry=>entry.code===code);
    if (code && !role) throw new AppError('team_role_not_found',404);
    if (method==='DELETE') return this.store.atomic(()=>{
      if (role ? isPreset(template,role) : template.builtin) throw new AppError('builtin_protected',409);
      if (!role) {
        this.save(template,true);
        return {deleted:true,templateId:id};
      }
      if (template.configuration?.workflow?.nodes.some(node=>node.kind==='role' && node.roleId===role.roleId))
        throw new AppError('team_role_used_in_workflow',409);
      template.roles=template.roles.filter(entry=>entry.code!==code);
      template.version=randomUUID();
      this.save(template);
      return {deleted:true,templateId:id,code};
    });
    exact(data,code ? ['expectedVersion','instructions','modelStrategy','model','reasoningLevel'] : ['expectedVersion','defaultPreset']);
    const expected=text(data.expectedVersion,128);
    if (template.version!==expected) throw new AppError('team_template_version_conflict',409);
    const nextPreset=preset(data.defaultPreset);
    const policy=code ? modelPolicy(data.modelStrategy,data.model,data.reasoningLevel) : undefined;
    if (policy) await this.checkModel(policy);
    return this.store.atomic(()=>{
      worker?.assertAuthorized();
      const retry=worker && this.priorReceipt(worker.commandId,signature!);
      if (retry) return retry;
      if (this.read(id!).version!==expected) throw new AppError('team_template_version_conflict',409);
      if (role) Object.assign(role,policy,{instructions:this.clean(text(data.instructions,4000,true))});
      else {
        if (template.defaultPreset===nextPreset) {
          const result=templateView(template);
          if (worker) this.saveReceipt(worker.commandId,signature!,result);
          return result;
        }
        if (nextPreset) template.defaultPreset=nextPreset;
        else delete template.defaultPreset;
      }
      template.version=randomUUID();
      this.save(template);
      const result=templateView(template);
      if (worker) this.saveReceipt(worker.commandId,signature!,result);
      return result;
    });
  }

  listTemplates() {
    return this.store.db.prepare(`SELECT id FROM ${templatesTable} WHERE deleted=0 ORDER BY rowid`)
      .all().map(row=>templateView(this.read(String(row.id))));
  }

  templates(method:'GET'|WriteMethod,suffix:string,data:Fields={}) {
    const path=suffix.split('/').filter(Boolean);
    if (method==='GET') {
      if (path.length===1) return templateView(this.read(path[0]!));
      if (!path.length) return {templates:this.listTemplates()};
    } else if (method==='POST' ? !path.length || (path.length===2 && path[1]==='roles')
      : path.length===1 || (path.length===3 && path[1]==='roles')) return this.mutate(method,path,data);
    throw new AppError('not_found',404);
  }

  workerAction(input:Fields,worker:WorkerWrite) {
    worker.assertAuthorized();
    if (input.action==='list') {
      exact(input,['action']);
      return this.templates('GET','');
    }
    if (input.action==='create') {
      exact(input,['action','data']);
      const data=object(input.data);
      if (Object.hasOwn(data,'requestId')) throw invalid();
      return this.create([],{...data,requestId:worker.commandId},worker);
    }
    const id=text(input.templateId,64);
    if (!templateIdPattern.test(id)) throw invalid();
    if (input.action==='read') {
      exact(input,['action','templateId']);
      return this.configuration(id);
    }
    const data=object(input.data);
    if (Object.hasOwn(data,'requestId')) throw invalid();
    if (input.action==='editMember') {
      exact(input,['action','templateId','code','data']);
      const code=text(input.code,31);
      if (!roleCodePattern.test(code)) throw invalid();
      return this.mutate('PUT',[id,'roles',code],data,worker);
    }
    exact(input,['action','templateId','data']);
    if (input.action==='configure') return this.configuration(id,{...data,requestId:worker.commandId},worker);
    if (input.action==='addMember') return this.create([id,'roles'],{...data,requestId:worker.commandId},worker);
    if (input.action==='preset') return this.mutate('PUT',[id],data,worker);
    throw invalid();
  }
}
