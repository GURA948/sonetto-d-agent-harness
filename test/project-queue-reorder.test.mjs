import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import { ConversationService } from '../dist/conversation.js';
import { createLogger } from '../dist/logger.js';
import { ProjectHarnessChat } from '../dist/project-harness-chat.js';
import { initializeProjectChatSchema } from '../dist/project-harness-schema.js';
import { ProjectQueueReorderAuthority, queueReorderInput, queueReorderSegments } from '../dist/project-queue-reorder.js';
import { apiHandler } from '../dist/server.js';
import { StateStore } from '../dist/state.js';
import { fixture, request, stdioAllowed, until } from './helpers.mjs';

const project='Ordinary queue reorder fixture', owner='queue-owner';
const workerToken='v'.repeat(43), pairingToken='o'.repeat(43);
const env={MUSE_HARNESS_PROJECT:project,MUSE_HARNESS_SONETTO_TOKEN:'s'.repeat(43),MUSE_HARNESS_VERTIN_TOKEN:workerToken};
const actorHeader={authorization:'Bearer '+pairingToken};
const workerHeader={authorization:'Bearer '+workerToken};
const benchPath=session=>`/v1/sessions/${session}/workbench`;
const actionPath=(session,action)=>benchPath(session)+'/queue-reorder-commands/'+action;
const admissionPath=(session,id)=>benchPath(session)+'/queue-commands/'+id;
const notFound={code:'project_queue_reorder_not_found',status:404};
const stale={code:'project_queue_reorder_stale',status:409};
const blocked={code:'project_queue_reorder_blocked',status:409};

const configured=(store,actor=owner)=>ProjectHarnessChat.configured(store,env,'UTC',undefined,undefined,undefined,false,actor);
const ownedRoot=store=>store.db.prepare("SELECT session FROM harness_chats WHERE project=? AND assistant='Vertin'").get(project).session;
const makeIntent=(projection,segment,queueItemId,beforeQueueItemId)=>({version:1,queueItemId,beforeQueueItemId,
  expectedQueueVersion:projection.queueVersion,expectedSegmentVersion:segment.segmentVersion,observation:segment.observation});
const visibleIds=projection=>projection.items.map(item=>item.queueItemId);

async function coreFixture(t) {
  const {store,cleanup}=await fixture(t);
  const host=configured(store);
  const root=ownedRoot(store);
  const claim=(worker,generation,name=project)=>host.claim('Vertin',name,worker,generation,'a'.repeat(64),undefined,undefined,undefined,undefined,1).job;
  assert.equal(claim(randomUUID()),null);
  const start=(message='Original foreground',parent=root)=>{
    const {session}=host.createTask(parent,randomUUID(),'a'.repeat(64));
    const created=host.send(session,message,randomUUID(),undefined,{interactive:true});
    return {session,id:created.id};
  };
  const bench=(session,actor=owner,page)=>host.workbench(session,undefined,false,page,true,actor,true);
  const add=(task,message)=>{
    const id=randomUUID();
    assert.equal(host.workbenchEnqueue(owner,task.session,id,task.id,message).state,'queued');
    return id;
  };
  const finish=(job,worker,seq=1)=>host.update('Vertin',job,{kind:'completed',worker,seq,text:'Ordinary terminal'});
  const reopen=()=>{
    const reloaded=new StateStore(store.dataDir);
    cleanup(()=>reloaded.close());
    return configured(reloaded);
  };
  return {store,host,root,claim,start,bench,add,finish,reopen};
}

