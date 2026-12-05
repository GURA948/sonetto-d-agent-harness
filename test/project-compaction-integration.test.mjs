import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { loadConfig } from '../dist/config.js';
import { ConversationService } from '../dist/conversation.js';
import { createLogger } from '../dist/logger.js';
import { apiHandler } from '../dist/server.js';
import { StateStore } from '../dist/state.js';
import { ProjectHarnessChat } from '../dist/project-harness-chat.js';
import { fixture, request } from './helpers.mjs';

const project='Managed compaction fixture';
const model='fixture-local-compact';
const summary='ORIGINAL_COMPACT_CONTEXT';
const owner='o'.repeat(43);
const vertin='v'.repeat(43);
const env={MUSE_HARNESS_PROJECT:project,MUSE_HARNESS_SONETTO_TOKEN:'s'.repeat(43),MUSE_HARNESS_VERTIN_TOKEN:vertin};
const workerEntry=fileURLToPath(new URL('../harness/chat-worker.mjs',import.meta.url));

async function until(observe,match) {
  for (let i=0;i<100;i++) {
    const seen=await observe();
    if (match(seen)) return seen;
    await delay(100);
  }
  throw Error('The original compaction fixture did not reach its expected state.');
}

test('old workers, stale models and cold late proofs cannot falsely complete a compaction',async t=>{
  const {config,store}=await fixture(t,{MUSE_PAIRING_TOKEN:owner});
  const actor='compact-owner';
  const host=ProjectHarnessChat.configured(store,env,'UTC',undefined,undefined,undefined,false,actor);
  const root=store.db.prepare("SELECT session FROM harness_chats WHERE project=? AND assistant='Vertin'").get(project).session;
  const affinity='a'.repeat(64), worker=randomUUID();
  const claim=(version,route)=>host.claim('Vertin',project,worker,undefined,affinity,undefined,
    undefined,undefined,undefined,undefined,version,route);
  const {session}=host.createTask(root,randomUUID(),'a'.repeat(64),'1',undefined,false);
  claim();
  const turn=host.send(session,'Original ordinary',randomUUID(),undefined,{interactive:true});
  assert.equal(claim().job.id,turn.id);
  host.update('Vertin',turn.id,{kind:'completed',worker,seq:1,text:'Original completion',modelText:'Original answer'});
  const bench=()=>host.workbench(session,undefined,false,undefined,true,actor,true);
  assert.equal(bench().managedCompaction,undefined);
  assert.throws(()=>host.workbenchCompact(actor,session,randomUUID(),{version:1,observation:'a'.repeat(64)}),
    {code:'project_compaction_stale'});
  claim(1,model);
  const observed=bench().managedCompaction;
  assert.equal(observed.model,model);
  assert.equal(observed.level,null);
  const {observation}=observed;
  const action=randomUUID();
  assert.equal(host.workbenchCompact(actor,session,action,{version:1,observation}).state,'pending');
  assert.deepEqual(claim(),{job:null});
  assert.deepEqual(claim(1,'changed-worker-model'),{job:null});
  assert.equal(host.workbenchCompact(actor,session,action).state,'notDispatched');
  assert.throws(()=>host.workbenchCompact('other-owner',session,action),{code:'project_compaction_not_found'});
  assert.equal(store.turns(session).length,1);

  // A completed job can retain a model even when the session has no saved choice.
  store.db.prepare('UPDATE harness_job_models SET model=?,level=? WHERE job=?').run('previous-model','medium',turn.id);
  assert.equal(bench().managedCompaction.model,'previous-model');
  assert.equal(bench().managedCompaction.level,'medium');
  store.setModelSelection(session,null,'sonetto','selected-model','low');
  const saved=Object.fromEntries(Object.keys(env).map(key=>[key,process.env[key]]));
  let handler;
  try {
    Object.assign(process.env,env);
    handler=apiHandler({...config,ownerId:actor},new ConversationService(store,{},createLogger([],()=>{})));
  } finally {
    for (const [key,value] of Object.entries(saved)) {
      if (value===undefined) delete process.env[key];
      else process.env[key]=value;
    }
  }
  const actual=await request(handler,'GET',`/v1/sessions/${session}/workbench?history=1`,undefined,
    {authorization:'Bearer '+owner});
  assert.equal(actual.status,200);
  assert.equal(actual.body.managedCompaction.model,'selected-model');
  assert.equal(actual.body.managedCompaction.level,'low');

  const later=randomUUID();
  const current=bench().managedCompaction;
  assert.equal(host.workbenchCompact(actor,session,later,{version:1,observation:current.observation}).state,'pending');
  const {compact}=claim(1,'changed-worker-model');
  assert.equal(compact.model,current.model);
  assert.equal(compact.reasoningLevel,current.level);
  const reopened=ProjectHarnessChat.configured(store,env,'UTC',undefined,undefined,undefined,false,actor);
  assert.equal(reopened.workbenchCompact(actor,session,later).state,'unknown');
  assert.throws(()=>reopened.send(session,'Fenced until physical isolation',randomUUID(),undefined,{interactive:true}),
    {code:'project_compaction_busy'});
  reopened.compactWorkerExit(later,{version:1,sessionId:session,launchNonce:compact.launchNonce,worker,
    generation:null,affinity,isolated:true,proof:{version:1,commandId:later,sessionId:randomUUID(),
      outcome:'noop',sdkCommandId:'cmd-fixture-1',commandSeq:1,doneSeq:2}});
  assert.equal(reopened.workbenchCompact(actor,session,later).state,'unknown');
  assert.equal(reopened.workbench(session,undefined,false,undefined,true,actor,true).managedCompaction,undefined);
  assert.ok(reopened.send(session,'Original isolated writer is gone',randomUUID(),undefined,{interactive:true}).id);
});

