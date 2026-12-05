import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../dist/config.js';
import { ConversationService } from '../dist/conversation.js';
import { createLogger } from '../dist/logger.js';
import { PortabilityService } from '../dist/portability.js';
import { verifyArchive } from '../dist/safe-archive.js';
import { apiHandler } from '../dist/server.js';
import { StateStore } from '../dist/state.js';
import { prepareDirectories } from '../dist/workspace.js';
import { runIsolatedRole } from '../harness/runtime/role-run.mjs';
import { marketConfig, marketLock } from '../harness/runtime/managed-market-profile.mjs';
import { until } from './helpers.mjs';

const qa=process.env.SONETTO_TEST_MARKET_ROOT;
const stagedGateway=process.env.SONETTO_TEST_MARKET_GATEWAY;
const tarPath=process.env.SONETTO_TEST_MARKET_TARBALL;
const sha=text=>createHash('sha256').update(text).digest('hex');
const workerPath=fileURLToPath(new URL('../harness/chat-worker.mjs',import.meta.url));
const name='sonetto-market-rc1-probe',version='1.0.0',sourceId='local-probe';
const pairing='p'.repeat(43),workerToken='v'.repeat(43);
const registration='/v1/workbench/windows-projects/v1';

test('paired Windows stdio, DSH manager, private SDK profile and original market receipts',{
  timeout:190000,skip:!(process.platform==='win32' && qa && stagedGateway && tarPath) && 'Requires isolated portable Windows tools and R16 loopback inputs',
},async t=>{
  const root=await mkdtemp(join(qa,'run-'));
  const binary=await readFile(tarPath);
  const integrity='sha512-'+createHash('sha512').update(binary).digest('base64');
  const shasum=createHash('sha1').update(binary).digest('hex');
  const profileRoot=join(root,'dsh-market'),dataDir=join(root,'backend');
  const workspace=join(root,'workspace'),sessionRoot=join(root,'worker-sessions');
  await Promise.all([workspace,sessionRoot].map(directory=>mkdir(directory)));
  const workspacePath=await realpath(workspace);
  const affinity=sha(JSON.stringify([hostname(),await realpath(sessionRoot),workspacePath]));
  const hostId=randomUUID(), file=join(root,'market.json');
  const requests=[], models=[], resources=[];
  t.after(async()=>{ for (const close of resources.reverse()) await close(); });
  const listen=async (server,host='127.0.0.1')=>{
    server.listen(0,host);
    await once(server,'listening');
    const url='http://'+(host.includes(':') ? '['+host+']' : host)+':'+server.address().port;
    let closed=false;
    const close=async()=>{
      if(closed) return;
      closed=true;
      server.closeAllConnections();
      await new Promise(resolve=>server.close(resolve));
    };
    resources.push(close);
    return {url,close};
  };
  const market=await listen(createServer((req,res)=>{
    requests.push(req.url);
    const registry=market.url+'/registry/';
    const tgz='/registry/'+name+'/-/'+name+'-'+version+'.tgz';
    const manifest={name,version,type:'module',main:'./index.js',dsh:{bundle:{patch:'./cordis.patch.yml'}},
      dist:{integrity,shasum,tarball:market.url+tgz}};
    const answer=(status,payload)=>res.writeHead(status,{'content-type':'application/json'}).end(JSON.stringify(payload));
    if(req.url==='/index.json') return answer(200,{format:1,title:{en:'Sonetto R16 loopback'},plugins:[{name,title:{en:'Portable marker'},
      versions:[{version,publishTimestamp:1770000000,source:{type:'npm',registry}}]}]});
    if(req.url==='/registry/'+name) return answer(200,{name,'dist-tags':{latest:version},versions:{[version]:manifest}});
    if(req.url==='/registry/'+name+'/'+version) return answer(200,manifest);
    if(req.url===tgz) return res.writeHead(200,{'content-type':'application/octet-stream'}).end(binary);
    return answer(404,{error:'fixture endpoint unavailable'});
  }));
  const proxyHits=[];
  const rejectProxy=(req,res)=>{proxyHits.push(req.method);res.writeHead(502).end();};
  const proxyServer=createServer(rejectProxy);
  proxyServer.on('connect',(req,socket)=>{proxyHits.push(req.method);socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');});
  const proxy=await listen(proxyServer);
  const syntheticCredential='market-test-no-persistence';
  const proxyUrl=new URL(proxy.url);
  proxyUrl.username='fixture';
  proxyUrl.password=syntheticCredential;
  const indexBytes=Buffer.from(JSON.stringify({format:1,title:{en:'Large isolated catalog'},plugins:Array.from({length:72},(_,number)=>({
    name:'size-fixture-'+number,description:{en:'x'.repeat(32*1024)},
    versions:[{version,publishTimestamp:1770000000,source:{type:'npm',registry:market.url+'/registry/'}}],
  }))}));
  assert(indexBytes.length>2*1024*1024);
  const large=await listen(createServer((req,res)=>{
    if (req.url!=='/index.json') return res.writeHead(404).end();
    res.writeHead(200,{'content-type':'application/json'}).end(indexBytes);
  }),'::1');
  let releaseModel;
  let liveModel;
  const llm=await listen(createServer(async(req,res)=>{
    assert.ok(req.url.endsWith('/chat/completions'),req.url);
    const body=JSON.parse(Buffer.concat(await Array.fromAsync(req)));
    models.push(body);
    if(liveModel) await liveModel;
    const frame=(delta,finish_reason)=>`data: ${JSON.stringify({id:'probe',object:'chat.completion.chunk',created:1,model:'fixture',
      choices:[{index:0,delta,finish_reason}]})}\n\n`;
    res.writeHead(200,{'content-type':'text/event-stream'});
    if (body.messages.some(row=>row.role==='system' && row.content.includes('Role: W11 strict isolation')) &&
        !body.messages.some(row=>row.role==='tool')) {
      const tool={index:0,id:'strict-report',type:'function',function:{name:'submit_role_report',
        arguments:JSON.stringify({summary:'W11_STRICT_CONFIRMED',evidence:[]})}};
      return res.end(frame({role:'assistant',tool_calls:[tool]},null)+frame({},'tool_calls')+'data: [DONE]\n\n');
    }
    res.end(frame({role:'assistant',content:'W11_LOCAL_WORKER'},null)+frame({},'stop')+'data: [DONE]\n\n');
  }));
  await writeFile(file,JSON.stringify({version:1,hostId,profileRoot,sources:[{id:sourceId,title:'R16 loopback',index:market.url+'/index.json',
    registry:market.url+'/registry/',approved:[{name,version,integrity}]},
    {id:'localhost-index',title:'localhost index',index:market.url.replace('127.0.0.1','localhost')+'/index.json',
      registry:market.url+'/registry/',approved:[]},
    {id:'ipv6-index',title:'IPv6 large index',index:large.url+'/index.json',registry:market.url+'/registry/',approved:[]}]}));
  const env={SONETTO_DSH_MARKET_CONFIG:file,MUSE_HARNESS_PROJECT:'W11 Fixture',MUSE_HARNESS_VERTIN_TOKEN:workerToken,
    MUSE_HARNESS_SONETTO_TOKEN:'s'.repeat(43),SONETTO_DSH_MARKET_HTTP_PROXY:proxyUrl.href,
    SONETTO_DSH_MARKET_HTTPS_PROXY:proxyUrl.href,SONETTO_DSH_MARKET_NO_PROXY:'fixture.invalid'};
  const prior=Object.fromEntries(Object.keys(env).map(key=>[key,process.env[key]]));
  Object.assign(process.env,env);
  t.after(()=>{for(const [key,value] of Object.entries(prior)) if(value===undefined) delete process.env[key]; else process.env[key]=value;});
  const config=loadConfig({MUSE_DATA_DIR:dataDir,MUSE_LLM_PROVIDER:'mock',MUSE_LLM_MODEL:'fixture',MUSE_HOST:'127.0.0.1',MUSE_PAIRING_TOKEN:pairing});
  await prepareDirectories(config);
  function openStore() { return new StateStore(dataDir); }
  let store=openStore();
  t.after(()=>store.close());
  const backend=(db,marketEnabled=true)=>{
    if(!marketEnabled) delete process.env.SONETTO_DSH_MARKET_CONFIG;
    try { return listen(createServer(apiHandler(config,new ConversationService(db,{},createLogger([],()=>{}))))); }
    finally { if(!marketEnabled) process.env.SONETTO_DSH_MARKET_CONFIG=file; }
  };
  let h=await backend(store,false);
  const call=async (url,body,token=pairing,extra={})=>{
    const response=await fetch(h.url+url,{method:body===undefined?'GET':'POST',headers:{'content-type':'application/json',
      ...(token?{authorization:'Bearer '+token}:{}),...extra},...(body===undefined?{}:{body:JSON.stringify(body)}),signal:AbortSignal.timeout(60000)});
    const payload=response.headers.get('content-type')==='application/zip' ? Buffer.from(await response.arrayBuffer()) : await response.json();
    return {status:response.status,body:payload};
  };
  const backup=async()=>{
    const created=await call('/v1/backups',{});
    assert.equal(created.status,201,JSON.stringify(created));
    const archive=await call(created.body.downloadUrl);
    assert.equal(archive.status,200,JSON.stringify(archive));
    return {bytes:archive.body,snapshot:JSON.parse(verifyArchive(archive.body,'backup').files['data/state.json'])};
  };
  const restoreInput=bytes=>({archiveBase64:bytes.toString('base64'),decision:'restore_isolated'});
  const register=(id=hostId)=>call(registration,{requestId:randomUUID(),hostId:id,directoryKey:sha(workspacePath),workspaceAffinity:affinity,title:'Market project'},
    pairing,{'x-sonetto-worker-authorization':'Bearer '+workerToken});
  const registered=await register();
  assert.equal(registered.status,200,JSON.stringify(registered));
  const {project,rootSessionId}=registered.body;
  const hPath='/v1/workbench/windows-plugin-market/v1/'+rootSessionId+'/';
  const other=await register(randomUUID());
  const legacyBackup=await backup();
  await h.close();
  h=await backend(store);
  assert.equal((await call(hPath+'capabilities',undefined,null)).status,401);
  assert.equal((await call(hPath+'capabilities',undefined,workerToken)).status,401);
  assert.equal((await call(hPath.replace(rootSessionId,other.body.rootSessionId)+'capabilities')).status,404);
  const workspaceRef={workspacePath,workspaceKey:workspacePath};

  async function gateway() {
    const binding=join(root,'binding-'+randomUUID()+'.json');
    await writeFile(binding,JSON.stringify({origin:h.url,session:rootSessionId,project,workspace:workspacePath,model:'fixture'}));
    const child=spawn(process.execPath,[stagedGateway],{cwd:root,windowsHide:true,stdio:['pipe','pipe','pipe'],env:{...process.env,
      SONETTO_WORKBENCH_PAIRING_TOKEN:pairing,SONETTO_FUSED_STDIO:'1',SONETTO_FUSED_PROJECT:binding}});
    const exited=once(child,'close');
    const pending=new Map();
    let sequence=0,stderr='';
    child.stderr.setEncoding('utf8').on('data',chunk=>stderr+=chunk);
    createInterface({input:child.stdout}).on('line',line=>{
      const frame=JSON.parse(line);
      pending.get(frame.id)?.(frame);
    });
    const close=async()=>{if(child.exitCode===null) child.stdin.end(); await exited;};
    resources.push(close);
    const rpc=(method,params)=>new Promise((resolve,reject)=>{
      const id=++sequence;
      const timer=setTimeout(()=>reject(Error(method+': '+stderr)),65000);
      pending.set(id,value=>{clearTimeout(timer);pending.delete(id);resolve(value);});
      child.stdin.write(JSON.stringify({id,method,params})+'\n');
    });
    const query=(op,params={})=>rpc('v4/managedPluginMarket/'+op,{workspace:workspaceRef,...params});
    const discardAcknowledgement=(op,params)=>child.stdin.write(JSON.stringify({id:++sequence,
      method:'v4/managedPluginMarket/'+op,params:{workspace:workspaceRef,...params}})+'\n');
    return {rpc,query,discardAcknowledgement,close};
  }
  let g=await gateway();
  const capability=(await g.rpc('runtime/capabilities',{})).result;
  assert.equal(capability?.managedPluginMarketVersion,1,JSON.stringify(capability));
  const profileId=capability.managedPluginMarketProfileId;
  const direct=(op,input)=>call(hPath+op,input);
  const marketCall=async (op,input)=>{
    const answer=await g.query(op,{profileId,...input});
    assert.ok(answer.result,JSON.stringify(answer));
    return answer.result;
  };
  const before=await marketCall('overview');
  assert.deepEqual(before.inventory,[]);
  assert.equal(before.entries[0]?.entryId,name,JSON.stringify(before));
  assert.equal((await marketCall('overview',{sourceId:'localhost-index'})).total,1);
  const largePage=await marketCall('overview',{sourceId:'ipv6-index',page:2});
  assert.equal(largePage.total,72,JSON.stringify(largePage));
  assert.equal(largePage.entries.length,12);
  assert(largePage.entries.every(entry=>entry.versions.every(release=>release.installable===false)));
  assert.deepEqual(proxyHits,[]);
  assert.deepEqual((await marketCall('entry',{sourceId,entryId:name})).entry.versions,[{version,installable:true}]);
  const op=(action,inventoryRevision,fields={})=>({action,inventoryRevision,operationId:randomUUID(),version,...fields});
  const install=op('install',before.inventoryRevision,{sourceId,entryId:name});
  const bad=await g.query('change',{...install,profileId,registry:'http://127.0.0.1:1/'});
  assert.equal(bad.error.message,'market_invalid_params');
  const wrong=await g.rpc('v4/managedPluginMarket/change',{...install,profileId,workspace:{workspacePath:root,workspaceKey:root}});
  assert.equal(wrong.error.message,'market_invalid_params');
  const badVersion=await marketCall('change',{...install,operationId:randomUUID(),version:'1.0.7'});
  assert.equal(badVersion.reason,'market_package_not_approved');
  assert.equal((await marketCall('receipt',{operationId:randomUUID()})).status,'unknown');
  const waiting=g.query('change',{profileId,...install});
  await until(()=>store.db.prepare('SELECT 1 FROM managed_plugin_market_operations WHERE operationId=?').get(install.operationId),5000);
  assert.equal((await direct('receipt',{profileId,operationId:install.operationId})).body.status,'running');
  const replay=g.query('change',{profileId,...install});
  const installed=(await waiting).result;
  assert.equal((await replay).result.operationId,install.operationId);
  assert.equal(installed?.status,'applied',JSON.stringify(installed));
  assert.equal(installed.application,'restart-required');
  assert.equal((await g.query('change',{profileId,...install,version:'1.0.1'})).error.message,'market_operation_conflict');
  const stale=await marketCall('change',op('remove',before.inventoryRevision,{bundleId:name}));
  assert.equal(stale.reason,'market_revision_conflict');
  assert.equal(requests.filter(path=>path.endsWith('.tgz')).length,1);

  await g.close();
  await h.close();
  store.close();
  store=openStore();
  h=await backend(store);
  g=await gateway();
  const noReads=requests.length;
  assert.deepEqual(await marketCall('receipt',{operationId:install.operationId}),installed);
  assert.equal(requests.length,noReads);
  // Archive compatibility across installations with and without a live market journal.
  const portableBackup=await backup();
  const {schemaVersion,tables}=portableBackup.snapshot;
  assert.equal(schemaVersion,legacyBackup.snapshot.schemaVersion);
  assert.equal(Object.hasOwn(tables,'managed_plugin_market_operations'),false);
  assert.deepEqual(Object.keys(tables).sort(),Object.keys(legacyBackup.snapshot.tables).sort());
  assert.ok(tables.harness_windows_projects.some(row=>row.project===project && row.rootSessionId===rootSessionId));
  const legacyRestore=await call('/v1/restores',restoreInput(legacyBackup.bytes));
  assert.equal(legacyRestore.status,201,JSON.stringify(legacyRestore));
  const receiverConfig=loadConfig({MUSE_DATA_DIR:join(root,'archive-receiver'),MUSE_LLM_PROVIDER:'mock',MUSE_PAIRING_TOKEN:pairing});
  await prepareDirectories(receiverConfig);
  const receiver=new StateStore(receiverConfig.dataDir);
  try {
    const restored=new PortabilityService(receiver,receiverConfig).restore(restoreInput(portableBackup.bytes));
    const target=new StateStore(join(receiverConfig.dataDir,restored.directory));
    try {
      assert.equal(target.db.prepare('SELECT rootSessionId FROM harness_windows_projects WHERE project=?').get(project).rootSessionId,rootSessionId);
      assert.equal(target.db.prepare("SELECT 1 FROM sqlite_master WHERE name='managed_plugin_market_operations'").get(),undefined);
    } finally { target.close(); }
  } finally { receiver.close(); }
  assert.deepEqual(await marketCall('receipt',{operationId:install.operationId}),installed);

  async function runWorker(preset,hold=false) {
    const id=randomUUID();
    const task=await call('/v1/sessions/'+rootSessionId+'/workbench/tasks?project='+project,
      {requestId:randomUUID(),fingerprint:sha(id),modelVersion:'1',reservedId:id,admissionVersion:1});
    assert.equal(task.status,200,JSON.stringify(task));
    const requestId=randomUUID();
    const count=models.length;
    if(hold) liveModel=new Promise(ok=>releaseModel=ok);
    const child=spawn(process.execPath,[workerPath,'Vertin',workspacePath,'--once'],{windowsHide:true,stdio:['ignore','pipe','pipe'],
      env:{...process.env,MUSE_HARNESS_PROJECT:project,MUSE_HARNESS_CHAT_URL:h.url,MUSE_HARNESS_WORKER_TOKEN:workerToken,
        MUSE_HARNESS_SESSION_ROOT:sessionRoot,MUSE_LLM_API_KEY:'local-fixture',MUSE_LLM_MODEL:'fixture',MUSE_LLM_MODELS:'fixture',MUSE_LLM_BASE_URL:llm.url}});
    let logs='';
    for(const stream of [child.stdout,child.stderr]) stream.setEncoding('utf8').on('data',chunk=>logs+=chunk);
    const closed=once(child,'close');
    resources.push(async()=>{releaseModel?.(); if(child.exitCode===null) child.kill(); await closed;});
    try {
      await until(async()=>(await call('/v1/sessions/'+id+'/workbench')).body.availability?.canSend,15000);
      const submitted=await call('/v1/sessions/'+id+'/workbench/admission/v1?project='+project+'&root='+rootSessionId,
        {requestId,message:'Prove actual portable SDK '+preset,configuration:{template:null,preset}});
      assert.equal(submitted.status,202,JSON.stringify({submitted,logs}));
      if(hold) {
        await until(()=>models.length>count,18000);
        const busy=await marketCall('change',op('remove',installed.inventoryRevision,{bundleId:name}));
        assert.equal(busy.reason,'market_profile_busy',JSON.stringify(busy));
        releaseModel();
        liveModel=undefined;
      }
      assert.deepEqual(await closed,[0,null],logs);
      const detail=await call('/v1/sessions/'+id+'/messages/'+requestId);
      assert.equal(detail.body.turn.status,'completed',JSON.stringify({detail,logs}));
      assert.equal(detail.body.sessionConfiguration.preset,preset);
      assert.ok(models.length>count,logs);
      return {id,logs};
    } finally { releaseModel?.(); liveModel=undefined; }
  }
  const standard=await runWorker('standard',true);
  let current=await marketCall('overview');
  assert.equal(current.application,'observed-loaded',JSON.stringify({current,standard}));
  assert.deepEqual(current.mount.bundles,[name]);
  assert.equal(current.mount.preset,'standard');
  const standardMount=current.mount;
  const minimal=await runWorker('minimal');
  current=await marketCall('overview');
  assert.equal(current.mount.preset,'minimal',JSON.stringify({current,minimal}));
  assert.notEqual(standard.id,minimal.id);
  const minimalMount=current.mount;
  assert.notEqual(standardMount.generation,minimalMount.generation);
  const homes=(await readdir(sessionRoot)).map(key=>join(sessionRoot,key,'dsh'));
  assert.equal(homes.length,2);
  for (const home of homes) assert.ok(await realpath(home));
  const isolatedEnv={MUSE_LLM_BASE_URL:llm.url,MUSE_LLM_API_KEY:'local-fixture',SONETTO_DSH_MARKET_PROFILE_ID:profileId};
  const savedIsolated=Object.fromEntries(Object.keys(isolatedEnv).map(key=>[key,process.env[key]]));
  Object.assign(process.env,isolatedEnv);
  const strictOffset=models.length;
  const unlock=await marketLock(await marketConfig(),true);
  try {
    const strict=await runIsolatedRole({version:1,instanceId:randomUUID(),attemptId:randomUUID(),nativeSessionId:randomUUID(),
      task:{goal:'Prove strict role isolation',constraints:[],acceptance:[],inputRefs:[],outputSchema:{}},
      configuration:{model:'fixture',name:'W11 strict isolation',purpose:'A controlled isolation check'}},workspacePath,
    async()=>({}),new AbortController().signal);
    assert.equal(strict.result.summary,'W11_STRICT_CONFIRMED');
  } finally {
    await unlock();
    for(const [key,value] of Object.entries(savedIsolated)) if(value===undefined) delete process.env[key]; else process.env[key]=value;
  }
  const strictCalls=models.slice(strictOffset);
  assert.ok(strictCalls.length>0);
  for(const request of strictCalls) assert.deepEqual(request.tools.map(row=>row.function.name).sort(),['read_role_input','submit_role_report']);
  assert.deepEqual((await marketCall('overview')).mount,minimalMount);
  const remove=op('remove',installed.inventoryRevision,{bundleId:name});
  g.discardAcknowledgement('change',{profileId,...remove});
  await until(()=>store.db.prepare('SELECT result FROM managed_plugin_market_operations WHERE operationId=?').get(remove.operationId)?.result,30000);
  await g.close();
  await h.close();
  // Reproduce the post-manager/pre-H-settlement window while preserving the original intent.
  store.db.prepare('UPDATE managed_plugin_market_operations SET result=NULL WHERE operationId=?').run(remove.operationId);
  store.close();
  store=openStore();
  h=await backend(store);
  g=await gateway();
  const beforeReceipt=requests.length;
  const removed=await marketCall('receipt',{operationId:remove.operationId});
  assert.equal(removed.status,'applied',JSON.stringify(removed));
  assert.equal(requests.length,beforeReceipt);
  await runWorker('minimal');
  const cold=await marketCall('overview');
  assert.deepEqual(cold.inventory,[]);
  assert.deepEqual(cold.mount.bundles,[]);
  assert.equal(cold.mount.inventoryRevision,removed.inventoryRevision);
  // Simulated loss of confirmation stays original and read-only across H/G reopen.
  const uncertain=op('remove',removed.inventoryRevision,{bundleId:name});
  const raw={profileId,inventoryRevision:uncertain.inventoryRevision,operationId:uncertain.operationId,version,action:'remove',bundleId:name,kind:'change'};
  const row=store.db.prepare('SELECT owner FROM managed_plugin_market_operations WHERE operationId=?').get(remove.operationId);
  store.db.prepare('INSERT INTO managed_plugin_market_operations VALUES(?,?,?,?,NULL)').run(row.owner,profileId,uncertain.operationId,JSON.stringify(raw));
  assert.equal((await marketCall('receipt',{operationId:uncertain.operationId})).status,'unknown');
  assert.equal((await marketCall('change',uncertain)).status,'unknown');
  await g.close();
  await h.close();
  h=await backend(store,false);
  g=await gateway();
  assert.equal((await g.rpc('runtime/capabilities',{})).result.managedPluginMarketVersion,undefined);
  assert.equal((await g.query('change',{profileId,...install})).error.message,'market_authority_changed');
  assert.ok(requests.every(path=>path.startsWith('/registry/') || path==='/index.json'));
  assert.deepEqual(proxyHits,[]);
  for (const relative of ['management/npmrc','management/global-npmrc','profile/package.json','profile/pnpm-lock.yaml',
    'receipts/'+install.operationId+'.json','receipts/'+remove.operationId+'.json']) {
    const bytes=await readFile(join(profileRoot,relative));
    assert(!bytes.includes(syntheticCredential),relative);
  }
  await writeFile(join(root,'evidence.json'),JSON.stringify({installed,removed,standardMount,minimalMount,coldMount:cold.mount,
    homes,strictCallCount:strictCalls.length,requests,modelCalls:models.length,scope:profileId,
    proxy:{loopback:['127.0.0.1','localhost','::1'],proxyHits:proxyHits.length,largeIndexBytes:indexBytes.length,largeTotal:largePage.total,
      credentialsInCheckedFiles:false},
    backup:{schemaVersion,archiveTableCount:Object.keys(tables).length,marketReceiptLocal:true,restoredBothDirections:true}},null,2));
});
