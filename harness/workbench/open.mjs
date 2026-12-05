import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile, realpath, readdir } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const [settings] = process.argv.slice(2);
if(!settings) throw Error('Pass the local workbench settings JSON path.');
const {electron,app,workspace,profile,origin,project,model,projectPicker,nativeWorkspace}=JSON.parse(await readFile(settings,'utf8'));
const endpoint=new URL(origin);
if(endpoint.origin!==origin || endpoint.hostname!=='127.0.0.1' || endpoint.protocol!=='http:') throw Error('Expected local chat origin.');
async function pairingToken(){
  if(process.env.SONETTO_WORKBENCH_PAIRING_TOKEN) return process.env.SONETTO_WORKBENCH_PAIRING_TOKEN;
  const envFile=process.env.SONETTO_BACKEND_ENV;
  if(!envFile) return '';
  try {
    const line=(await readFile(envFile,'utf8')).split(/\r?\n/).find(item=>item.startsWith('MUSE_PAIRING_TOKEN='));
    return line?line.slice('MUSE_PAIRING_TOKEN='.length).trim():'';
  } catch { return ''; }
}
async function localSession(){
  let names=[];
  try { names=await readdir(profile); } catch { return null; }
  for(const name of names){
    try {
      const binding=JSON.parse(await readFile(join(profile,name,'project.json'),'utf8'));
      if(binding.project===project && binding.origin===origin && binding.session===name) return name;
    } catch { /* 没有本机绑定 */ }
  }
  return null;
}
const token=await pairingToken();
// app-server 运行时位于输出目录的 app-server/，自身反推的仓库根会落在 artifacts/ 下；
// 这里把后端执行器根与网关环境显式传给窗口进程，重建产物不再依赖 artifacts 里的原地编辑。
const repoRoot=resolve(fileURLToPath(new URL('../../..',import.meta.url)));
const harnessEnv={
  SONETTO_HARNESS_ROOT:process.env.SONETTO_HARNESS_ROOT ?? join(repoRoot,'windows','vertin-backend-20261124'),
  SONETTO_HARNESS_ENV_FILE:process.env.SONETTO_HARNESS_ENV_FILE ?? join(repoRoot,'artifacts','vertin-workbench-v1','gateway.env'),
};
let session;
try {
  if(!token) throw Error('pairing token unavailable');
  const response=await fetch(new URL('/v1/sessions',endpoint),{redirect:'error',signal:AbortSignal.timeout(8000),
    headers:{authorization:'Bearer '+token}});
  if(!response.ok) throw Error('Project service returned '+response.status);
  const matches=(await response.json()).sessions.filter(s=>s.title==='Vertin · '+project && !s.archived && !s.sourceSessionId && !s.projectTask);
  if(matches.length!==1) throw Error('Expected one active Vertin chat for '+project);
  session=matches[0].id;
} catch(error) {
  session=await localSession();
  if(!session) throw Error('Project service unavailable and no local Vertin binding for '+project+' ('+error.message+')');
  console.error(JSON.stringify({continued:'local-binding',project}));
}
const home=resolve(profile,session), dir=async(name)=>{
  const path=join(home,name); await mkdir(path,{recursive:true}); return path;
};
await dir('.');
const binding=join(home,'project.json'),secret=join(home,'credential-secret');
const canonicalWorkspace=await realpath(workspace);
await writeFile(binding,JSON.stringify({origin,session,project,model,workspace:canonicalWorkspace}));
try {await writeFile(secret,randomBytes(32).toString('hex'),{flag:'wx'});} catch(e){if(e.code!=='EEXIST') throw e;}
const env={...process.env,HOME:home,USERPROFILE:home,APPDATA:await dir('roaming'),LOCALAPPDATA:await dir('local'),
  TEMP:await dir('tmp'),TMP:await dir('tmp'),NODE_ENV:'production',SONETTO_WORKBENCH_BINDING:binding,SONETTO_FUSED_PROJECT:binding,
  SONETTO_AGENT_PRESET_FILE:join(home,'agent-preset.json'),
  ZCODE_DESKTOP_APPLICATION_NAME:'Sonetto Workbench',ZCODE_DESKTOP_HOME_DIR:home,ZCODE_DATA_BASE_DIR:home,ZCODE_HOME:home,
  ZCODE_STORAGE_DIR:await dir('.zcode/cli'),ZCODE_SESSION_DB_PATH:join(await dir('.zcode/cli/db'),'db.sqlite'),
  ZCODE_DESKTOP_USER_DATA_DIR:await dir('electron'),ZCODE_DESKTOP_SESSION_DATA_DIR:await dir('browser-session'),
  ZCODE_DESKTOP_USE_ELECTRON_DEFAULT_USER_DATA:'0',ZCODE_CREDENTIAL_SECRET_FILE:secret,ZCODE_DISABLE_FIXED_REMOTE_DEBUGGING_PORT:'1',
  ZCODE_MODEL_TELEMETRY_ENABLED:'false',ZCODE_E2E_RUNTIME_LOG_DIR:await dir('logs'),
  ...harnessEnv,
  ...(token?{SONETTO_WORKBENCH_PAIRING_TOKEN:token}:{})};
// 受管窗口（显式 SONETTO_FUSED_STDIO=1）打开与 binding 相同的 canonical 工作区：原生
// transport 的 session/list 与订阅按该 workspace key 对齐；未开启时沿用既有启动路径。
const args=[resolve(app),'--open-workspace',process.env.SONETTO_FUSED_STDIO==='1'?canonicalWorkspace:await realpath(nativeWorkspace ?? workspace)];
if(projectPicker) Object.assign(env,{SONETTO_FUSED_PICKER:await realpath(projectPicker),
  SONETTO_FUSED_WORKSPACE:await realpath(workspace),SONETTO_FUSED_NODE:process.execPath,
  SONETTO_FUSED_PROVISION:fileURLToPath(new URL('./project-provision.mjs',import.meta.url)),
  SONETTO_FUSED_USER_DIRS:JSON.stringify(Object.fromEntries(['HOME','USERPROFILE','APPDATA','LOCALAPPDATA','TEMP','TMP']
    .map(name=>[name,process.env[name]??null])))});
if(process.env.SONETTO_INSPECT_PORT) args.push('--remote-debugging-address=127.0.0.1','--remote-debugging-port='+Number(process.env.SONETTO_INSPECT_PORT));
const child=spawn(electron,args,{cwd:home,env,detached:true,
  stdio:process.env.SONETTO_OPEN_STDIO==='inherit'?'inherit':'ignore',windowsHide:false});
await new Promise((ok,fail)=>{child.once('spawn',ok);child.once('error',fail)});
child.unref();
console.log(JSON.stringify({pid:child.pid,session,profile:home}));
