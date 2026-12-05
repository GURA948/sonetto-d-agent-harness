import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile,realpath } from 'node:fs/promises';
import { isAbsolute,relative,resolve,sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const [request,...extra] = process.argv.slice(2);
const {MUSE_HARNESS_CHAT_URL:url,MUSE_HARNESS_MAINTENANCE_TOKEN:token} = process.env;
if (!request || extra.length || !url || !token || process.platform!=='linux' || !process.env.XDG_RUNTIME_DIR)
  throw Error('Use publish-candidate.mjs <candidate.json> in the Linux user service environment.');
const origin = new URL(url);
if (origin.protocol!=='https:' && !(origin.protocol==='http:' && ['127.0.0.1','localhost','[::1]'].includes(origin.hostname)))
  throw Error('Use HTTPS or a loopback connection for publication.');
const configPath = await realpath(request);
const {switchPlan,workspace,baseline,files,verify,issue,timeoutMs=180000} = JSON.parse(await readFile(configPath,'utf8'));
if (![switchPlan,workspace,verify].every(value=>typeof value==='string' && isAbsolute(value)) ||
    typeof baseline!=='string' || !/^[0-9a-f]{40,64}$/.test(baseline) || typeof issue!=='string' || !/^[a-z0-9][a-z0-9-]{3,63}$/.test(issue) ||
    !Array.isArray(files) || !files.length || files.some(file=>typeof file!=='string') || !Number.isSafeInteger(timeoutMs) || timeoutMs<=0)
  throw Error('The publication needs a configured candidate workspace, Git baseline, files, validator and switch plan.');
const plan = JSON.parse(await readFile(switchPlan,'utf8'));
if (plan.assistant!=='Sonetto' || typeof plan.id!=='string' || !/^[a-f0-9-]{36}$/.test(plan.id) ||
    typeof plan.retest?.source!=='string' || !/^[a-f0-9-]{36}$/.test(plan.retest.source))
  throw Error('Publication requires the Sonetto issue’s original task in the switch plan.');
const root = await realpath(workspace), validator = await realpath(verify);
for (const path of [configPath,validator,await realpath(switchPlan)]) {
  const local = relative(root,path);
  if (!local || (!isAbsolute(local) && local !== '..' && !local.startsWith('..'+sep)))
    throw Error('Keep the publication policy and validator outside the candidate workspace.');
}
const entry = fileURLToPath(new URL('./switch-worker.mjs',import.meta.url));
const workerEntry = resolve(root,'harness/chat-worker.mjs');
if (process.env.MUSE_HARNESS_PUBLISH_LOCK!==plan.id) {
  const ownEntry=fileURLToPath(import.meta.url);
  const execution=spawnSync('flock',['-n','-F',resolve(process.env.XDG_RUNTIME_DIR,'sonetto-publish-'+plan.id+'.lock'),
    process.execPath,ownEntry,configPath],{env:{...process.env,MUSE_HARNESS_PUBLISH_LOCK:plan.id},stdio:'inherit'});
  if (execution.error) throw Error('Could not lock candidate publication.');
  process.exit(execution.status??1);
}
const endpoint=new URL('/v1/harness/Sonetto/maintenance',origin);
async function status(action,fields={}) {
  const response=await fetch(endpoint,{method:'POST',redirect:'error',signal:AbortSignal.timeout(8000),
    headers:{'content-type':'application/json',authorization:'Bearer '+token},body:JSON.stringify({action,id:plan.id,...fields})});
  if (action==='status' && response.status===404) return null;
  if (!response.ok) throw Error('Publication status returned HTTP '+response.status+'.');
  return response.json();
}
function git(...args) {
  const result=spawnSync('git',['-C',root,...args],{maxBuffer:8*1024*1024,timeout:15000});
  if(result.error||result.status!==0)throw Error('Could not inspect the candidate checkout.');
  return result.stdout;
}
function candidateDigest() {
  if(git('rev-parse','HEAD').toString().trim()!==baseline)throw Error('The candidate Git baseline changed.');
  const changes=git('status','--porcelain=v1','-z','--untracked-files=all').toString().split('\0').filter(Boolean);
  if(!changes.length || changes.some(line=>![' M','M ','MM'].includes(line.slice(0,2)) || !files.includes(line.slice(3))))
    throw Error('The candidate must modify only the configured files.');
  return createHash('sha256').update(git('diff','--binary','HEAD','--',...files)).digest('hex');
}
function verifyServices() {
  if (!Array.isArray(plan.candidate) || !plan.candidate.length || plan.candidate.some(unit=>typeof unit!=='string'||!/^[a-zA-Z0-9_.@-]+\.service$/.test(unit)))
    throw Error('The switch plan requires configured candidate services.');
  for (const unit of plan.candidate) {
    const control=spawnSync('systemctl',['--user','show','--property=ExecStart','--value',unit],{encoding:'utf8',timeout:15000});
    const command=control.stdout?.split('argv[]=')[1]?.split(' ;')[0];
    if (control.error || control.status!==0 || !command?.split(/\s+/).includes(workerEntry))
      throw Error('Candidate service does not start the verified checkout: '+unit);
  }
}
const existing=await status('status');
if(existing?.state==='released') {
  console.log(JSON.stringify({id:plan.id,status:'released',retest:existing.retest}));
} else {
  if(existing?.state==='cancelled')throw Error('This publication plan was already cancelled.');
  const deadline=Date.now()+timeoutMs;
  let job;
  while(Date.now()<deadline){
    const record=await status('candidate',{issue,source:plan.retest.source});
    if(record.status==='completed'||record.status==='verify_edit'){job=record.job;break;}
    if(['failed','cancelled','interrupted'].includes(record.status))throw Error('The maintenance candidate did not complete.');
    await delay(750);
  }
  if(!job)throw Error('Timed out waiting for the maintenance candidate.');
  const content=candidateDigest();
  const verificationEnv=Object.fromEntries(['PATH','LANG','LC_ALL','TZ','TMPDIR'].flatMap(key=>process.env[key]===undefined?[]:[[key,process.env[key]]]));
  const verified=spawnSync(process.execPath,[validator,root],{env:verificationEnv,stdio:'inherit',timeout:120000});
  if(verified.error||verified.status!==0)throw Error('The candidate did not pass its configured validation.');
  if(candidateDigest()!==content)throw Error('The candidate changed during verification.');
  verifyServices();
  const switched=spawnSync(process.execPath,[entry,switchPlan],{stdio:'inherit'});
  if(switched.error||switched.status!==0)throw Error('Candidate switch failed. The switch driver retains the recovery result.');
  const released=await status('status');
  if(released?.state!=='released')throw Error('The coordinator did not record a successful switch.');
  console.log(JSON.stringify({id:plan.id,status:'released',job,content,retest:released.retest}));
}
