import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AppError } from './errors.js';
import type { StateStore } from './state.js';

const id = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const bundle = /^(?:@[a-z0-9][a-z0-9._-]{0,49}\/)?[a-z0-9][a-z0-9._-]{0,99}$/;
const version = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const revision = /^[0-9a-f]{64}$/;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const helper = fileURLToPath(new URL('../harness/runtime/managed-market-host.mjs',import.meta.url));
const unavailable = () => new AppError('market_runtime_unavailable',503);
const samePath = (a:string,b:string) => a.toLowerCase()===b.toLowerCase();
const matches = (value:unknown, pattern:RegExp):value is string => typeof value==='string' && pattern.test(value);
const loopbackBypass = ['127.0.0.1','localhost','[::1]','::1'];

function proxyUrl(raw:string|undefined) {
  if (!raw?.trim()) return;
  try {
    const proxy=new URL(raw.trim());
    if ((proxy.protocol==='http:' || proxy.protocol==='https:') && proxy.hostname &&
        proxy.pathname==='/' && !proxy.search && !proxy.hash) return proxy.href;
  } catch { /* Only report the fixed market runtime error. */ }
  throw unavailable();
}

function marketProxyEnvironment(env:NodeJS.ProcessEnv) {
  const HTTP_PROXY=proxyUrl(env.SONETTO_DSH_MARKET_HTTP_PROXY);
  const HTTPS_PROXY=proxyUrl(env.SONETTO_DSH_MARKET_HTTPS_PROXY);
  if (!HTTP_PROXY && !HTTPS_PROXY) return;
  const bypass=(env.SONETTO_DSH_MARKET_NO_PROXY??'').split(',').map(host=>host.trim()).filter(Boolean);
  return {HTTP_PROXY,HTTPS_PROXY,NO_PROXY:[...new Set([...loopbackBypass,...bypass])].join(',')};
}

type Change = {profileId:string;inventoryRevision:string;operationId:string;version:string}&(
  {action:'install';sourceId:string;entryId:string}|{action:'remove';bundleId:string});
type Operation = 'capabilities'|'overview'|'entry'|'change'|'receipt';
type Authority = {hostId:string;profileId:string;root:string;file:string;configDigest:string};
type Saved = {intent:string;result:string|null};

function checkKeys(input:Record<string,unknown>, fields:string[]) {
  if (Object.keys(input).some(key=>!fields.includes(key))) throw new AppError('market_invalid_params');
}

function change(input:Record<string,unknown>, profileId:string):Change {
  const { action,inventoryRevision,operationId,version:value,sourceId,entryId,bundleId }=input;
  if (!matches(inventoryRevision,revision) || !matches(operationId,uuid) || !matches(value,version))
    throw new AppError('market_invalid_params');
  const common={profileId,inventoryRevision,operationId,version:value};
  const keys=['profileId','inventoryRevision','operationId','version','action'];
  if (action==='install' && matches(sourceId,id) && matches(entryId,bundle)) {
    checkKeys(input,[...keys,'sourceId','entryId']);
    return {...common,action,sourceId,entryId};
  }
  if (action==='remove' && matches(bundleId,bundle)) {
    checkKeys(input,[...keys,'bundleId']);
    return {...common,action,bundleId};
  }
  throw new AppError('market_invalid_params');
}

export class ManagedPluginMarket {
  private readonly pending = new Set<string>();

  constructor(private readonly store:StateStore, private readonly dataDir:string) {
    store.db.exec(`CREATE TABLE IF NOT EXISTS managed_plugin_market_operations (
      owner TEXT NOT NULL, profileId TEXT NOT NULL, operationId TEXT NOT NULL,
      intent TEXT NOT NULL, result TEXT, PRIMARY KEY(owner,profileId,operationId))`);
  }

