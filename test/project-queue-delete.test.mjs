import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { apiHandler } from '../dist/server.js';
import { ConversationService } from '../dist/conversation.js';
import { createLogger } from '../dist/logger.js';
import { ProjectHarnessChat } from '../dist/project-harness-chat.js';
import { initializeProjectChatSchema } from '../dist/project-harness-schema.js';
import { ProjectQueueDeleteAuthority } from '../dist/project-queue-delete.js';
import { StateStore } from '../dist/state.js';
import { fixture, request } from './helpers.mjs';

const actor='queue-owner', project='Queue delete fixture';
const env={MUSE_HARNESS_PROJECT:project,MUSE_HARNESS_SONETTO_TOKEN:'s'.repeat(43),MUSE_HARNESS_VERTIN_TOKEN:'v'.repeat(43)};
const code=(code,status)=>({code,status});
const notFound=code('project_queue_delete_not_found',404);
const stale=code('project_queue_delete_stale',409);
const removed=code('project_queue_item_deleted',410);

function configured(store,owner=actor) {
  return ProjectHarnessChat.configured(store,env,'UTC',undefined,undefined,undefined,false,owner);
}

async function queueFixture(t) {
  const {store,cleanup}=await fixture(t);
  const host=configured(store);
  const root=store.db.prepare("SELECT session FROM harness_chats WHERE project=? AND assistant='Vertin'").get(project).session;
  const claim=(worker,generation)=>host.claim('Vertin',project,worker,generation,'a'.repeat(64),undefined,undefined,undefined,undefined,1).job;
  assert.equal(claim(randomUUID()),null);
  const start=(plan=false)=>{
    const {session}=host.createTask(root,randomUUID(),'a'.repeat(64),'1',undefined,plan);
    const turn=host.send(session,plan?'/plan Fixture plan':'Original execution',randomUUID(),undefined,{interactive:true});
    return {session,id:turn.id};
  };
  const bench=(session,enabled=true,owner=actor,page)=>host.workbench(session,undefined,false,page,true,owner,enabled);
  const forItem=(session,id)=>{
    const {queueDelete}=bench(session);
    const item=queueDelete.items.find(({queueItemId})=>queueItemId===id);
    assert(item,`missing queue delete authority for ${id}`);
    return {version:1,queueItemId:id,expectedQueueVersion:queueDelete.queueVersion,expectedItemVersion:item.itemVersion,
      expectedPausedBatchVersion:item.pausedBatchVersion,observation:item.observation};
  };
  const add=({session,id},message)=>{
    const nonce=randomUUID();
    assert.equal(host.workbenchEnqueue(actor,session,nonce,id,message).state,'queued');
    return nonce;
  };
  const finish=(job,worker,seq=1)=>host.update('Vertin',job,{kind:'completed',worker,seq,text:'Ordinary terminal'});
  const reopen=(owner=actor)=>{
    const again=new StateStore(store.dataDir);
    cleanup(()=>again.close());
    return configured(again,owner);
  };
  return {store,host,root,claim,start,bench,forItem,add,finish,reopen};
}