test('reorder keeps original admissions, rotates the shared CAS, and picks same and cross-session effective heads',async t=>{
  const f=await coreFixture(t), a=f.start('Task A foreground'), b=f.start('Task B foreground');
  const aWorker=randomUUID(), bWorker=randomUUID();
  assert.equal(f.claim(aWorker).id,a.id);
  assert.equal(f.claim(bWorker).id,b.id);
  const a1=f.add(a,'A first'), b1=f.add(b,'B first'), a2=f.add(a,'A second'), a3=f.add(a,'A third'), b2=f.add(b,'B second');
  const otherProject='Another installed project';
  const {sessions}=f.host.ensureProject(otherProject);
  assert.equal(f.claim(randomUUID(),undefined,otherProject),null);
  const independent=f.start('Independent front',sessions.Vertin), independentWorker=randomUUID();
  assert.equal(f.claim(independentWorker,undefined,otherProject).id,independent.id);
  const outside=f.add(independent,'Separate project input');
  const admissionRows=()=>f.store.db.prepare('SELECT * FROM harness_queue_commands ORDER BY admissionOrder').all();
  const admitted=admissionRows();
  const readA=()=>f.bench(a.session).queueReorder;
  const before=f.bench(a.session), initial=before.queueReorder, originalDelete=before.queueDelete.items[0];
  assert.equal(before.capabilities.managedQueueReorderVersion,1);
  assert.equal(f.bench(a.session,'other-owner').queueReorder,undefined);
  assert.equal(f.bench(a.session,owner,{beforeTurn:1}).queueReorder,undefined);
  assert.equal(f.bench(f.root).queueReorder,undefined);
  assert.deepEqual(initial.items,[{queueItemId:a1},{queueItemId:a2},{queueItemId:a3}]);
  assert.deepEqual(initial.segments[0].itemIds,[a1,a2,a3]);
  assert.equal(initial.segments[0].endBeforeQueueItemId,null);
  assert.equal(initial.queueVersion,before.queueDelete.queueVersion);
  const key=makeIntent(initial,initial.segments[0],a3,a1), nonce=randomUUID();
  assert.throws(()=>f.host.workbenchQueueReorderReceipt(owner,a.session,nonce,queueReorderInput(nonce,key)),notFound);
  assert.throws(()=>f.host.workbenchQueueReorder('other-owner',a.session,nonce,key),notFound);
  assert.throws(()=>f.host.workbenchQueueReorder(owner,b.session,nonce,key),notFound);
  assert.throws(()=>f.host.workbenchQueueReorder(owner,a.session,nonce,{...key,beforeQueueItemId:b1}),notFound);
  assert.throws(()=>f.host.workbenchQueueReorder(owner,independent.session,nonce,key),notFound);
  assert.throws(()=>f.host.workbenchQueueReorder(owner,a.session,nonce,{...key,beforeQueueItemId:outside}),notFound);
  assert.throws(()=>f.host.workbenchQueueReorder(owner,a.session,a2,key),{code:'project_queue_reorder_conflict',status:409});
  const setLease=f.store.db.prepare('UPDATE harness_jobs SET lease=? WHERE id=?');
  setLease.run(randomUUID(),a.id);
  assert.throws(()=>f.host.workbenchQueueReorder(owner,a.session,nonce,key),stale);
  setLease.run(aWorker,a.id);
  f.store.db.prepare('INSERT INTO harness_worker_generations VALUES(?,?)').run('Vertin',randomUUID());
  assert.throws(()=>f.host.workbenchQueueReorder(owner,a.session,nonce,key),stale);
  f.store.db.prepare('DELETE FROM harness_worker_generations WHERE assistant=?').run('Vertin');
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM harness_queue_mutation_commands').get().n,0);

  const moved=f.host.workbenchQueueReorder(owner,a.session,nonce,key);
  assert.equal(moved.disposition,'reordered');
  assert.notEqual(moved.queueVersion,initial.queueVersion);
  assert.deepEqual(readA().items,[{queueItemId:a3},{queueItemId:a1},{queueItemId:a2}]);
  assert.deepEqual(f.bench(a.session).queueCommands.map(row=>row.commandId),[a3,a1,a2]);
  assert.deepEqual(f.bench(b.session).queueReorder.items,[{queueItemId:b1},{queueItemId:b2}]);
  assert.equal(f.store.turns(a.session).length,1);
  assert.equal(f.store.turns(b.session).length,1);
  assert.deepEqual(admissionRows(),admitted);
  assert.equal(f.bench(a.session).queueDelete.queueVersion,moved.queueVersion);
  assert.throws(()=>f.host.workbenchQueueDelete(owner,a.session,randomUUID(),{version:1,queueItemId:originalDelete.queueItemId,
    expectedQueueVersion:initial.queueVersion,expectedItemVersion:originalDelete.itemVersion,expectedPausedBatchVersion:null,
    observation:originalDelete.observation}),{code:'project_queue_delete_stale',status:409});
  assert.throws(()=>f.host.workbenchQueueDelete(owner,a.session,nonce,{version:1,queueItemId:originalDelete.queueItemId,
    expectedQueueVersion:initial.queueVersion,expectedItemVersion:originalDelete.itemVersion,expectedPausedBatchVersion:null,
    observation:originalDelete.observation}),{code:'project_queue_delete_not_found',status:404});
  assert.throws(()=>f.host.workbenchQueueReorder(owner,a.session,nonce,{...key,beforeQueueItemId:a2}),
    {code:'project_queue_reorder_conflict',status:409});
  assert.deepEqual(f.reopen().workbenchQueueReorderReceipt(owner,a.session,nonce,queueReorderInput(nonce,key)),moved);

  const after=readA();
  const noMove=f.host.workbenchQueueReorder(owner,a.session,randomUUID(),makeIntent(after,after.segments[0],a3,a1));
  assert.equal(noMove.disposition,'unchanged');assert.equal(noMove.queueVersion,after.queueVersion);
  const back=f.host.workbenchQueueReorder(owner,a.session,randomUUID(),makeIntent(after,after.segments[0],a3,null));
  assert.deepEqual(visibleIds(readA()),[a1,a2,a3]);
  assert.notEqual(back.queueVersion,initial.queueVersion);
  assert.throws(()=>f.host.workbenchQueueReorder(owner,a.session,randomUUID(),key),stale);
  assert.deepEqual(f.host.workbenchQueueReorder(owner,a.session,nonce,key),moved);
  const last=readA();
  f.host.workbenchQueueReorder(owner,a.session,randomUUID(),makeIntent(last,last.segments[0],a3,a1));
  f.finish(a.id,aWorker);f.finish(b.id,bWorker);
  assert.equal(f.bench(a.session).queueReorder.segments.length,0);
  for (const [session,id,text] of [[a.session,a3,'A third'],[b.session,b1,'B first'],[a.session,a1,'A first'],
    [a.session,a2,'A second'],[b.session,b2,'B second']]) {
    const lease=randomUUID(), job=f.claim(lease);
    assert.equal(job.instruction,text);assert.equal(f.store.messageRequest(session,id).turn.id,job.id);
    f.finish(job.id,lease);
  }
  assert.equal(f.claim(randomUUID()),null);
  assert.equal(f.store.messageRequest(independent.session,outside),undefined);
  f.finish(independent.id,independentWorker);
  const outsideLease=randomUUID(), separate=f.claim(outsideLease,undefined,otherProject);
  assert.equal(separate.instruction,'Separate project input');
  assert.equal(f.store.messageRequest(independent.session,outside).turn.id,separate.id);
  f.finish(separate.id,outsideLease);
  assert.deepEqual(f.host.workbenchQueueReorderReceipt(owner,a.session,nonce),moved);
});