test('a queued compact cannot cross a predecessor that completed in a different native session',async t=>{
  const {store}=await fixture(t);
  const actor='compact-owner', affinity='a'.repeat(64);
  const host=ProjectHarnessChat.configured(store,env,'UTC',undefined,undefined,undefined,false,actor);
  const root=store.db.prepare("SELECT session FROM harness_chats WHERE project=? AND assistant='Vertin'").get(project).session;
  const {session}=host.createTask(root,randomUUID(),'a'.repeat(64),'1',undefined,false,actor);
  const claim=worker=>host.claim('Vertin',project,worker,undefined,affinity,undefined,
    undefined,undefined,undefined,1,1,model,undefined,undefined,1);
  const foregroundWorker=randomUUID(), nextWorker=randomUUID();
  claim(foregroundWorker);
  const foreground=await host.admitTaskMessage(session,root,project,actor,randomUUID(),'Original foreground',{template:null,preset:'minimal'});
  const running=claim(foregroundWorker).job;
  assert.equal(running.id,foreground.id);
  const predecessor=randomUUID(), compactId=randomUUID(), tail=randomUUID();
  host.workbenchEnqueue(actor,session,predecessor,foreground.id,'Q1 opens a different native lineage');
  const bench=()=>host.workbench(session,undefined,false,undefined,true,actor,true);
  const observation=bench().queueCompaction.enqueue.observation;
  assert.equal(host.workbenchQueueCompact(actor,session,compactId,{version:1,operation:'enqueue',observation}).state,'queued');
  assert.equal(store.db.prepare('SELECT preset FROM harness_compaction_commands WHERE commandId=?').get(compactId).preset,'minimal');
  host.workbenchEnqueue(actor,session,tail,foreground.id,'Original tail stays held');
  const complete=(job,worker,sessionId)=>host.update('Vertin',job.id,{kind:'completed',worker,seq:1,
    text:'Original completion',modelText:'Original answer',
    nativeLineage:{sessionId,version:job.context.version,previousJob:job.context.previousJob}});
  complete(running,foregroundWorker,randomUUID());
  const q1=claim(nextWorker).job;
  assert.equal(q1.agentPreset,'minimal');
  assert.equal(q1.context.previousJob,foreground.id);
  complete(q1,nextWorker,randomUUID());
  assert.deepEqual(claim(randomUUID()),{job:null});
  const read=host.workbenchQueueCompact(actor,session,compactId,undefined,observation);
  assert.equal(read.state,'notDispatched');
  assert.equal(read.sourceTurnId,undefined);
  assert.deepEqual(bench().queueCommands.filter(row=>row.state==='held').map(row=>row.commandId),[tail]);
  assert.equal(store.turns(session).length,2);
});

