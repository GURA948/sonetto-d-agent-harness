import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { link, mkdir, readFile, realpath, stat, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import { ConversationService } from '../dist/conversation.js';
import { createLogger } from '../dist/logger.js';
import { placementFingerprint } from '../dist/project-worktree-fork.js';
import { makeArchive, verifyArchive } from '../dist/safe-archive.js';
import { apiHandler } from '../dist/server.js';
import { StateStore } from '../dist/state.js';
import { fixture, rawRequest, request } from './helpers.mjs';
import { apply as registerProjectTools } from '../harness/tools.mjs';
import { verifyManagedWorktree } from '../harness/runtime/managed-worktree-worker.mjs';

const pair='p'.repeat(43), vertin='v'.repeat(43);
const owner={authorization:'Bearer '+pair};
const registered={...owner,'x-sonetto-worker-authorization':'Bearer '+vertin};
const digest=value=>createHash('sha256').update(value).digest('hex');

test('B1 reserves and commits one original worktree fork across independent H handlers and v19 restores only its location marker',async t=>{
  const {config,store,cleanup}=await fixture(t,{MUSE_PAIRING_TOKEN:pair});
  const open=(database=store)=>{
    const settings={MUSE_HARNESS_PROJECT:'B1 fixture',MUSE_HARNESS_SONETTO_TOKEN:'s'.repeat(43),MUSE_HARNESS_VERTIN_TOKEN:vertin};
    const before=Object.fromEntries(Object.keys(settings).map(key=>[key,process.env[key]]));
    Object.assign(process.env,settings);
    try {
      const chat=new ConversationService(database,{async close(){}},createLogger());
      cleanup(()=>chat.close());
      const handler=apiHandler({...config,dataDir:database.dataDir},chat);
      return Object.assign((path,verb='GET',body,auth=owner)=>request(handler,verb,path,body,auth),{handler,
        download:(id,version)=>rawRequest(handler,'GET','/v1/archives/'+id+'/download?version='+version,undefined,owner),
      });
    } finally {
      for (const [key,value] of Object.entries(before)) {
        if (value===undefined) delete process.env[key]; else process.env[key]=value;
      }
    }
  };
  const api=open();
  const hostId=randomUUID(),rootAffinity=digest('root worker'),rootDirectory=digest('root directory');
  const registrationPath='/v1/workbench/windows-projects/v1';
  const registrationInput={
    requestId:randomUUID(),hostId,directoryKey:rootDirectory,workspaceAffinity:rootAffinity,title:'B1 fixture',
  };
  const registration=await api(registrationPath,'POST',registrationInput,registered);
  assert.equal(registration.status,200,JSON.stringify(registration.body));
  const {project,rootSessionId:root}=registration.body;
  const scope='?project='+project, taskPath='/v1/sessions/'+root+'/workbench/tasks';
  const rootWorker=randomUUID();
  const claim=(api,extra={})=>api('/v1/harness/Vertin/claim','POST',{project,worker:rootWorker,affinity:rootAffinity,...extra},
    {authorization:'Bearer '+vertin});
  assert.equal((await claim(api)).status,200);
  const task=(await api(taskPath+scope,'POST',{requestId:randomUUID(),modelVersion:'1',fingerprint:digest('source task')})).body.session;
  const submit=(api,session,message,extra={})=>api('/v1/sessions/'+session+'/messages','POST',{requestId:randomUUID(),message},{...owner,...extra});
  const anchor=await submit(api,task,'A completed source in the original directory');
  assert.equal(anchor.status,202,JSON.stringify(anchor.body));
  assert.equal((await claim(api)).body.job.id,anchor.body.id);
  const complete=await api('/v1/harness/Vertin/'+anchor.body.id,'POST',{
    kind:'completed',worker:rootWorker,seq:1,text:'Preserved source',modelText:'Preserved source',
  },{authorization:'Bearer '+vertin});
  assert.equal(complete.status,200,JSON.stringify(complete.body));

  const turnId=anchor.body.id, requestId=randomUUID(), legacy=taskPath+'/forks/'+task+'/'+requestId;
  const route=legacy+'/worktree/v1'+scope;
  assert.equal((await api(route,'GET',undefined,{})).status,404);
  assert.equal((await api(route+'&project='+project)).status,400);
  assert.deepEqual((await api(route)).body,{receipt:null});
  assert.equal((await api(route,'POST',{action:'prepare',turnId,cwd:'.'})).status,400);
  const prepared=(await api(route,'POST',{action:'prepare',turnId})).body.receipt;
  assert.equal(prepared.status,'prepared');
  assert.equal(prepared.requestId,requestId);
  assert.equal(store.db.prepare('SELECT 1 FROM sessions WHERE id=?').get(prepared.childSessionId),undefined);
  assert.equal((await api(legacy+scope,'POST',{turnId})).status,409);
  assert.equal((await api(taskPath+'/forks/'+root+'/'+requestId+'/worktree/v1'+scope)).status,409);
  assert.equal((await api(route,'POST',{action:'prepare',turnId:randomUUID()})).status,409);

  const second=new StateStore(config.dataDir);
  cleanup(()=>second.close());
  const cold=open(second);
  assert.deepEqual((await cold(route)).body,{receipt:prepared});
  const repository=await mkdir(join(config.dataDir,'b1-original'),{recursive:true});
  const tree=join(config.dataDir,'b1-created');
  const workerState=await realpath(await mkdir(join(config.dataDir,'b1-worker'),{recursive:true}));
  const gitEnv={...process.env,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:join(config.dataDir,'b1-git.config')};
  const git=async(...args)=>(await promisify(execFile)('git',args,{cwd:repository,env:gitEnv,windowsHide:true})).stdout.trim();
  await git('init','-q');
  await mkdir(join(repository,'app'));
  await writeFile(join(repository,'app','parent.txt'),'parent only\n');
  await git('add','.'); await git('-c','user.name=B1 fixture','-c','user.email=b1@example.invalid','commit','-qm','B1 fixture seed');
  const head=await git('rev-parse','HEAD');
  await git('worktree','add','--detach',tree,head);
  const workspace=await realpath(join(tree,'app')), worktreeRoot=await realpath(tree);
  const dirEntry=await stat(workspace,{bigint:true});
  const proof=randomBytes(32);
  const placement={action:'commit',turnId,childSessionId:prepared.childSessionId,executionScopeId:prepared.executionScopeId,
    hostId,directoryKey:digest(JSON.stringify([workspace.toLowerCase(),String(dirEntry.dev),String(dirEntry.ino)])),
    workspaceAffinity:digest(JSON.stringify([hostname(),workerState,workspace])),
    repositoryDigest:digest((await realpath(join(repository,'.git'))).toLowerCase()),head,workerProofDigest:digest(proof)};
  assert.equal((await cold(route,'POST',placement)).status,403);
  assert.equal((await cold(route,'POST',{...placement,hostId:randomUUID()},registered)).status,409);
  assert.equal((await cold(route,'POST',{...placement,workspaceAffinity:rootAffinity},registered)).status,409);
  const committed={...prepared,status:'committed'};
  const [first,secondCommit]=await Promise.all([
    api(route,'POST',placement,registered),cold(route,'POST',placement,registered),
  ]);
  for (const result of [first,secondCommit]) assert.deepEqual(result,{status:200,body:{receipt:committed}});
  assert.deepEqual((await cold(route)).body,{receipt:committed});
  assert.equal((await cold(route,'POST',{...placement,head:'b'.repeat(40)},registered)).status,409);
  const registerChild=(directoryKey,workspaceAffinity)=>cold(registrationPath,'POST',{
    requestId:randomUUID(),hostId,directoryKey,workspaceAffinity,title:'Second project in the child checkout',
  },registered);
  assert.deepEqual(await registerChild(placement.directoryKey,placement.workspaceAffinity),
    {status:409,body:{error:'windows_project_binding_conflict'}});
  assert.equal((await registerChild(placement.directoryKey,digest('different worker state'))).status,409);
  assert.equal((await registerChild(digest('different directory key'),placement.workspaceAffinity)).status,409);
  assert.equal(second.db.prepare('SELECT count(*) AS n FROM harness_windows_projects').get().n,1);
  assert.deepEqual(await cold(registrationPath,'POST',registrationInput,registered),registration);
  assert.deepEqual((await cold(route)).body,{receipt:committed});
  assert.equal(second.db.prepare('SELECT count(*) AS n FROM harness_workbench_forks').get().n,1);
  const child=prepared.childSessionId;
  const inherited=(await cold('/v1/sessions/'+child+'/workbench')).body.turns[0];
  assert.deepEqual([inherited.id,inherited.modelText,inherited.owned],[turnId,'Preserved source',0]);
  const entry=(await cold(taskPath+scope+'&view=index')).body.index.find(row=>row.id===child);
  assert.deepEqual(entry.worktreePlacement,{version:1,executionScopeId:prepared.executionScopeId,state:'waiting_worker'});
  assert.equal((await submit(cold,child,'An old client must not silently use the parent')).status,409);
  assert.equal((await claim(cold,{affinity:placement.workspaceAffinity})).status,403);
  const descriptor={...placement,worktreeRoot};
  await verifyManagedWorktree(workspace,descriptor);
  await assert.rejects(verifyManagedWorktree(await realpath(join(repository,'app')),descriptor));
  const ownScope={version:1,executionScopeId:prepared.executionScopeId,proof:proof.toString('base64url')};
  const childWorker=randomUUID(), event=(id,body)=>cold('/v1/harness/Vertin/'+id,'POST',body,{authorization:'Bearer '+vertin});
  const scopedClaim=(overrides={})=>claim(cold,{worker:childWorker,affinity:placement.workspaceAffinity,managedWorktree:ownScope,...overrides});
  assert.equal((await scopedClaim({managedWorktree:{...ownScope,proof:randomBytes(32).toString('base64url')}})).status,403);
  assert.equal((await scopedClaim({affinity:rootAffinity})).status,403);
  assert.deepEqual((await scopedClaim()).body,{job:null});
  const input=await submit(cold,child,'Write in the specific checkout',{'x-sonetto-worktree-scope':ownScope.executionScopeId});
  assert.equal(input.status,202,JSON.stringify(input.body));
  assert.deepEqual((await claim(cold)).body,{job:null});
  const applied=(await scopedClaim()).body.job;
  assert.equal(applied.id,input.body.id);
  assert.equal(applied.executionScopeId,ownScope.executionScopeId);
  assert.equal(applied.context.session,child);
  assert.match(applied.history[0].reply,/Preserved source/);
  const parentJob=await submit(cold,task,'The independent original task can continue');
  assert.equal(parentJob.status,202,JSON.stringify(parentJob.body));
  assert.equal((await claim(cold)).body.job.id,parentJob.body.id);
  assert.equal((await scopedClaim()).body.job.id,applied.id);
  assert.equal((await event(applied.id,{worker:childWorker,kind:'heartbeat'})).status,403);
  assert.equal((await event(parentJob.body.id,{worker:rootWorker,kind:'heartbeat',managedWorktree:ownScope})).status,403);

  const tools=new Map(), handlers=new Map();
  registerProjectTools({on:(name,callback)=>handlers.set(name,callback),tools:{register:tool=>tools.set(tool.name,tool)}},
    {workspace,filePath:workspace,boundedWorktree:descriptor,editable:true,trace:join(config.dataDir,'child-tools.jsonl')});
  let allowed;
  const agent={session:{id:randomUUID(),header:{}},options:{},ctx:{tools:{restrict:choice=>{allowed=choice.allow;}}}};
  handlers.get('agent/created')({agent});
  assert.deepEqual(allowed,['read_project_lines','list_project_files','edit_project_text','create_project_file']);
  // 普通命令审批不产生：子工位 allowlist 恰为 list/read/edit/create，命令/委派/市场插件/嵌套分叉均不在其中。
  assert.equal(allowed.length,4);
  assert.deepEqual(new Set(allowed),new Set(['read_project_lines','list_project_files','edit_project_text','create_project_file']));
  for (const forbidden of ['run_project_test','muse_command','request_approval','delegate','market_plugin'])
    assert.equal(allowed.includes(forbidden),false,forbidden+' must not be in the scoped allowlist');
  assert.equal(tools.has('run_project_test'),false);
  const create=path=>tools.get('create_project_file').execute({path,text:'B1 child only'},{agent,signal:t.signal});
  await assert.rejects(create(join(repository,'app','escape.txt')));
  await assert.rejects(create('../escape.txt'));
  await assert.rejects(create('.git'));
  await symlink(join(repository,'app'),join(workspace,'outside'),'junction');
  await assert.rejects(create('outside/escape.txt'));
  await link(join(repository,'app','parent.txt'),join(workspace,'linked.txt'));
  await assert.rejects(tools.get('read_project_lines').execute({path:'linked.txt'},{agent,signal:t.signal}));
  await create('child-only.txt');
  assert.equal(await readFile(join(workspace,'child-only.txt'),'utf8'),'B1 child only');
  await assert.rejects(readFile(join(repository,'app','child-only.txt')));
  assert.equal(await readFile(join(repository,'app','parent.txt'),'utf8'),'parent only\n');
  assert.equal(await git('status','--porcelain=v2'),'');
  assert.equal((await event(applied.id,{worker:childWorker,kind:'completed',seq:1,text:'done',managedWorktree:ownScope})).status,200);
  assert.equal((await event(parentJob.body.id,{worker:rootWorker,kind:'completed',seq:1,text:'Parent continued'})).status,200);

  const localServer=async handler=>{
    const server=createServer(handler);
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    t.after(()=>new Promise(resolve=>{server.closeAllConnections();server.close(resolve);}));
    return 'http://127.0.0.1:'+server.address().port;
  };
  const routeOrigin=await localServer(cold.handler);
  const publishedTools=[];
  const model=await localServer(async(req,res)=>{
    if (req.url!=='/v1/chat/completions') return res.writeHead(404).end();
    const wire=JSON.parse(Buffer.concat(await Array.fromAsync(req)));
    const answered=wire.messages.some(message=>message.role==='tool');
    publishedTools.push(wire.tools.map(item=>item.function.name).sort());
    const delta=answered ? {role:'assistant',content:'The scoped file is ready.'} :
      {role:'assistant',tool_calls:[{index:0,id:'b1-child-sdk-write',type:'function',
        function:{name:'create_project_file',arguments:JSON.stringify({path:'actual-sdk.txt',text:'Real child SDK\n'})}}]};
    const frame=(delta,finish_reason)=>'data: '+JSON.stringify({id:'b1-local-fixture',object:'chat.completion.chunk',
      created:1,model:wire.model,choices:[{index:0,delta,finish_reason}]})+'\n\n';
    res.writeHead(200,{'content-type':'text/event-stream'}).end(frame(delta,null)+frame({},answered?'stop':'tool_calls')+'data: [DONE]\n\n');
  });
  const nativeInput=await submit(cold,child,'Use the real scoped tool.',{'x-sonetto-worktree-scope':ownScope.executionScopeId});
  assert.equal(nativeInput.status,202,JSON.stringify(nativeInput.body));
  const environment=Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^(MUSE_|SONETTO_|DEEPSEEK_API_KEY$|NODE_OPTIONS$)/i.test(key)));
  const running=promisify(execFile)(process.execPath,['harness/chat-worker.mjs','Vertin',workspace,'--once','--edit'],{
    timeout:30000,env:{...environment,MUSE_HARNESS_PROJECT:project,MUSE_HARNESS_CHAT_URL:routeOrigin,
      MUSE_HARNESS_WORKER_TOKEN:vertin,MUSE_HARNESS_SESSION_ROOT:workerState,MUSE_LLM_API_KEY:'fixture',
      MUSE_LLM_MODEL:'deepseek-v4.1-flash',MUSE_LLM_BASE_URL:model,TEMP:store.dataDir,TMP:store.dataDir,
      SONETTO_WINDOWS_WORKTREE_SCOPE:JSON.stringify({...ownScope,directoryKey:placement.directoryKey,
        worktreeRoot,repositoryDigest:placement.repositoryDigest})},
  });
  t.after(()=>running.child.kill());
  assert.match((await running).stdout,/"status":"completed"/);
  assert.equal(publishedTools.length,2);
  assert.deepEqual(publishedTools[0],['create_project_file','edit_project_text','list_project_files','read_project_lines']);
  assert.equal(await readFile(join(workspace,'actual-sdk.txt'),'utf8'),'Real child SDK\n');
  await assert.rejects(readFile(join(repository,'app','actual-sdk.txt')));
  assert.equal(second.turn(nativeInput.body.id).status,'completed');

  const backups=await cold('/v1/backups','POST',{});
  assert.equal(backups.status,201,JSON.stringify(backups.body));
  const {id,version}=backups.body;
  // Reuse the API's authenticated archive disclosure.
  const downloaded=await cold.download(id,version);
  assert.equal(downloaded.status,200);
  const bytes=downloaded.bytes;
  const packed=verifyArchive(bytes,'backup');
  const snapshot=JSON.parse(packed.files['data/state.json']);
  assert.equal(snapshot.schemaVersion,19);
  assert.deepEqual(snapshot.tables.harness_worktree_sessions,[{sessionId:child,rootSessionId:root,
    executionScopeId:prepared.executionScopeId,origin:1}]);
  assert(!JSON.stringify(snapshot).includes(placement.workerProofDigest));
  assert.equal(snapshot.tables.harness_worktree_fork_intents,undefined);
  const restore=bytes=>cold('/v1/restores','POST',{archiveBase64:Buffer.from(bytes).toString('base64'),decision:'restore_isolated'});
  const invalid={...snapshot,tables:{...snapshot.tables,harness_worktree_sessions:[
    {...snapshot.tables.harness_worktree_sessions[0],rootSessionId:randomUUID()},
  ]}};
  const {'manifest.json':_manifest,...files}=packed.files;
  assert.equal((await restore(makeArchive('backup',{...files,'data/state.json':Buffer.from(JSON.stringify(invalid))},packed.manifest.details,Date.now()))).status,400);
  const restored=await restore(bytes);
  assert.equal(restored.status,201,JSON.stringify(restored.body));
  const restoredStore=new StateStore(join(config.dataDir,restored.body.directory));
  cleanup(()=>restoredStore.close());
  const restoredApi=open(restoredStore);
  const indexEntry=async api=>{
    const response=await api(taskPath+scope+'&view=index');
    assert.equal(response.status,200,JSON.stringify(response.body));
    return response.body.index.find(row=>row.id===child);
  };
  const restoredScope={version:1,executionScopeId:prepared.executionScopeId,proof:proof.toString('base64url')};
  const restoredClaim=(api,overrides={})=>claim(api,{worker:childWorker,affinity:placement.workspaceAffinity,
    managedWorktree:restoredScope,...overrides});
  const restoredEvent=(api,id,body)=>api('/v1/harness/Vertin/'+id,'POST',body,{authorization:'Bearer '+vertin});
  assert.deepEqual((await restoredApi(route)).body,{receipt:committed});
  assert.deepEqual((await indexEntry(restoredApi)).worktreePlacement,
    {version:1,executionScopeId:prepared.executionScopeId,state:'needs_local_binding'});
  assert.equal(restoredStore.db.prepare('SELECT count(*) AS n FROM harness_worktree_fork_intents').get().n,0);
  assert.equal((await submit(restoredApi,child,'Never re-arm the directory from a backup')).status,409);
  assert.deepEqual((await submit(restoredApi,child,'Scoped input before rebind',{'x-sonetto-worktree-scope':prepared.executionScopeId})).body,
    {error:'worktree_location_unavailable'});
  assert.deepEqual((await restoredClaim(restoredApi)).body,{error:'worker_binding'});
  assert.equal((await restoredApi(route,'POST',placement)).status,403);
  assert.deepEqual((await restoredApi(route,'POST',{...placement,hostId:randomUUID()},registered)).body,{error:'message_request_conflict'});
  assert.deepEqual((await restoredApi(route,'POST',{...placement,childSessionId:randomUUID()},registered)).body,{error:'message_request_conflict'});
  assert.deepEqual((await restoredApi(route,'POST',{...placement,executionScopeId:randomUUID()},registered)).body,{error:'message_request_conflict'});
  assert.deepEqual((await restoredApi(route,'POST',{...placement,turnId:randomUUID()},registered)).body,{error:'message_request_conflict'});
  assert.deepEqual((await restoredApi(route,'POST',{...placement,workspaceAffinity:rootAffinity},registered)).body,{error:'worktree_placement_conflict'});
  assert.deepEqual((await restoredApi(route,'POST',{...placement,directoryKey:rootDirectory},registered)).body,{error:'worktree_placement_conflict'});
  assert.equal(restoredStore.db.prepare('SELECT count(*) AS n FROM harness_worktree_fork_intents').get().n,0);

  assert.deepEqual(await restoredApi(route,'POST',placement,registered),{status:200,body:{receipt:committed}});
  assert.equal(restoredStore.db.prepare('SELECT count(*) AS n FROM harness_worktree_fork_intents').get().n,1);
  const rebound=restoredStore.db.prepare('SELECT * FROM harness_worktree_fork_intents').get();
  assert.deepEqual([rebound.sourceSessionId,rebound.requestId,rebound.rootSessionId,rebound.turnId,rebound.childSessionId,
    rebound.executionScopeId,rebound.hostId,rebound.placementFingerprint,rebound.directoryKey,rebound.workspaceAffinity,
    rebound.workerProofDigest],[task,requestId,root,turnId,prepared.childSessionId,prepared.executionScopeId,hostId,
    placementFingerprint(placement),placement.directoryKey,placement.workspaceAffinity,placement.workerProofDigest]);
  assert.deepEqual(await restoredApi(route,'POST',placement,registered),{status:200,body:{receipt:committed}});
  assert.deepEqual((await indexEntry(restoredApi)).worktreePlacement,
    {version:1,executionScopeId:prepared.executionScopeId,state:'waiting_worker'});
  for (const changed of [{head:'b'.repeat(40)},{directoryKey:digest('rebind other directory')},
    {workspaceAffinity:digest('rebind other affinity')},{workerProofDigest:digest('rebind other proof')},
    {repositoryDigest:digest('rebind other repository')}])
    assert.deepEqual((await restoredApi(route,'POST',{...placement,...changed},registered)).body,{error:'message_request_conflict'});
  assert.deepEqual((await restoredApi(route,'POST',{...placement,turnId:randomUUID()},registered)).body,{error:'message_request_conflict'});
  assert.equal(restoredStore.db.prepare('SELECT count(*) AS n FROM harness_worktree_fork_intents').get().n,1);
  assert.equal(restoredStore.db.prepare('SELECT placementFingerprint FROM harness_worktree_fork_intents').get().placementFingerprint,
    placementFingerprint(placement));

  assert.deepEqual((await restoredClaim(restoredApi)).body,{job:null});
  assert.deepEqual((await indexEntry(restoredApi)).worktreePlacement,
    {version:1,executionScopeId:prepared.executionScopeId,state:'ready'});
  const resumed=await submit(restoredApi,child,'Continue in the restored child',{'x-sonetto-worktree-scope':prepared.executionScopeId});
  assert.equal(resumed.status,202,JSON.stringify(resumed.body));
  assert.equal((await restoredApi('/v1/sessions/'+root+'/project-control','POST',{action:'resume'})).status,200);
  const resumedJob=(await restoredClaim(restoredApi)).body.job;
  assert.equal(resumedJob.id,resumed.body.id);
  assert.equal(resumedJob.executionScopeId,prepared.executionScopeId);
  assert.equal(resumedJob.context.session,child);
  assert.equal((await restoredEvent(restoredApi,resumedJob.id,{worker:childWorker,kind:'completed',seq:1,
    text:'Restored child done',managedWorktree:restoredScope})).status,200);
  assert.deepEqual(await restoredApi(registrationPath,'POST',{requestId:randomUUID(),hostId,
    directoryKey:placement.directoryKey,workspaceAffinity:placement.workspaceAffinity,title:'Rebound child project'},registered),
    {status:409,body:{error:'windows_project_binding_conflict'}});

  const secondBackup=await restoredApi('/v1/backups','POST',{});
  assert.equal(secondBackup.status,201,JSON.stringify(secondBackup.body));
  const secondDownload=await restoredApi.download(secondBackup.body.id,secondBackup.body.version);
  assert.equal(secondDownload.status,200);
  const secondPacked=verifyArchive(secondDownload.bytes,'backup');
  const secondSnapshot=JSON.parse(secondPacked.files['data/state.json']);
  assert.equal(secondSnapshot.schemaVersion,19);
  assert.equal(secondSnapshot.tables.harness_worktree_fork_intents,undefined);
  assert(!JSON.stringify(secondSnapshot).includes(placement.workerProofDigest));
  assert.deepEqual(secondSnapshot.tables.harness_worktree_sessions,[{sessionId:child,rootSessionId:root,
    executionScopeId:prepared.executionScopeId,origin:1}]);
  const again=await restoredApi('/v1/restores','POST',{archiveBase64:Buffer.from(secondDownload.bytes).toString('base64'),
    decision:'restore_isolated'});
  assert.equal(again.status,201,JSON.stringify(again.body));
  const againStore=new StateStore(join(restoredStore.dataDir,again.body.directory));
  cleanup(()=>againStore.close());
  const againApi=open(againStore);
  assert.deepEqual((await indexEntry(againApi)).worktreePlacement,
    {version:1,executionScopeId:prepared.executionScopeId,state:'needs_local_binding'});
  assert.equal(againStore.db.prepare('SELECT count(*) AS n FROM harness_worktree_fork_intents').get().n,0);
  assert.deepEqual(await againApi(route,'POST',placement,registered),{status:200,body:{receipt:committed}});
  assert.equal(againStore.db.prepare('SELECT count(*) AS n FROM harness_worktree_fork_intents').get().n,1);
  assert.deepEqual((await indexEntry(againApi)).worktreePlacement,
    {version:1,executionScopeId:prepared.executionScopeId,state:'waiting_worker'});
  assert.deepEqual((await restoredClaim(againApi)).body,{job:null});
  assert.deepEqual((await indexEntry(againApi)).worktreePlacement,
    {version:1,executionScopeId:prepared.executionScopeId,state:'ready'});
});