test('a pending Guide reservation cuts visible segments and converts into its original slot',async t=>{
  const f=await coreFixture(t), job=f.start(), lease=randomUUID();
  assert.equal(f.claim(lease).id,job.id);
  const window={task:job.session,job:job.id,lease,session:randomUUID(),turn:1,generation:randomUUID()};
  f.host.update('Vertin',job.id,{worker:lease,kind:'heartbeat',guideWindow:window});
  const a=f.add(job,'First ordinary'), b=f.add(job,'Second ordinary'), guide=randomUUID();
  assert.equal(f.host.workbenchGuide(owner,job.session,guide,job.id,'Original reserved Guide',true).state,'queued');
  const c=f.add(job,'Fourth ordinary'), d=f.add(job,'Fifth ordinary');
  const read=f.bench(job.session).queueReorder;
  assert.deepEqual(visibleIds(read),[a,b,c,d]);
  const [first,later]=read.segments;
  assert.deepEqual(first.itemIds,[a,b]);assert.equal(Object.hasOwn(first,'endBeforeQueueItemId'),false);
  assert.deepEqual(later.itemIds,[c,d]);assert.equal(later.endBeforeQueueItemId,null);
  for (const target of [c,null]) assert.throws(()=>f.host.workbenchQueueReorder(owner,job.session,randomUUID(),makeIntent(read,first,a,target)),blocked);
  assert.equal(f.host.workbenchQueueReorder(owner,job.session,randomUUID(),makeIntent(read,first,b,a)).disposition,'reordered');
  f.host.update('Vertin',job.id,{worker:lease,kind:'heartbeat',guideWindow:null});
  f.finish(job.id,lease);
  const snapshot=f.bench(job.session);
  assert.deepEqual(visibleIds(snapshot.queueReorder),[b,a,guide,c,d]);
  assert.equal(snapshot.guideCommands.some(item=>item.commandId===guide),false);
  assert.equal(f.host.workbenchGuideReceipt(owner,job.session,guide).delivery,'queue');
  assert.equal(f.store.db.prepare('SELECT admissionOrder FROM harness_queue_commands WHERE commandId=?').get(guide).admissionOrder,
    f.store.db.prepare('SELECT admissionOrder FROM harness_guide_queue_admissions WHERE commandId=?').get(guide).admissionOrder);
  assert.equal(f.store.db.prepare('SELECT 1 FROM harness_queue_effective_order WHERE commandId=?').get(guide),undefined);
});