test('idle Workbench compaction uses an exact Vertin claim, durable result and isolated unknown', {timeout:60000}, async t=>{
  const root=await mkdtemp(join(tmpdir(),'workbench-compaction-'));
  const workspace=join(root,'work'), native=join(root,'native');
  await mkdir(workspace);
  await mkdir(native);
  const config=loadConfig({MUSE_DATA_DIR:join(root,'data'),MUSE_LLM_PROVIDER:'mock',MUSE_PAIRING_TOKEN:owner});
  const exchanges=[];
  let hold;
  const relay=createServer(async(req,res)=>{
    try {
      assert.equal(req.url,'/v1/chat/completions');
      assert.equal(req.headers.authorization,'Bearer test-token');
      const body=JSON.parse(Buffer.concat(await Array.fromAsync(req)));
      assert.equal(body.model,model);
      const text=JSON.stringify(body.messages);
      const compact=text.includes('You are now acting as a compaction engine');
      exchanges.push({compact,text});
      if (compact && hold) {
        hold.resolve();
        return;
      }
      const frame=(delta,finish_reason)=>'data: '+JSON.stringify({id:'isolated-compact',object:'chat.completion.chunk',
        created:1,model,choices:[{index:0,delta,finish_reason}]})+'\n\n';
      res.writeHead(200,{'content-type':'text/event-stream'});
      res.end(frame({role:'assistant',content:compact?summary:'ORIGINAL_TAIL_ANSWER'},null)+frame({},'stop')+'data: [DONE]\n\n');
    } catch {
      res.writeHead(400).end();
    }
  });
  relay.listen(0,'127.0.0.1');
  await once(relay,'listening');
  let store,server,port,child;
  const stopServer=async()=>{
    if (!server) return;
    const stopped=once(server,'close');
    server.close();
    server.closeAllConnections();
    await stopped;
    store.close();
    server=undefined;
  };
  t.after(async()=>{
    if (child && child.exitCode===null && child.signalCode===null) {
      child.kill();
      await once(child,'exit');
    }
    await stopServer();
    relay.closeAllConnections();
    await new Promise(resolve=>relay.close(resolve));
    await rm(root,{recursive:true,force:true,maxRetries:15,retryDelay:100});
  });
  async function startServer() {
    store=new StateStore(config.dataDir);
    const saved=Object.fromEntries(Object.keys(env).map(key=>[key,process.env[key]]));
    try {
      Object.assign(process.env,env);
      server=createServer(apiHandler({...config,ownerId:'compact-owner'},new ConversationService(store,{},createLogger([],()=>{}))));
    } finally {
      for (const [key,value] of Object.entries(saved)) {
        if (value===undefined) delete process.env[key];
        else process.env[key]=value;
      }
    }
    server.listen(port??0,'127.0.0.1');
    await once(server,'listening');
    port=server.address().port;
  }
  await startServer();
  async function call(method,path,data,auth=owner) {
    const response=await fetch('http://127.0.0.1:'+port+path,{method,
      headers:{connection:'close',...(auth?{authorization:'Bearer '+auth}:{}),...(data?{'content-type':'application/json'}:{})},
      ...(data?{body:JSON.stringify(data)}:{})}).catch(error=>{
        throw Error(method+' '+path+' fixture request failed',{cause:error});
      });
    return {status:response.status,body:await response.json()};
  }
  const rootSession=store.db.prepare("SELECT session FROM harness_chats WHERE project=? AND assistant='Vertin'").get(project).session;
  const create=()=>call('POST',`/v1/sessions/${rootSession}/workbench/tasks?project=${encodeURIComponent(project)}`,
    {requestId:randomUUID(),fingerprint:'a'.repeat(64),modelVersion:'1',planEnabled:false});
  const session=(await create()).body.session, foreign=(await create()).body.session;
  assert.ok(session && foreign);
  const endpoint='/v1/sessions/'+session;
  const bench=()=>call('GET',endpoint+'/workbench?history=1');
  const compactPath=id=>endpoint+'/workbench/compact-commands/'+id;
  assert.equal((await bench()).body.managedCompaction,undefined);
  const affinity=createHash('sha256').update(JSON.stringify([hostname(),await realpath(native),await realpath(workspace)])).digest('hex');
  const oldClaim=()=>call('POST','/v1/harness/Vertin/claim',{project,worker:randomUUID(),affinity},vertin);
  assert.deepEqual((await oldClaim()).body,{job:null});
  const send=(message,requestId=randomUUID())=>call('POST',endpoint+'/messages',{requestId,message});
  const fresh=(await send('PRIOR_OLD_CONTEXT'+' river harbor lighthouse'.repeat(100))).body;
  assert.ok(fresh.id);
  const workerEnv=Object.fromEntries(['PATH','Path','SystemRoot','SYSTEMROOT','ComSpec','PATHEXT']
    .filter(key=>process.env[key]).map(key=>[key,process.env[key]]));
  child=spawn(process.execPath,[workerEntry,'Vertin',workspace],{
    stdio:['ignore','pipe','pipe'],windowsHide:true,env:{...workerEnv,
      HOME:root,TMPDIR:root,TMP:root,TEMP:root,DSH_TELEMETRY:'0',
      MUSE_HARNESS_CHAT_URL:'http://127.0.0.1:'+port,MUSE_HARNESS_PROJECT:project,MUSE_HARNESS_WORKER_TOKEN:vertin,
      MUSE_HARNESS_SESSION_ROOT:native,MUSE_LLM_BASE_URL:'http://127.0.0.1:'+relay.address().port+'/v1',
      MUSE_LLM_API_KEY:'fixture-model-token',MUSE_LLM_MODEL:model},
  });
  child.stdout.resume();
  child.stderr.resume();
  const childExit=once(child,'exit');
  const available=await until(bench,row=>row.body.managedCompaction?.sourceTurnId===fresh.id);
  assert.equal(available.body.capabilities.managedCompactionVersion,1);
  assert.equal(available.body.capabilities.compaction,false);
  const action=randomUUID(), actionPath=compactPath(action);
  const input={version:1,observation:available.body.managedCompaction.observation};
  assert.match(input.observation,/^[a-f0-9]{64}$/);
  assert.equal((await call('POST',actionPath,input,'')).status,401);
  assert.equal((await call('POST',actionPath,{...input,observation:'d'.repeat(64)})).status,409);
  assert.equal((await call('POST',actionPath,input)).body.state,'pending');
  const completed=await until(()=>call('GET',actionPath),row=>row.body.state==='applied');
  assert.ok(completed.body.completedAt);
  assert.equal(completed.body.sourceTurnId,fresh.id);
  assert.equal((await call('GET',`/v1/sessions/${foreign}/workbench/compact-commands/${action}`)).status,404);
  assert.deepEqual((await call('POST',actionPath,input)).body,completed.body);
  assert.equal(exchanges.filter(row=>row.compact).length,1);
  assert.equal(store.turns(session).length,1);
  await stopServer();
  await startServer();
  assert.deepEqual((await call('GET',actionPath)).body,completed.body);
  assert.equal((await send('this is not a second action',action)).status,409);
  const next=(await send('NEXT_ORDINARY_TURN')).body;
  assert.ok(next.id);
  const current=await until(bench,row=>row.body.managedCompaction?.sourceTurnId===next.id);
  assert.match(exchanges.at(-1).text,new RegExp(summary));
  assert.doesNotMatch(exchanges.at(-1).text,/PRIOR_OLD_CONTEXT/);

  const unknown=randomUUID(), unknownPath=compactPath(unknown);
  const original={version:1,observation:current.body.managedCompaction.observation};
  hold=Promise.withResolvers();
  assert.equal((await call('POST',unknownPath,original)).body.state,'pending');
  await hold.promise;
  assert.equal((await call('GET',unknownPath)).body.state,'running');
  assert.equal((await send('blocked until physical isolation')).status,409);
  assert.equal((await call('POST',unknownPath+'/unrelated',original)).status,404);
  await stopServer();
  await startServer();
  assert.equal((await call('GET',unknownPath)).body.state,'unknown');
  assert.equal((await send('still blocked before exit proof')).status,409);
  child.kill('SIGTERM');
  await childExit;
  if (process.platform!=='win32') {
    const final=await until(()=>call('GET',unknownPath),row=>row.body.completedAt!==undefined);
    assert.equal(final.body.state,'unknown');
    assert.equal((await send('allowed after exact isolated exit')).status,202);
  }
  assert.equal((await call('POST',unknownPath,original)).body.state,'unknown');
  assert.equal(exchanges.filter(row=>row.compact).length,2);
  store.archiveSession(session,true,store.session(session).version);
  assert.equal((await call('GET',unknownPath)).status,404);
});