test('the original FIFO tombstone survives replay, owner changes and a racing claim',async t=>{
  const f=await queueFixture(t), task=f.start(), worker=randomUUID();
  assert.equal(f.claim(worker).id,task.id);
  const ids=['first','discard only this','last','also discard'].map(message=>f.add(task,message));
  assert.equal(f.bench(task.session,false).capabilities.managedQueueDeleteVersion,undefined);
  assert.equal(f.bench(task.session,true,'other-owner').queueDelete,undefined);
  assert.equal(f.bench(task.session,true,actor,{beforeTurn:1}).queueDelete,undefined);
  const old=f.forItem(task.session,ids[1]), oldLast=f.forItem(task.session,ids[3]), action=randomUUID();
  const original=f.store.db.prepare('SELECT * FROM harness_queue_commands WHERE commandId=?').get(ids[1]);
  assert.throws(()=>f.host.workbenchQueueDeleteReceipt(actor,task.session,action,old.observation),notFound);
  assert.throws(()=>f.host.workbenchQueueDelete('other-owner',task.session,action,old),notFound);
  assert.throws(()=>f.host.workbenchQueueDelete(actor,f.root,action,old),notFound);
  assert.equal(f.bench(task.session).capabilities.managedQueueDeleteVersion,1);
  assert.deepEqual(f.bench(task.session).queueDelete,f.bench(task.session,true,actor,{}).queueDelete);
  assert.throws(()=>f.host.workbenchQueueDelete(actor,task.session,action,{...old,observation:old.observation.slice(0,-2)+'aa'}),
    {code:'invalid_project_queue_delete'});

  const deleted=f.host.workbenchQueueDelete(actor,task.session,action,old);
  assert.equal(deleted.disposition,'deleted');
  assert.equal(deleted.pausedBatchVersion,null);
  assert.notEqual(deleted.queueVersion,old.expectedQueueVersion);
  assert.deepEqual({...f.store.db.prepare('SELECT * FROM harness_queue_commands WHERE commandId=?').get(ids[1])},
    {...original,state:'deleted'});
  assert.equal(f.store.turns(task.session).length,1);
  assert.deepEqual(f.bench(task.session).queueCommands.map(item=>item.commandId),[ids[0],ids[2],ids[3]]);
  assert.throws(()=>f.host.workbenchQueueDelete(actor,task.session,randomUUID(),oldLast),stale);
  assert.throws(()=>f.host.workbenchQueueDelete(actor,task.session,action,{...old,queueItemId:ids[2]}),
    {code:'project_queue_delete_conflict',status:409});
  assert.deepEqual(f.reopen().workbenchQueueDeleteReceipt(actor,task.session,action,old.observation),deleted);
  assert.throws(()=>f.reopen('other-owner').workbenchQueueDeleteReceipt('other-owner',task.session,action,old.observation),notFound);
  assert.deepEqual(f.host.workbenchQueueDelete(actor,task.session,action,old),deleted);

  assert.throws(()=>f.host.workbenchQueueReceipt(actor,task.session,ids[1]),removed);
  assert.deepEqual(f.host.workbenchQueueReceipt(actor,task.session,ids[1],true),{
    commandId:ids[1],sessionId:task.session,foregroundExecutionId:task.id,admittedAt:original.admittedAt,state:'deleted',
  });
  assert.throws(()=>f.host.workbenchEnqueue(actor,task.session,ids[1],task.id,original.message),removed);
  assert.throws(()=>f.host.workbenchEnqueue(actor,task.session,ids[1],task.id,'another message'),
    {code:'project_queue_command_conflict',status:409});

  const claimFirst=f.forItem(task.session,ids[0]);
  f.finish(task.id,worker);
  const secondLease=randomUUID(), promoted=f.claim(secondLease);
  assert.equal(promoted.instruction,'first');
  assert.throws(()=>f.host.workbenchQueueDelete(actor,task.session,randomUUID(),claimFirst),stale);
  f.host.workbenchQueueDelete(actor,task.session,randomUUID(),f.forItem(task.session,ids[3]));
  f.finish(promoted.id,secondLease);
  const lastLease=randomUUID(), last=f.claim(lastLease);
  assert.equal(last.instruction,'last');
  f.finish(last.id,lastLease);
  assert.equal(f.claim(randomUUID()),null);
  assert.equal(f.store.messageRequest(task.session,ids[1]),undefined);
  assert.throws(()=>f.host.send(task.session,original.message,ids[1],undefined,{interactive:true}),
    {code:'project_queue_command_conflict',status:409});
  assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM harness_queue_mutation_commands').get().n,2);
});