test('Stop preserves the rebased order, and Delete and Continue retain the original proof fence',async t=>{
  const f=await coreFixture(t), task=f.start(), worker=randomUUID();
  const grant=f.claim(worker).queueStopProof;
  assert(grant);
  const a=f.add(task,'Original A'), b=f.add(task,'Original B'), c=f.add(task,'Original C');
  const before=f.bench(task.session).queueReorder;
  f.host.workbenchQueueReorder(owner,task.session,randomUUID(),makeIntent(before,before.segments[0],a,null));
  const reordered=f.bench(task.session);
  assert.deepEqual(visibleIds(reordered.queueReorder),[b,c,a]);
  const oldIntent=makeIntent(reordered.queueReorder,reordered.queueReorder.segments[0],c,b);
  const stop=randomUUID();
  assert.equal(f.host.workbenchStop(owner,task.session,stop,task.id).disposition,'stoppedByCommand');
  assert.deepEqual(f.store.db.prepare('SELECT commandId FROM harness_queue_stop_members WHERE stopId=? ORDER BY rowid').all(stop)
    .map(row=>row.commandId),[b,c,a]);
  const held=f.bench(task.session);
  assert.equal(held.queuePolicy.canResume,false);
  assert.deepEqual(visibleIds(held.queueReorder),[b,c,a]);assert.deepEqual(held.queueReorder.segments,[]);
  assert.throws(()=>f.host.workbenchQueueReorder(owner,task.session,randomUUID(),oldIntent),stale);
  assert.equal(f.claim(randomUUID()),null);
  const item=held.queueDelete.items.find(row=>row.queueItemId===b);
  f.host.workbenchQueueDelete(owner,task.session,randomUUID(),{version:1,queueItemId:b,
    expectedQueueVersion:held.queueDelete.queueVersion,expectedItemVersion:item.itemVersion,
    expectedPausedBatchVersion:item.pausedBatchVersion,observation:item.observation});
  assert.deepEqual(visibleIds(f.bench(task.session).queueReorder),[c,a]);
  assert.equal(f.claim(randomUUID()),null);
  f.host.queueWorkerExit(task.id,{worker,sessionId:task.session,launchNonce:grant.launchNonce,generation:grant.generation,proofVersion:1});
  assert.throws(()=>f.host.workbenchQueueResume(owner,task.session,randomUUID(),held.queuePolicy.queueVersion),
    {code:'project_queue_resume_stale',status:409});
  const proven=f.bench(task.session);
  assert.equal(proven.queuePolicy.canResume,true);
  assert.equal(f.host.workbenchQueueResume(owner,task.session,randomUUID(),proven.queuePolicy.queueVersion).disposition,'armed');
  for (const [id,text] of [[c,'Original C'],[a,'Original A']]) {
    const lease=randomUUID(), claimed=f.claim(lease);
    assert.equal(claimed.instruction,text);assert.equal(f.store.messageRequest(task.session,id).turn.id,claimed.id);
    f.finish(claimed.id,lease);
  }
  assert.equal(f.claim(randomUUID()),null);
});