for (const mode of ['busy','held','stop']) test('typed '+mode+' compaction uses the original Windows SDK lineage',{
  timeout:70_000,
},async t=>{
  const {config,store,cleanup}=await fixture(t,{MUSE_PAIRING_TOKEN:owner});
  const workspace=join(config.dataDir,'typed-work'), native=join(config.dataDir,'typed-native');
  await mkdir(workspace);await mkdir(native);
  const actor='compact-owner';
  const makeHandler=database=>{
    const saved=Object.fromEntries(Object.keys(env).map(key=>[key,process.env[key]]));
    try {
      Object.assign(process.env,env);
      return apiHandler({...config,ownerId:actor},new ConversationService(database,{},createLogger([],()=>{})));
    } finally {
      for (const [key,value] of Object.entries(saved)) {
        if (value===undefined) delete process.env[key];
        else process.env[key]=value;
      }
    }
  };
  const handler=makeHandler(store);
  const exitGate=Promise.withResolvers();
  const server=createServer(async(req,res)=>{
    if (mode==='held' && req.url.endsWith('/exit-receipt')) await exitGate.promise;
    return handler(req,res);
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const origin='http://127.0.0.1:'+server.address().port;
  const exchanges=[],firstModel=Promise.withResolvers(),firstRelease=Promise.withResolvers();
  const compactArrived=Promise.withResolvers(),compactRelease=Promise.withResolvers();
  const foregroundText='ORIGINAL_BUSY_FOREGROUND'+' river harbor lighthouse'.repeat(100);
  const predecessorText='ACTUAL_PREDECESSOR_Q1'+' forest summit ranger'.repeat(100);
  const priorText='ORIGINAL_HELD_COMPLETED'+' valley mountain road'.repeat(100);
  const stoppedText='DECLARED_STOP_FOREGROUND';
  const isHeld=mode==='held';
  const relay=createServer(async(req,res)=>{
    if(req.url!=='/v1/chat/completions') return res.writeHead(404).end();
    const body=JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString());
    const contents=JSON.stringify(body.messages);
    const compact=contents.includes('You are now acting as a compaction engine');
    const latest=body.messages.filter(message=>message.role==='user' &&
      !(typeof message.content==='string' && message.content.startsWith('Current runtime context.'))).at(-1)?.content;
    const text=JSON.stringify(latest);
    exchanges.push({compact,contents,text,model:body.model});
    if (compact) {
      compactArrived.resolve();
      await compactRelease.promise;
    }
    if (!compact && text?.includes(isHeld?stoppedText:'ORIGINAL_BUSY_FOREGROUND')) {
      firstModel.resolve();
      await firstRelease.promise;
    }
    if (res.destroyed) return;
    const frame=(delta,finish_reason)=>'data: '+JSON.stringify({id:'typed-compact-fixture',object:'chat.completion.chunk',
      created:1,model:body.model,choices:[{index:0,delta,finish_reason}]})+'\n\n';
    res.writeHead(200,{'content-type':'text/event-stream'});
    res.end(frame({role:'assistant',content:compact?summary:'TYPED_ORIGINAL_ANSWER'},null)+frame({},'stop')+'data: [DONE]\n\n');
  });
  relay.listen(0,'127.0.0.1');await once(relay,'listening');
  const workerEnv=Object.fromEntries(['PATH','Path','SystemRoot','SYSTEMROOT','ComSpec','PATHEXT']
    .filter(key=>process.env[key]).map(key=>[key,process.env[key]]));
  const worker=spawn(process.execPath,[workerEntry,'Vertin',workspace],{
    stdio:['ignore','pipe','pipe'],windowsHide:true,env:{...workerEnv,
      HOME:config.dataDir,TMPDIR:config.dataDir,TMP:config.dataDir,TEMP:config.dataDir,DSH_TELEMETRY:'0',
      MUSE_HARNESS_CHAT_URL:origin,MUSE_HARNESS_PROJECT:project,MUSE_HARNESS_WORKER_TOKEN:vertin,
      MUSE_HARNESS_SESSION_ROOT:native,MUSE_LLM_BASE_URL:'http://127.0.0.1:'+relay.address().port+'/v1',
      MUSE_LLM_API_KEY:'fixture-model-token',MUSE_LLM_MODEL:model},
  });
  let workerErrors='';
  worker.stdout.resume();worker.stderr.setEncoding('utf8').on('data',chunk=>workerErrors+=chunk);
  const workerExit=once(worker,'exit');
  cleanup(async()=>{
    firstRelease.resolve();compactRelease.resolve();exitGate.resolve();
    if(worker.exitCode===null && worker.signalCode===null) worker.kill();
    await workerExit;
    for (const socket of [server,relay]) {
      socket.closeAllConnections();
      await new Promise(resolve=>socket.close(resolve));
    }
    if (workerErrors) t.diagnostic(workerErrors.trim().slice(-2000));
  });
  const call=async(method,path,data,headers={})=>{
    const result=await request(handler,method,path,data,{authorization:'Bearer '+owner,...headers});
    return result;
  };
  const root=store.db.prepare("SELECT session FROM harness_chats WHERE project=? AND assistant='Vertin'").get(project).session;
  const create=await call('POST','/v1/sessions/'+root+'/workbench/tasks?project='+encodeURIComponent(project),
    {requestId:randomUUID(),fingerprint:'a'.repeat(64),modelVersion:'1',planEnabled:false});
  assert.equal(create.status,200,JSON.stringify(create));
  const session=create.body.session,endpoint='/v1/sessions/'+session;
  const bench=async()=> (await call('GET',endpoint+'/workbench?history=1',undefined,{'x-sonetto-queue-edit':'1'})).body;
  await until(()=>store.db.prepare('SELECT queueVersion FROM harness_compaction_workers WHERE project=?').get(project),
    row=>row?.queueVersion===1);
  const send=async message=>{
    const result=await call('POST',endpoint+'/messages',{requestId:randomUUID(),message});
    assert.equal(result.status,202,JSON.stringify(result));return result.body.id;
  };
  const enqueue=async(execution,message)=>{
    const id=randomUUID(),result=await call('POST',endpoint+'/workbench/queue-commands/'+id,
      {expectedForegroundExecutionId:execution,message});
    assert.equal(result.status,200,JSON.stringify(result));return id;
  };
  let originalCompleted;
  if (isHeld) {
    originalCompleted=await send(priorText);
    await until(bench,row=>row.managedCompaction?.sourceTurnId===originalCompleted);
  }
  const foreground=await send(isHeld?stoppedText:foregroundText);
  await firstModel.promise;
  const firstId=await enqueue(foreground,isHeld?'ORIGINAL_HELD_SIBLING':predecessorText);
  if (isHeld) {
    const stop=await call('POST',endpoint+'/workbench/stop-commands/'+randomUUID(),{expectedForegroundExecutionId:foreground});
    assert.equal(stop.body.disposition,'stoppedByCommand');
    assert.equal((await bench()).queueCompaction.enqueue,undefined);
    exitGate.resolve();
  }
  const offered=await until(bench,row=>row.queueCompaction?.enqueue?.admissionTargetId===foreground &&
    Boolean(row.queueCompaction.enqueue.pausedBatchVersion)===isHeld);
  assert.equal(offered.capabilities.managedQueueCompactionVersion,1);
  const typed=offered.queueCompaction.enqueue;
  assert.equal(typed.model,model);
  let compactId=randomUUID();
  const path=id=>endpoint+'/workbench/queue-compact-commands/'+id;
  let input={version:1,operation:'enqueue',observation:typed.observation};
  const admitted=await call('POST',path(compactId),input);
  assert.equal(admitted.status,200,JSON.stringify(admitted));
  assert.equal(admitted.body.state,isHeld?'held':'queued');
  assert.equal(admitted.body.queueItemId,compactId);
  assert.equal(admitted.body.sourceTurnId,undefined);
  const read=async (id=compactId,observation=input.observation)=>
    (await call('GET',path(id),undefined,{'x-sonetto-queue-compact-observation':observation})).body;
  assert.deepEqual(await read(),admitted.body);
  assert.equal((await call('GET',path(randomUUID()),undefined,{'x-sonetto-queue-compact-observation':input.observation})).status,404);
  assert.equal((await call('POST',path(randomUUID()),input)).status,409);
  const editCheck=(await bench()).queueEdit;
  assert.equal(editCheck.items.some(item=>item.queueItemId===compactId),false);
  if (mode==='stop') {
    const projection=(await bench()).queueCompaction.queueDelete;
    const item=projection.items.find(row=>row.queueItemId===compactId);
    const deleted=await call('POST',endpoint+'/workbench/queue-delete-commands/'+randomUUID(),{
      version:1,queueItemId:compactId,expectedQueueVersion:projection.queueVersion,expectedItemVersion:item.itemVersion,
      expectedPausedBatchVersion:item.pausedBatchVersion,observation:item.observation,
    });
    assert.equal(deleted.body.disposition,'deleted');
    assert.equal((await read()).state,'deleted');
    compactId=randomUUID();
    input={version:1,operation:'enqueue',observation:(await bench()).queueCompaction.enqueue.observation};
    assert.equal((await call('POST',path(compactId),input)).body.state,'queued');
  }
  let secondId,selectedId,selectedInput;
  if (isHeld) {
    let paused=await bench();
    const oldBatchVersion=paused.queuePolicy.queueVersion;
    const segment=paused.queueCompaction.queueReorder.segments[0];
    const reorder=await call('POST',endpoint+'/workbench/queue-reorder-commands/'+randomUUID(),{
      version:1,queueItemId:compactId,beforeQueueItemId:firstId,expectedQueueVersion:paused.queueCompaction.queueReorder.queueVersion,
      expectedSegmentVersion:segment.segmentVersion,observation:segment.observation,
    });
    assert.equal(reorder.status,200,JSON.stringify(reorder));
    const reordered=await bench();
    assert.deepEqual(reordered.queueCompaction.order,[compactId,firstId]);
    assert.notEqual(reordered.queuePolicy.queueVersion,oldBatchVersion);
    store.setModelSelection(session,null,'sonetto','menu-changed-model','low');
    paused=await bench();
    assert.equal(paused.queueCompaction.items[0].model,model);
    assert.equal(paused.queueCompaction.items[0].promote.model,model);
    assert.equal(paused.queueSendNow.items.some(row=>row.queueItemId===compactId),false);
    selectedId=randomUUID();
    selectedInput={version:1,operation:'promote',queueItemId:compactId,observation:paused.queueCompaction.items[0].promote.observation};
    const selected=await call('POST',path(selectedId),selectedInput);
    assert.equal(selected.status,200,JSON.stringify(selected));
    assert.equal(selected.body.state,'selected');
    assert.equal(selected.body.sourceTurnId,undefined);
  } else {
    secondId=await enqueue(foreground,'ACTUAL_TAIL_Q2');
    assert.deepEqual((await bench()).queueCompaction.order,[firstId,compactId,secondId]);
    firstRelease.resolve();
  }
  await compactArrived.promise;
  const active=await read();
  assert.equal(active.state,'running');
  assert.equal(active.admissionTargetId,foreground);
  assert.notEqual(active.sourceTurnId,foreground);
  const wires=exchanges.filter(row=>row.compact);
  assert.equal(wires.length,1);
  assert.equal(wires[0].model,model);
  if (isHeld) {
    assert.equal(active.sourceTurnId,originalCompleted);
    assert.deepEqual((await read(selectedId,selectedInput.observation)).sourceTurnId,originalCompleted);
    assert.doesNotMatch(wires[0].contents,/ORIGINAL_HELD_SIBLING/);
  } else {
    const originalRow=(await call('GET',endpoint+'/workbench/queue-commands/'+firstId)).body;
    assert.equal(active.sourceTurnId,originalRow.turnId);
    assert.match(wires[0].contents,/ACTUAL_PREDECESSOR_Q1/);
    assert.doesNotMatch(wires[0].contents,/ACTUAL_TAIL_Q2/);
  }
  assert.equal((await bench()).queueCompaction.active.queueItemId,compactId);
  const appended=mode==='stop'?await enqueue(compactId,'DURING_TYPED_COMPACT'):undefined;
  assert.equal(exchanges.filter(row=>!row.compact).length,2);
  if (mode==='stop') {
    const stop=await call('POST',endpoint+'/workbench/stop-commands/'+randomUUID(),{expectedForegroundExecutionId:compactId});
    assert.equal(stop.body.disposition,'stoppedByCommand');
    const stopped=await until(read,row=>row.state==='unknown' && row.completedAt!==undefined);
    assert.equal(stopped.sourceTurnId,active.sourceTurnId);
    assert.deepEqual((await bench()).queueCommands.filter(row=>row.state==='held').map(row=>row.commandId),[secondId,appended]);
    assert.equal(exchanges.length,3);
  } else {
    compactRelease.resolve();
    const applied=await until(read,row=>row.state==='applied');
    assert.equal(applied.sourceTurnId,active.sourceTurnId);
    if (isHeld) {
      const after=await bench();
      assert.equal(after.queuePolicy.autoDrain,false);
      assert.deepEqual(after.queueCommands.filter(row=>row.state==='held').map(row=>row.commandId),[firstId]);
      assert.equal((await read(selectedId,selectedInput.observation)).state,'applied');
      assert.equal(store.turns(session).length,2);
      assert.equal(exchanges.length,3);
    } else {
      const tail=await until(bench,row=>row.queueCommands?.find(item=>item.commandId===secondId && item.state==='promoted'));
      const tailId=tail.queueCommands.find(item=>item.commandId===secondId).turnId;
      await until(()=>exchanges.at(-1),row=>row?.text?.includes('ACTUAL_TAIL_Q2'));
      assert.match(exchanges.at(-1).contents,new RegExp(summary));
      await until(()=>store.turn(tailId),row=>row.status==='completed');
      assert.equal(store.turns(session).length,3);
    }
  }
  assert.equal(store.db.prepare('SELECT 1 FROM harness_jobs WHERE id=?').get(compactId),undefined);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM harness_queue_resume_commands').get().n,0);
  assert.deepEqual((await call('POST',path(compactId),input)).body,await read());
  const reopened=new StateStore(config.dataDir);
  try {
    const cold=await request(makeHandler(reopened),'GET',path(compactId),undefined,{
      authorization:'Bearer '+owner,'x-sonetto-queue-compact-observation':input.observation,
    });
    assert.equal(cold.status,200,JSON.stringify(cold));
    assert.deepEqual(cold.body,await read());
  } finally { reopened.close(); }
});