  private async authority():Promise<Authority> {
    const file=process.env.SONETTO_DSH_MARKET_CONFIG;
    if (process.platform!=='win32' || process.version!=='v24.14.0' || !file || !isAbsolute(file)) throw unavailable();
    const root=join(dirname(await realpath(this.dataDir)),'dsh-market');
    const stat=await lstat(file);
    if (!stat.isFile() || stat.size>128*1024 || !samePath(dirname(resolve(file)),dirname(root))) throw unavailable();
    const bytes=await readFile(file);
    const config=JSON.parse(bytes.toString()) as Record<string,unknown>;
    if (config.version!==1 || !matches(config.hostId,/^[A-Za-z0-9_-]{16,128}$/) || typeof config.profileRoot!=='string' ||
        !samePath(resolve(config.profileRoot),root)) throw unavailable();
    const profileId=createHash('sha256').update(JSON.stringify([config.hostId,root.toLowerCase()])).digest('hex');
    return {hostId:config.hostId,profileId,root,file,configDigest:createHash('sha256').update(bytes).digest('hex')};
  }

  async workerProfile(project:unknown) {
    if (typeof project!=='string' || !project.startsWith('windows-')) return;
    try {
      const authority=await this.authority();
      const row=this.store.db.prepare('SELECT hostId FROM harness_windows_projects WHERE project=?').get(project);
      if (row?.hostId===authority.hostId) return authority.profileId;
    } catch { /* Without a trusted market configuration, retain the ordinary runtime. */ }
  }

  async request(owner:string, session:string, op:Operation, input:Record<string,unknown>) {
    const authority=await this.authority().catch(()=>{ throw unavailable(); });
    const row=this.store.db.prepare('SELECT hostId FROM harness_windows_projects WHERE rootSessionId=? AND owner=?').get(session,owner);
    if (row?.hostId!==authority.hostId) throw new AppError('market_project_unavailable',404);
    if (op==='capabilities') {
      const probe=await this.invoke(authority,{kind:'probe'});
      if (probe.profileId!==authority.profileId) throw unavailable();
      return {version:1,profileId:authority.profileId};
    }
    if ((op!=='overview' || input.profileId!==undefined) && input.profileId!==authority.profileId)
      throw new AppError('market_authority_changed',409);
    if (op==='receipt') {
      checkKeys(input,['profileId','operationId']);
      if (!matches(input.operationId,uuid)) throw new AppError('market_invalid_params');
      return this.receipt(owner,authority,input.operationId);
    }
    if (op==='overview') {
      checkKeys(input,['profileId','sourceId','query','page']);
      if (input.sourceId!==undefined && !matches(input.sourceId,id) ||
          input.query!==undefined && (typeof input.query!=='string' || input.query.length>100) ||
          input.page!==undefined && (typeof input.page!=='number' || !Number.isSafeInteger(input.page) || input.page<0 || input.page>99))
        throw new AppError('market_invalid_params');
      return this.invoke(authority,{...input,kind:op});
    }
    if (op==='entry') {
      checkKeys(input,['profileId','sourceId','entryId']);
      if (!matches(input.sourceId,id) || !matches(input.entryId,bundle)) throw new AppError('market_invalid_params');
      return this.invoke(authority,{...input,kind:op});
    }
    const action=change(input,authority.profileId);
    const intent=JSON.stringify({...action,kind:op});
    const prior=this.saved(owner,authority.profileId,action.operationId);
    if (prior) {
      if (prior.intent!==intent) throw new AppError('market_operation_conflict',409);
      return this.receipt(owner,authority,action.operationId);
    }
    this.store.db.prepare('INSERT INTO managed_plugin_market_operations(owner,profileId,operationId,intent) VALUES(?,?,?,?)')
      .run(owner,authority.profileId,action.operationId,intent);
    this.pending.add(action.operationId);
    try {
      const result=await this.invoke(authority,{...action,kind:op});
      if (result.operationId!==action.operationId || !['applied','rejected','unknown'].includes(String(result.status)))
        throw unavailable();
      if (result.status!=='unknown') this.store.db.prepare(`UPDATE managed_plugin_market_operations SET result=?
        WHERE owner=? AND profileId=? AND operationId=?`).run(JSON.stringify(result),owner,authority.profileId,action.operationId);
      return {...result,profileId:authority.profileId,intent:action};
    } catch {
      return {version:1,profileId:authority.profileId,operationId:action.operationId,status:'unknown',intent:action};
    } finally { this.pending.delete(action.operationId); }
  }