test('old installation watermarks, incomplete segments, and bounded reorder proofs stay distinct',async t=>{
  const f=await coreFixture(t), job=f.start(), worker=randomUUID();
  assert.equal(f.claim(worker).id,job.id);
  const a=f.add(job,'Initial A'),b=f.add(job,'Initial B');
  const db=f.store.db, hash='b'.repeat(64);
  // Old SQLite stores had no override tables. The retained Guide reservation also sets the admission floor.
  const oldGuide=randomUUID();
  db.prepare('INSERT INTO harness_guide_queue_admissions(commandId,admissionOrder,context) VALUES(?,?,?)').run(oldGuide,40,'prior');
  db.exec('DROP TABLE harness_queue_effective_order; DROP TABLE harness_queue_order_revision; UPDATE harness_queue_admission_order SET lastOrder=0');
  initializeProjectChatSchema(db);initializeProjectChatSchema(db);
  assert.equal(db.prepare('SELECT lastOrder FROM harness_queue_admission_order').get().lastOrder,40);
  const c=f.add(job,'New C');
  assert.equal(db.prepare('SELECT admissionOrder FROM harness_queue_commands WHERE commandId=?').get(c).admissionOrder,41);
  const rows=db.prepare('SELECT *,admissionOrder AS effectiveOrder FROM harness_queue_commands ORDER BY admissionOrder').all();
  const slots=rows.map(row=>({kind:'queue',order:row.admissionOrder,row,convertedGuide:false}));
  const foreground={execution:job.id,lease:worker,generation:null};
  assert.deepEqual(queueReorderSegments(slots,new Set([a,b]),foreground,()=>true),[]);
  const ids=new Set([a,b,c]);
  const [bounded]=queueReorderSegments(slots,ids,foreground,row=>row.commandId!==c);
  assert.equal(bounded.endBeforeQueueItemId,c);
  const [segment]=queueReorderSegments(slots,ids,foreground,()=>true);
  let now=120_100;
  const authority=new ProjectQueueReorderAuthority(db,()=>now);
  const scope={actor:owner,sessionId:job.session,project,context:rows[0].context,generation:null};
  const issued=authority.issue(scope,hash,segment);
  const action=randomUUID(), key=queueReorderInput(action,makeIntent({queueVersion:hash},issued,b,a));
  now=issued.expiresAt-1;
  assert.doesNotThrow(()=>authority.verifyNew(scope,key));
  assert.throws(()=>authority.unsubmitted(scope,action,key),notFound);
  assert.throws(()=>new ProjectQueueReorderAuthority(db,()=>now).verifyNew(scope,key),{code:'project_queue_reorder_expired',status:409});
  now=issued.expiresAt;
  assert.throws(()=>authority.verifyNew(scope,key),{code:'project_queue_reorder_expired',status:409});
  assert.deepEqual(authority.unsubmitted(scope,action,key),{version:1,commandId:action,sessionId:job.session,queueItemId:b,
    beforeQueueItemId:a,expectedQueueVersion:hash,expectedSegmentVersion:segment.segmentVersion,disposition:'notApplied',reason:'observationExpired'});
  assert.equal(db.prepare('SELECT count(*) n FROM harness_queue_mutation_commands').get().n,0);
});