test('an unarmed Stop batch only rotates the selected deletion and keeps its original proof',async t=>{
  const f=await queueFixture(t), task=f.start(), worker=randomUUID();
  const claim=f.claim(worker);
  assert(claim.queueStopProof);
  const ids=['drop held head','held second','held third'].map(message=>f.add(task,message));
  const stopId=randomUUID();
  assert.equal(f.host.workbenchStop(actor,task.session,stopId,task.id).disposition,'stoppedByCommand');
  const first=f.forItem(task.session,ids[0]);
  const attempt=f.store.db.prepare('SELECT * FROM harness_queue_stop_attempts WHERE job=? AND lease=?').get(task.id,worker);
  assert.equal(attempt.exited,0);
  const result=f.host.workbenchQueueDelete(actor,task.session,randomUUID(),first);
  assert.notEqual(result.pausedBatchVersion,first.expectedPausedBatchVersion);
  assert.deepEqual(f.store.db.prepare('SELECT * FROM harness_queue_stop_attempts WHERE job=? AND lease=?').get(task.id,worker),attempt);
  assert.equal(f.store.db.prepare('SELECT armed FROM harness_queue_stop_batches WHERE stopId=?').get(stopId).armed,0);
  assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM harness_queue_stop_members WHERE stopId=?').get(stopId).n,3);
  assert.equal(f.bench(task.session).queuePolicy.canResume,false);
  assert.equal(f.claim(randomUUID()),null);
  assert.equal(f.store.turns(task.session).length,1);
  assert.throws(()=>f.host.workbenchQueueResume(actor,task.session,randomUUID(),first.expectedPausedBatchVersion),
    {code:'project_queue_resume_stale'});
  const beforeProof=f.forItem(task.session,ids[1]);
  const {generation,launchNonce}=claim.queueStopProof;
  assert.deepEqual(f.host.queueWorkerExit(task.id,{worker,sessionId:task.session,generation,launchNonce,proofVersion:1}),{accepted:true});
  assert.throws(()=>f.host.workbenchQueueDelete(actor,task.session,randomUUID(),beforeProof),stale);
  assert.equal(f.bench(task.session).queuePolicy.canResume,true);
  const beforeGeneration=f.forItem(task.session,ids[2]);
  f.store.db.prepare('INSERT INTO harness_worker_generations VALUES(?,?)').run('Vertin',randomUUID());
  assert.throws(()=>f.host.workbenchQueueDelete(actor,task.session,randomUUID(),beforeGeneration),stale);
  assert.equal(f.bench(task.session).queueDelete.items.length,0);
  f.store.db.prepare('DELETE FROM harness_worker_generations WHERE assistant=?').run('Vertin');

  f.host.workbenchQueueDelete(actor,task.session,randomUUID(),f.forItem(task.session,ids[2]));
  const after=f.bench(task.session);
  assert.deepEqual(after.queueCommands.map(item=>[item.commandId,item.state]),[[ids[1],'held']]);
  const arm=f.host.workbenchQueueResume(actor,task.session,randomUUID(),after.queuePolicy.queueVersion);
  assert.equal(arm.disposition,'armed');
  const lease=randomUUID(), only=f.claim(lease);
  assert.equal(only.instruction,'held second');
  f.finish(only.id,lease);
  assert.equal(f.claim(randomUUID()),null);
  assert.deepEqual(f.store.db.prepare('SELECT state FROM harness_queue_commands ORDER BY admissionOrder').all().map(row=>row.state),
    ['deleted','promoted','deleted']);

  const next=f.host.send(task.session,'Another foreground run',randomUUID(),undefined,{interactive:true});
  const nextLease=randomUUID(), nextGrant=f.claim(nextLease).queueStopProof;
  const finalItem=f.add({session:task.session,id:next.id},'Only item in the next paused batch');
  const nextStop=randomUUID();
  assert.equal(f.host.workbenchStop(actor,task.session,nextStop,next.id).disposition,'stoppedByCommand');
  const onlyHeld=f.forItem(task.session,finalItem);
  const empty=f.host.workbenchQueueDelete(actor,task.session,randomUUID(),onlyHeld);
  assert.notEqual(empty.pausedBatchVersion,onlyHeld.expectedPausedBatchVersion);
  assert.equal(f.bench(task.session).queuePolicy,undefined);
  assert.deepEqual(f.host.queueWorkerExit(next.id,{worker:nextLease,sessionId:task.session,...nextGrant,proofVersion:1}),{accepted:true});
  assert.equal(f.store.db.prepare('SELECT armed FROM harness_queue_stop_batches WHERE stopId=?').get(nextStop).armed,0);
  assert.equal(f.claim(randomUUID()),null);
});