  private saved(owner:string,profileId:string,operationId:string) {
    return this.store.db.prepare('SELECT intent,result FROM managed_plugin_market_operations WHERE owner=? AND profileId=? AND operationId=?')
      .get(owner,profileId,operationId) as Saved|undefined;
  }

  private async receipt(owner:string,authority:Authority,operationId:string) {
    const {profileId,root}=authority;
    const row=this.saved(owner,profileId,operationId);
    const identity={version:1,profileId,operationId};
    if (!row) return {...identity,status:'unknown'};
    const intent=JSON.parse(row.intent) as Change & {kind?:string};
    delete intent.kind;
    if (row.result) return {...JSON.parse(row.result),...identity,intent};
    if (this.pending.has(operationId)) return {...identity,status:'running',intent};
    // The helper records definitive physical success before clearing its mutation journal.
    // Read only. A crash without that record cannot cause a second package-manager invocation.
    try {
      const file=join(root,'receipts',operationId+'.json');
      const local=JSON.parse(await readFile(file,'utf8')) as {input:unknown;result:{status:string;operationId:string}};
      if (JSON.stringify(local.input)===row.intent && local.result.status==='applied' && local.result.operationId===operationId)
        return {...local.result,...identity,intent};
    } catch { /* No complete local proof. */ }
    return {...identity,status:'unknown',intent};
  }

  private async invoke(authority:Authority,input:Record<string,unknown>):Promise<Record<string,unknown>> {
    const {SystemRoot}=process.env;
    if (!SystemRoot || !isAbsolute(SystemRoot)) throw unavailable();
    const home=join(authority.root,'management'), tmp=join(home,'tmp');
    await mkdir(tmp,{recursive:true});
    if (!samePath(await realpath(tmp),tmp)) throw unavailable();
    const proxy=marketProxyEnvironment(process.env);
    const child=spawn(process.execPath,proxy ? ['--use-env-proxy',helper] : [helper],{cwd:home,windowsHide:true,stdio:['ignore','ignore','ignore','ipc'],
      env:{SystemRoot,WINDIR:SystemRoot,ComSpec:join(SystemRoot,'System32','cmd.exe'),PATHEXT:'.COM;.EXE;.BAT;.CMD',
        PATH:[dirname(process.execPath),join(SystemRoot,'System32')].join(';'),HOME:home,USERPROFILE:home,DSH_HOME:home,
        APPDATA:join(home,'appdata'),LOCALAPPDATA:join(home,'localappdata'),TEMP:tmp,TMP:tmp,TMPDIR:tmp,
        DSH_TELEMETRY_DISABLED:'1',CI:'true',NO_COLOR:'1',SONETTO_DSH_MARKET_CONFIG:authority.file,
        SONETTO_DSH_MARKET_EXPECTED_ROOT:authority.root,SONETTO_DSH_MARKET_CONFIG_SHA256:authority.configDigest,...proxy}});
    const result=await new Promise<Record<string,unknown>>((ok,fail)=>{
      let message:Record<string,unknown>|undefined;
      child.once('message',value=>{ if (value && typeof value==='object' && !Array.isArray(value)) message=value as Record<string,unknown>; });
      child.once('error',()=>fail(unavailable()));
      child.once('close',code=>{ if (code===0 && message) ok(message); else fail(unavailable()); });
      child.send({...input,profileId:authority.profileId},error=>{ if(error) fail(unavailable()); });
    });
    if (typeof result.error==='string') throw new AppError(result.error,
      result.error.endsWith('_not_found') ? 404 : 503);
    return result;
  }
}