async function pairedFixture(t) {
  const {config,store,cleanup}=await fixture(t,{MUSE_PAIRING_TOKEN:pairingToken});
  const makeHandler=database=>{
    const saved=Object.fromEntries(Object.keys(env).map(key=>[key,process.env[key]]));
    try {
      Object.assign(process.env,env);
      return apiHandler({...config,ownerId:owner},new ConversationService(database,{},createLogger([],()=>{})));
    } finally {
      for (const [key,value] of Object.entries(saved)) {
        if (value===undefined) delete process.env[key]; else process.env[key]=value;
      }
    }
  };
  let handler=makeHandler(store);
  const dropPost=new Map();
  const server=createServer((req,res)=>{
    const dropped=req.method==='POST' && dropPost.get(req.url);
    if (dropped) {
      dropPost.delete(req.url);
      res.end=body=>{
        dropped.resolve({status:res.statusCode,body:JSON.parse(String(body))});
        res.destroy();
        return res;
      };
    }
    void handler(req,res);
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  cleanup(()=>new Promise(resolve=>{server.closeAllConnections();server.close(resolve);}));
  const origin='http://127.0.0.1:'+server.address().port;
  const http=async (method,path,body,headers=actorHeader)=>{
    const response=await fetch(origin+path,{method,headers:{'content-type':'application/json',...headers},
      ...(body===undefined?{}:{body:JSON.stringify(body)})});
    return {status:response.status,body:await response.json()};
  };
  const claim=(worker=randomUUID())=>http('POST','/v1/harness/Vertin/claim',{project,worker,affinity:'a'.repeat(64)},workerHeader);
  assert.equal((await claim()).body.job,null);
  const root=ownedRoot(store);
  const start=async()=>{
    const created=await http('POST',benchPath(root)+'/tasks?project='+encodeURIComponent(project),
      {requestId:randomUUID(),fingerprint:'d'.repeat(64),modelVersion:'1',planEnabled:false});
    assert.equal(created.status,200,JSON.stringify(created));
    const session=created.body.session;
    const first=await http('POST','/v1/sessions/'+session+'/messages',{requestId:randomUUID(),message:'Original ordinary foreground'});
    assert.equal(first.status,202,JSON.stringify(first));
    return {session,id:first.body.id};
  };
  const append=async (job,message)=>{
    const id=randomUUID();
    const reply=await http('POST',admissionPath(job.session,id),{expectedForegroundExecutionId:job.id,message});
    assert.equal(reply.status,200,JSON.stringify(reply));
    return id;
  };
  const reopen=()=>{
    const fresh=new StateStore(config.dataDir);
    cleanup(()=>fresh.close());handler=makeHandler(fresh);
    return fresh;
  };
  const loseNextPost=path=>{
    const result=Promise.withResolvers();dropPost.set(path,result);return result.promise;
  };
  return {origin,store,root,claim,start,http,append,reopen,loseNextPost,request:(...args)=>request(handler,...args)};
}

const intentHeaders=body=>({...actorHeader,'x-sonetto-queue-reorder-intent':Buffer.from(JSON.stringify(body)).toString('base64url')});

test('ordinary paired HTTP guards exact headers, racing original actions, and cold read-only receipts',async t=>{
  const f=await pairedFixture(t), job=await f.start();
  assert.equal((await f.claim()).body.job.id,job.id);
  const a=await f.append(job,'Original A'), b=await f.append(job,'Original B'), c=await f.append(job,'Original C');
  const bench=benchPath(job.session), snapshot=await f.http('GET',bench+'?history=1');
  assert.equal(snapshot.body.capabilities.managedQueueReorderVersion,1);
  const read=snapshot.body.queueReorder;
  assert.deepEqual(read.items,[{queueItemId:a},{queueItemId:b},{queueItemId:c}]);
  const action=randomUUID(), path=actionPath(job.session,action), intent=makeIntent(read,read.segments[0],c,a);
  assert.deepEqual(await f.http('GET',path,undefined,intentHeaders(intent)),{status:404,body:{error:'project_queue_reorder_not_found'}});
  assert.deepEqual(await f.http('POST',path,intent,{}),{status:401,body:{error:'pairing_required'}});
  assert.equal((await f.http('POST',path,intent,intentHeaders(intent))).status,400);
  assert.equal((await f.http('GET',path+'?extra=1',undefined,intentHeaders(intent))).status,400);
  assert.equal((await f.http('GET',path,undefined,{...actorHeader,'x-sonetto-queue-reorder-intent':'a'.repeat(4097)})).status,400);
  assert.equal((await f.request('GET',path,undefined,{...intentHeaders(intent),'content-length':'1'})).status,400);
  const alternative=makeIntent(read,read.segments[0],a,null), other=randomUUID();
  const direct=await Promise.all([f.http('POST',path,intent),f.http('POST',actionPath(job.session,other),alternative)]);
  assert.deepEqual(direct.map(result=>result.status).sort(),[200,409]);
  const winner=direct[0].status===200?0:1, winnerPath=winner===0?path:actionPath(job.session,other), winnerIntent=winner===0?intent:alternative;
  const [applied,rejected]=[direct[winner],direct[1-winner]];
  assert.equal(rejected.body.error,'project_queue_reorder_stale');
  assert.equal(applied.body.disposition,'reordered');
  assert.equal(applied.body.queueItemId,winnerIntent.queueItemId);
  assert.equal(applied.body.beforeQueueItemId,winnerIntent.beforeQueueItemId);
  assert.equal(applied.body.expectedQueueVersion,winnerIntent.expectedQueueVersion);
  assert.equal(applied.body.expectedSegmentVersion,winnerIntent.expectedSegmentVersion);
  assert.equal(f.store.turns(job.session).length,1);
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM harness_queue_mutation_commands').get().n,1);
  const fresh=f.reopen();
  assert.deepEqual(await f.http('GET',winnerPath,undefined,intentHeaders(winnerIntent)),applied);
  assert.deepEqual(await f.http('GET',winnerPath),applied);
  assert.equal((await f.http('GET',winnerPath,undefined,intentHeaders(winner===0?alternative:intent))).status,409);
  assert.equal(fresh.db.prepare('SELECT count(*) n FROM harness_queue_mutation_commands').get().n,1);
  assert.deepEqual(visibleIds((await f.http('GET',bench)).body.queueReorder),winner===0?[c,a,b]:[b,c,a]);
  fresh.archiveSession(job.session,true,fresh.session(job.session).version);
  assert.equal((await f.http('GET',winnerPath,undefined,intentHeaders(winnerIntent))).status,404);
});

test('real SDK consumes explicit HTTP reordered inputs once, after the original worker and H reopen',{
  timeout:90_000,skip:process.env.SONETTO_TEST_REORDER_SDK!=='1',
},async t=>{
  if (!await stdioAllowed(t)) return;
  const f=await pairedFixture(t), task=await f.start();
  const work=join(f.store.dataDir,'reorder-work'), sessions=join(f.store.dataDir,'reorder-sdk');
  await mkdir(work);
  await writeFile(join(work,'fixture.txt'),'Synthetic fixture file');
  const requests=[], release=Promise.withResolvers();
  const relay=createServer(async(req,res)=>{
    if (req.url!=='/v1/chat/completions') {res.writeHead(404).end();return;}
    requests.push(JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString()));
    if (requests.length===1) await release.promise;
    res.writeHead(200,{'content-type':'text/event-stream'});
    const emit=(delta,finish_reason=null)=>res.write('data: '+JSON.stringify({id:'reorder-sdk-fixture',object:'chat.completion.chunk',
      created:1,model:'deepseek-v4.1-flash',choices:[{index:0,delta,finish_reason}]})+'\n\n');
    emit({role:'assistant',content:'Ordinary SDK completed'});emit({},'stop');res.end('data: [DONE]\n\n');
  });
  await new Promise(resolve=>relay.listen(0,'127.0.0.1',resolve));
  t.after(()=>{release.resolve();relay.closeAllConnections();return new Promise(resolve=>relay.close(resolve));});
  const base=Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^MUSE_|^DEEPSEEK_API_KEY$/i.test(key)));
  const run=()=>promisify(execFile)(process.execPath,['harness/chat-worker.mjs','Vertin',work,'--once'],{
    timeout:30_000,env:{...base,MUSE_HARNESS_PROJECT:project,MUSE_HARNESS_CHAT_URL:f.origin,MUSE_HARNESS_WORKER_TOKEN:workerToken,
      MUSE_HARNESS_SESSION_ROOT:sessions,MUSE_HARNESS_PROFILE:'product',MUSE_LLM_API_KEY:'fixture',
      MUSE_LLM_MODEL:'deepseek-v4.1-flash',MUSE_LLM_BASE_URL:'http://127.0.0.1:'+relay.address().port,TMPDIR:f.store.dataDir},
  });
  const original=run();void original.catch(()=>{});
  const names=['Original SDK queue alpha','Original SDK queue beta','Original SDK queue gamma'];
  const bench=benchPath(task.session), action=randomUUID(), path=actionPath(task.session,action);
  let ids, intent, receipt;
  try {
    await Promise.race([until(()=>requests.length===1,15_000),original.then(({stdout,stderr})=>assert.fail(stdout+stderr))]);
    ids=[];
    for (const text of names) ids.push(await f.append(task,text));
    const observed=(await f.http('GET',bench)).body.queueReorder;
    intent=makeIntent(observed,observed.segments[0],ids[2],ids[0]);
    const lost=f.loseNextPost(path);
    await assert.rejects(f.http('POST',path,intent),/fetch failed/);
    receipt=await lost;
    assert.equal(receipt.status,200,JSON.stringify(receipt));
    assert.equal(receipt.body.disposition,'reordered');
    assert.deepEqual(visibleIds((await f.http('GET',bench)).body.queueReorder),[ids[2],ids[0],ids[1]]);
    assert.equal(f.store.turns(task.session).length,1); assert.equal(requests.length,1);
  } finally {release.resolve();await original;}
  const fresh=f.reopen();
  assert.deepEqual(await f.http('GET',path,undefined,intentHeaders(intent)),receipt);
  for (const [index,item] of [2,0,1].entries()) {
    const result=await run();
    assert.match(result.stdout,/"status":"completed"/,result.stderr);
    const input=requests[index+1].messages.filter(message=>message.role==='user').at(-1);
    assert.ok(JSON.stringify(input).includes(names[item]));
    const admission=await f.http('GET',admissionPath(task.session,ids[item]));
    assert.equal(admission.body.state,'promoted');
    assert.equal(admission.body.foregroundExecutionId,task.id);
    assert.equal(fresh.messageRequest(task.session,ids[item]).turn.id,admission.body.turnId);
  }
  assert.equal(requests.length,4);assert.equal(fresh.turns(task.session).length,4);
  assert.equal(fresh.db.prepare('SELECT count(*) n FROM harness_queue_mutation_commands').get().n,1);
});