test('a converted Guide keeps its terminal original route and never resumes as a Guide',async t=>{
  const f=await queueFixture(t), task=f.start(), worker=randomUUID();
  assert.equal(f.claim(worker).id,task.id);
  const window={task:task.session,job:task.id,lease:worker,session:randomUUID(),turn:1,generation:randomUUID()};
  f.host.update('Vertin',task.id,{worker,kind:'heartbeat',guideWindow:window});
  const id=randomUUID(), text='An original Guide later removed';
  assert.equal(f.host.workbenchGuide(actor,task.session,id,task.id,text,true).state,'queued');
  f.host.update('Vertin',task.id,{worker,kind:'heartbeat',guideWindow:null});
  f.finish(task.id,worker);
  assert.equal(f.host.workbenchGuideReceipt(actor,task.session,id).delivery,'queue');
  f.host.workbenchQueueDelete(actor,task.session,randomUUID(),f.forItem(task.session,id));
  assert.throws(()=>f.host.workbenchGuideReceipt(actor,task.session,id),removed);
  assert.throws(()=>f.host.workbenchGuide(actor,task.session,id,task.id,text,true),removed);
  assert.throws(()=>f.host.workbenchGuide(actor,task.session,id,task.id,text+' overwritten',true),
    {code:'project_guide_command_conflict'});
  assert.deepEqual(f.host.workbenchGuideReceipt(actor,task.session,id,true),{
    ...f.host.workbenchQueueReceipt(actor,task.session,id,true),delivery:'queue',
  });
  assert.equal(f.bench(task.session).guideCommands.some(receipt=>receipt.commandId===id),false);
  f.finish(task.id,worker);
  assert.equal(f.claim(randomUUID()),null);
  assert.equal(f.store.turns(task.session).length,1);
});

test('the installation verifies signed bounded observations and old queue rows migrate unchanged',async t=>{
  const f=await queueFixture(t), task=f.start();
  assert.equal(f.claim(randomUUID()).id,task.id);
  const id=f.add(task,'Legacy row');
  const db=f.store.db;
  const original=db.prepare('SELECT rowid,* FROM harness_queue_commands WHERE commandId=?').get(id);
  const old=db.prepare("SELECT sql FROM sqlite_master WHERE name='harness_queue_commands'").get().sql
    .replace("'held','deleted'","'held'");
  db.exec(`DROP INDEX harness_queue_session; ALTER TABLE harness_queue_commands RENAME TO fixture_before;
    ${old}; INSERT INTO harness_queue_commands SELECT * FROM fixture_before; DROP TABLE fixture_before;`);
  initializeProjectChatSchema(db);
  initializeProjectChatSchema(db);
  assert.deepEqual(db.prepare('SELECT rowid,* FROM harness_queue_commands WHERE commandId=?').get(id),original);
  const scope={actor,sessionId:task.session,project,context:original.context,generation:null};
  let now=120_100;
  const authority=new ProjectQueueDeleteAuthority(db,()=>now);
  const queue='b'.repeat(64), item='c'.repeat(64), action=randomUUID();
  const {observation,expiresAt}=authority.issue(scope,queue,item,id,null);
  const target={queueItemId:id,expectedQueueVersion:queue,expectedItemVersion:item,expectedPausedBatchVersion:null,observation};
  const observed=authority.read(scope,observation);
  assert.throws(()=>authority.read({...scope,actor:'other'},observation),{code:'invalid_project_queue_delete'});
  assert.throws(()=>authority.read({...scope,sessionId:randomUUID()},observation),{code:'invalid_project_queue_delete'});
  now=expiresAt-1;
  assert.doesNotThrow(()=>authority.verifyNew(scope,target));
  assert.throws(()=>authority.unsubmitted(scope,action,observed),notFound);
  const rotated=new ProjectQueueDeleteAuthority(db,()=>now);
  assert.deepEqual(rotated.read(scope,observation),observed);
  assert.throws(()=>rotated.verifyNew(scope,target),{code:'project_queue_delete_expired'});
  now=expiresAt;
  assert.throws(()=>authority.verifyNew(scope,target),{code:'project_queue_delete_expired'});
  assert.deepEqual(authority.unsubmitted(scope,action,observed),{
    version:1,commandId:action,sessionId:task.session,queueItemId:id,expectedQueueVersion:queue,
    expectedItemVersion:item,expectedPausedBatchVersion:null,disposition:'notApplied',reason:'observationExpired',
  });
  assert.equal(db.prepare('SELECT count(*) AS n FROM harness_queue_mutation_commands').get().n,0);
});

test('the ordinary paired HTTP route returns exact scoped receipts and legacy terminal statuses',async t=>{
  const pairingToken='o'.repeat(43), owner={authorization:'Bearer '+pairingToken};
  const {config,store}=await fixture(t,{MUSE_PAIRING_TOKEN:pairingToken});
  const saved=Object.fromEntries(Object.keys(env).map(key=>[key,process.env[key]]));
  let handler;
  try {
    Object.assign(process.env,env);
    handler=apiHandler({...config,ownerId:actor},new ConversationService(store,{},createLogger([],()=>{})));
  } finally {
    for (const [key,value] of Object.entries(saved)) {
      if (value===undefined) delete process.env[key]; else process.env[key]=value;
    }
  }
  const root=store.db.prepare("SELECT session FROM harness_chats WHERE project=? AND assistant='Vertin'").get(project).session;
  const worker={authorization:'Bearer '+env.MUSE_HARNESS_VERTIN_TOKEN};
  const claim=()=>request(handler,'POST','/v1/harness/Vertin/claim',{project,worker:randomUUID(),affinity:'a'.repeat(64)},worker);
  assert.equal((await claim()).body.job,null);
  const created=await request(handler,'POST',`/v1/sessions/${root}/workbench/tasks?project=${encodeURIComponent(project)}`,
    {requestId:randomUUID(),fingerprint:'d'.repeat(64),modelVersion:'1',planEnabled:false},owner);
  assert.equal(created.status,200,JSON.stringify(created));
  const session=created.body.session, sessionPath=`/v1/sessions/${session}`, bench=sessionPath+'/workbench';
  const original=await request(handler,'POST',sessionPath+'/messages',{requestId:randomUUID(),message:'Original work'},owner);
  assert.equal(original.status,202);
  assert.equal((await claim()).body.job.id,original.body.id);
  const id=randomUUID(), admission=bench+'/queue-commands/'+id, action=randomUUID(), deletion=bench+'/queue-delete-commands/'+action;
  const admitted={expectedForegroundExecutionId:original.body.id,message:'Original pending text'};
  assert.equal((await request(handler,'POST',admission,admitted,owner)).status,200);
  const view=await request(handler,'GET',bench+'?history=1',undefined,owner);
  assert.equal(view.body.capabilities.managedQueueDeleteVersion,1);
  const {queueVersion,items:[item]}=view.body.queueDelete;
  const keys={queueItemId:id,expectedQueueVersion:queueVersion,expectedItemVersion:item.itemVersion,
    expectedPausedBatchVersion:null};
  const input={version:1,...keys,observation:item.observation};
  const observed={...owner,'x-sonetto-queue-delete-observation':item.observation};
  assert.deepEqual(await request(handler,'GET',deletion,undefined,observed),
    {status:404,body:{error:'project_queue_delete_not_found'}});
  assert.equal((await request(handler,'POST',deletion,input)).status,401);
  assert.equal((await request(handler,'POST',deletion,input,observed)).status,400);
  assert.equal((await request(handler,'GET',deletion+'?extra=1',undefined,observed)).status,400);
  assert.equal((await request(handler,'GET',deletion,undefined,{...observed,'content-length':'1'})).status,400);
  const applied=await request(handler,'POST',deletion,input,owner);
  assert.equal(applied.status,200,JSON.stringify(applied));
  assert.deepEqual(applied.body,{version:1,commandId:action,sessionId:session,...keys,queueVersion:applied.body.queueVersion,
    pausedBatchVersion:null,disposition:'deleted'});
  assert.notEqual(applied.body.queueVersion,queueVersion);
  assert.deepEqual(await request(handler,'GET',deletion,undefined,observed),applied);
  assert.deepEqual(await request(handler,'POST',deletion,input,owner),applied);
  assert.deepEqual(await request(handler,'GET',admission,undefined,owner),{status:410,body:{error:'project_queue_item_deleted'}});
  assert.deepEqual(await request(handler,'POST',admission,admitted,owner),{status:410,body:{error:'project_queue_item_deleted'}});
  const read=await request(handler,'GET',admission+'?view=queue-delete-v1',undefined,owner);
  assert.equal(read.status,200);
  assert.deepEqual(read.body,{commandId:id,sessionId:session,foregroundExecutionId:original.body.id,
    admittedAt:read.body.admittedAt,state:'deleted'});
  assert.equal((await request(handler,'POST',admission+'?view=queue-delete-v1',admitted,owner)).status,400);
  assert.equal((await request(handler,'GET',admission+'?view=queue-delete-v1&view=queue-delete-v1',undefined,owner)).status,400);
  assert.equal(store.turns(session).length,1);
  store.archiveSession(session,true,store.session(session).version);
  assert.equal((await request(handler,'GET',deletion,undefined,observed)).status,404);
});
