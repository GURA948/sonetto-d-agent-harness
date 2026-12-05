import { createServer } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import assert from 'node:assert/strict';
import test from 'node:test';
import { apiHandler } from '../dist/server.js';
import { ConversationService } from '../dist/conversation.js';
import { createLogger } from '../dist/logger.js';
import { fixture } from './helpers.mjs';
import { apply as registerProjectTools } from '../harness/tools.mjs';

async function workbenchFixture(t) {
  const {config,store,cleanup}=await fixture(t);
  const owner='o'.repeat(43), project='Native gaps test';
  const environment={MUSE_HARNESS_PROJECT:project,MUSE_HARNESS_SONETTO_TOKEN:'a'.repeat(43),
    MUSE_HARNESS_VERTIN_TOKEN:'b'.repeat(43)};
  const chat=new ConversationService(store,{},createLogger());
  const openHandler = () => {
    const keep=Object.fromEntries(Object.keys(environment).map(key=>[key,process.env[key]]));
    Object.assign(process.env,environment);
    try { return apiHandler({...config,pairingToken:owner},chat); }
    finally {
      for (const [key,value] of Object.entries(keep)) {
        if (value===undefined) delete process.env[key];
        else process.env[key]=value;
      }
    }
  };
  let handler=openHandler();
  const socket=createServer((request,response)=>void handler(request,response));
  await new Promise(resolve=>socket.listen(0,'127.0.0.1',resolve));
  cleanup(()=>new Promise(resolve=>socket.close(resolve)));
  const origin='http://127.0.0.1:'+socket.address().port;
  const call=async (url,method='GET',data,token=owner)=>{
    const response=await fetch(origin+url,{method,
      headers:{authorization:'Bearer '+token,'content-type':'application/json'},
      ...(data ? {body:JSON.stringify(data)} : {})});
    return {status:response.status,data:await response.json()};
  };
  const sessions=(await call('/v1/sessions')).data.sessions;
  const sonetto=sessions.find(session=>session.projectId===project && session.projectChat?.assistant==='Sonetto').id;
  const vertin=sessions.find(session=>session.projectId===project && session.projectChat?.assistant==='Vertin').id;
  const worker=randomUUID();
  const workerAction=(verb,data)=>call('/v1/harness/Sonetto/'+verb,'POST',data,environment.MUSE_HARNESS_SONETTO_TOKEN);
  return {store,config,call,sonetto,vertin,worker,workerAction,project,origin,
    workerToken:environment.MUSE_HARNESS_SONETTO_TOKEN,reopen:()=>{handler=openHandler();}};
}

test('V-compatible retry, feedback and fork routes derive the session from the turn', async t=>{
  const {call,sonetto,worker,workerAction,project}=await workbenchFixture(t);
  const flow='/v1/sessions/'+sonetto;
  async function complete(message) {
    const accepted=await call(flow+'/messages','POST',{requestId:randomUUID(),message});
    assert.equal(accepted.status,202);
    const claim=await workerAction('claim',{project,worker});
    assert.equal(claim.data.job.id,accepted.data.id);
    assert.equal((await workerAction(accepted.data.id,{worker,seq:1,kind:'completed',text:'Reply to '+message})).status,200);
    return accepted.data.id;
  }
  const original=await complete('Retry source');
  const retryId=randomUUID();
  const retried=await call('/v1/turns/'+original+'/retry','POST',{requestId:retryId});
  assert.equal(retried.status,202);
  assert.equal(retried.data.requestId,retryId);
  assert.notEqual(retried.data.turnId,original);
  assert.deepEqual(await call('/v1/turns/'+original+'/retry','POST',{requestId:retryId}),
    {status:200,data:{...retried.data,replayed:true}});
  const viewed=(await call(flow+'/workbench')).data.turns;
  assert.equal(viewed.find(turn=>turn.id===original).status,'completed');
  assert.equal(viewed.find(turn=>turn.id===retried.data.turnId).status,'queued');

  assert.deepEqual((await call('/v1/turns/'+original+'/feedback','POST',{feedback:'like'})).data,
    {turnId:original,feedback:'like'});
  assert.equal((await call('/v1/turns/'+original)).data.feedback,'like');
  assert.equal((await call('/v1/turns/'+original+'/feedback','POST',{feedback:null})).data.feedback,null);
  assert.equal((await call('/v1/turns/'+original+'/feedback','POST',{feedback:'clap'})).status,400);

  // The retry sibling is the latest completed source for a fork only after it finishes.
  const retryClaim=await workerAction('claim',{project,worker});
  assert.equal(retryClaim.data.job.id,retried.data.turnId);
  await workerAction(retried.data.turnId,{worker,seq:1,kind:'completed',text:'Retry reply'});

  const fork=await call('/v1/turns/'+original+'/fork','POST',{requestId:randomUUID()});
  assert.equal(fork.status,201);
  assert.ok(fork.data.sessionId);
  const listed=(await call('/v1/sessions')).data.sessions.find(row=>row.id===fork.data.sessionId);
  assert.ok(listed, 'fork session must be enumerable');
  assert.match(listed.title,/ · 分支$/);
  const branch=(await call('/v1/sessions/'+fork.data.sessionId+'/workbench')).data;
  assert.deepEqual(branch.turns.map(row=>row.id),[original]);
  assert.equal(branch.turns[0].inherited,true);
  assert.equal(branch.inputAvailable,true);
});

test('historical edit hides later turns, keeps the source receipt, and rebuilds worker context', async t=>{
  const {store,call,sonetto,vertin,worker,workerAction,project}=await workbenchFixture(t);
  const flow='/v1/sessions/'+sonetto;
  const messages=['First','Second source','Third'];
  const turns=[];
  for (const message of messages) {
    const accepted=await call(flow+'/messages','POST',{requestId:randomUUID(),message});
    assert.equal(accepted.status,202);
    const claim=await workerAction('claim',{project,worker});
    assert.equal(claim.data.job.id,accepted.data.id);
    assert.equal((await workerAction(accepted.data.id,{worker,seq:1,kind:'completed',text:message+' reply'})).status,200);
    turns.push(accepted.data.id);
  }
  const initial=await call('/v1/sync?sessionId='+sonetto);
  const requestId=randomUUID();
  const edited=await call('/v1/turns/'+turns[1]+'/edit','POST',{requestId,text:'Second edited'});
  assert.equal(edited.status,202);
  assert.deepEqual(edited.data,{sessionId:sonetto,requestId,turnId:edited.data.turnId,replayed:false,filesRewound:false});
  assert.deepEqual(await call('/v1/turns/'+turns[1]+'/edit','POST',{requestId,text:'Second edited'}),
    {status:200,data:{...edited.data,replayed:true}});
  assert.equal((await call('/v1/turns/'+turns[1]+'/edit','POST',{requestId,text:'Different'})).status,409);
  assert.equal((await call('/v1/turns/'+turns[2]+'/edit','POST',{requestId:randomUUID(),text:'Hidden'})).status,404);

  const workbench=(await call(flow+'/workbench')).data;
  assert.deepEqual(workbench.turns.map(row=>[row.id,row.message]),
    [[turns[0],'First'],[edited.data.turnId,'Second edited']]);
  const delta=await call('/v1/sync?sessionId='+sonetto+'&cursor='+encodeURIComponent(initial.data.cursor));
  assert.ok(delta.data.changedTurns.some(row=>row.id===turns[1] && row.deleted===true));
  assert.ok(delta.data.changedTurns.some(row=>row.id===turns[2] && row.deleted===true));
  assert.ok(!delta.data.session.turns.some(row=>row.id===turns[2]));

  const claim=await workerAction('claim',{project,worker});
  assert.equal(claim.data.job.id,edited.data.turnId);
  assert.equal(claim.data.job.instruction,'Second edited');
  assert.equal(claim.data.job.context.previousJob,null);
  assert.deepEqual(claim.data.job.history.map(row=>row.message),['First']);
  assert.equal((await workerAction(edited.data.turnId,{worker,seq:1,kind:'completed',text:'Edited reply'})).status,200);
  assert.ok(!(await call('/v1/sessions/'+vertin)).data.turns.some(row=>row.message==='Third' && row.status==='completed'));
  assert.equal(store.turn(turns[1]).message,'Second source');
});

test('versioned sync correction in a project conversation preserves later turns and never starts a rerun', async t=>{
  const {call,sonetto,worker,workerAction,project}=await workbenchFixture(t);
  const flow='/v1/sessions/'+sonetto;
  const turns=[];
  for (const message of ['Original wording','Later turn']) {
    const accepted=await call(flow+'/messages','POST',{requestId:randomUUID(),message});
    assert.equal(accepted.status,202);
    assert.equal((await workerAction('claim',{project,worker})).data.job.id,accepted.data.id);
    assert.equal((await workerAction(accepted.data.id,{worker,seq:1,kind:'completed',text:'Reply'})).status,200);
    turns.push(accepted.data.id);
  }
  const turnPath='/v1/turns/'+turns[0];
  const initial=(await call('/v1/sync?sessionId='+sonetto)).data;
  const version=(await call(turnPath)).data.messageVersion;
  assert.equal(typeof version,'string');
  const edit={version,message:'Corrected wording'};
  const mixed=await call(turnPath+'/edit','POST',{...edit,requestId:randomUUID(),text:'Ambiguous'});
  assert.equal(mixed.status,400);
  const corrected=await call(turnPath+'/edit','POST',edit);
  assert.equal(corrected.status,200);
  assert.equal(corrected.data.id,turns[0]);
  assert.notEqual(corrected.data.version,version);
  assert.equal((await call(turnPath+'/edit','POST',edit)).data.error,'message_stale');
  const delta=(await call('/v1/sync?sessionId='+sonetto+'&cursor='+encodeURIComponent(initial.cursor))).data;
  assert.deepEqual(delta.session.turns.map(row=>[row.id,row.message]),
    [[turns[0],'Corrected wording'],[turns[1],'Later turn']]);
  assert.ok(delta.changedTurns.some(row=>row.id===turns[0] && !row.deleted));
  assert.ok(!delta.changedTurns.some(row=>row.id===turns[1] && row.deleted));
  assert.equal((await workerAction('claim',{project,worker})).data.job,null);
});

test('workbench exposes fileChanges state, subagent summaries, pending interactions, and explicit unsupported fields', async t=>{
  const {store,call,sonetto,worker,workerAction,project}=await workbenchFixture(t);
  const flow='/v1/sessions/'+sonetto;
  const accepted=await call(flow+'/messages','POST',{requestId:randomUUID(),message:'Projection source'});
  assert.equal(accepted.status,202);
  const id=accepted.data.id;
  assert.equal((await workerAction('claim',{project,worker})).data.job.id,id);
  // A blocking approval must make the input route unavailable even before the
  // worker produces its next event.
  const operation=store.createOperation(sonetto,randomUUID(),'restricted');
  const approval=store.ask(operation.id,60_000);
  const blocked=(await call(flow+'/workbench')).data;
  assert.equal(blocked.inputAvailable,false);
  assert.equal(blocked.inputBlockedReason,'approval');
  store.db.prepare('DELETE FROM approvals WHERE id=?').run(approval.id);
  store.db.prepare('DELETE FROM operations WHERE id=?').run(operation.id);
  const event=randomUUID();
  assert.equal((await workerAction(id,{worker,seq:1,kind:'activity',activity:{kind:'toolStart',id:event,
    name:'edit_project_text',text:'{}'}})).status,200);
  assert.equal((await workerAction(id,{worker,seq:2,kind:'activity',activity:{kind:'toolEnd',id:event,
    text:JSON.stringify({file:'note.txt',line:1,removed:'old',inserted:'new',truncated:false})}})).status,200);
  assert.equal((await workerAction(id,{worker,seq:3,kind:'completed',text:'Done'})).status,200);

  const child=randomUUID();
  const started=Date.now()-2000, ended=Date.now()-1000;
  store.db.prepare(`INSERT INTO harness_activity(job,id,seq,kind,name,input,output,failed,started,ended)
    VALUES(?,?,3,'subagent','Employee',?,?,0,?,?)`).run(id,'child/'+child,
    JSON.stringify({title:'核对收据',instruction:'核对一份收据',parentToolCallId:'call-1'}),'已核对',started,ended);

  const snapshot=(await call(flow+'/workbench')).data;
  assert.deepEqual(snapshot.turns[0].fileChanges,{files:1,additions:1,deletions:1,complete:true,state:'active'});
  assert.equal(snapshot.capabilities.queue,false);
  assert.equal(snapshot.capabilities.workflows,false);
  assert.equal(snapshot.unsupported.queue,'no_product_semantics');
  assert.deepEqual(snapshot.pendingInteractions,[]);
  assert.deepEqual(snapshot.backgroundWorks.map(row=>({id:row.id,title:row.title,status:row.status})),
    [{id:'child/'+child,title:'核对收据',status:'completed'}]);
  assert.equal(snapshot.inputAvailable,true);

  const sibling=randomUUID();
  const childHistory=[child+'/read','child/'+child+'/legacy',sibling+'/secret','child/'+sibling+'/legacy'];
  const insertTool=store.db.prepare(`INSERT INTO harness_activity(job,id,seq,kind,name,started)
    VALUES(?,?,?,'tool','read_project_lines',?)`);
  childHistory.forEach((activity,i)=>insertTool.run(id,activity,4+i,started));
  const childView=(await call(flow+'/workbench?child='+child)).data;
  assert.equal(childView.turns[0].id,child);
  assert.equal(childView.turns[0].message,'核对一份收据');
  assert.equal(childView.turns[0].reply,'已核对');
  assert.equal(childView.turns[0].status,'completed');
  assert.deepEqual(snapshot.turns[0].activity.filter(row=>row.kind==='subagent').map(row=>row.id),['child/'+child]);
  assert.deepEqual(childView.turns[0].activity.map(row=>row.id),childHistory.slice(0,2));

  const files=await call('/v1/turns/'+id+'/file-changes?sessionId='+sonetto);
  assert.equal(files.status,200);
  assert.equal(files.data.state,'active');
  assert.equal(files.data.items[0].path,'note.txt');

  assert.equal((await call('/v1/approvals?sessionId='+sonetto+'&includePhone=0')).status,200);
  assert.equal((await call('/v1/approvals?sessionId='+sonetto+'&includePhone=maybe')).status,400);
});

test('rewind requires the selected preview across two clients and marks file changes reverted after the real worker applies it', {timeout:45_000}, async t=>{
  const {store,call,sonetto,worker,workerAction,project,origin,workerToken,reopen}=await workbenchFixture(t);
  const flow='/v1/sessions/'+sonetto;
  const workspace=await realpath(await mkdir(join(store.dataDir,'gap-rewind-workspace'),{recursive:true}));
  const workerRoot=await realpath(await mkdir(join(store.dataDir,'gap-rewind-worker'),{recursive:true}));
  const settings=[hostname(),workerRoot,workspace];
  const affinity=createHash('sha256').update(JSON.stringify(settings)).digest('hex');
  const original=join(workspace,'existing.txt'), created=join(workspace,'created.txt');
  await writeFile(original,'Before\n');
  const accepted=await call(flow+'/messages','POST',{requestId:randomUUID(),message:'Rewind source'});
  assert.equal(accepted.status,202);
  const id=accepted.data.id;
  assert.equal((await workerAction('claim',{project,worker,affinity})).data.job.id,id);
  const tools=new Map();
  registerProjectTools({on(){},tools:{register(tool){tools.set(tool.name,tool);}}},
    {workspace,filePath:workspace,editable:true,trace:join(store.dataDir,'gap-rewind-trace.jsonl')});
  const exec={agent:{session:{id:randomUUID(),header:{}},options:{}},signal:t.signal};
  const key='MUSE_HARNESS_EDIT_JOURNAL';
  const prior=process.env[key];
  process.env[key]=join(workerRoot,'edit-journals',id);
  let seq=0;
  try {
    await tools.get('read_project_lines').execute({path:'existing.txt'},exec);
    for (const [name,input] of [
      ['edit_project_text',{path:'existing.txt',oldText:'Before',newText:'After'}],
      ['create_project_file',{path:'created.txt',text:'New file\n'}],
    ]) {
      const action=randomUUID();
      await workerAction(id,{worker,seq:++seq,kind:'activity',activity:{kind:'toolStart',id:action,name,text:JSON.stringify(input)}});
      const output=await tools.get(name).execute(input,exec);
      await workerAction(id,{worker,seq:++seq,kind:'activity',activity:{kind:'toolEnd',id:action,text:JSON.stringify(output)}});
    }
  } finally {
    if (prior===undefined) delete process.env[key]; else process.env[key]=prior;
  }
  assert.equal((await workerAction(id,{worker,seq:++seq,kind:'completed',text:'Two files changed',hasRecordedEdits:true})).status,200);

  async function runWorker(phase,outcome='completed') {
    const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^MUSE_/i.test(key)));
    const run=promisify(execFile)(process.execPath,['harness/chat-worker.mjs','Sonetto',workspace,'--once','--edit'],{
      timeout:12_000,windowsHide:true,env:{...env,MUSE_HARNESS_PROJECT:project,MUSE_HARNESS_CHAT_URL:origin,
        MUSE_HARNESS_WORKER_TOKEN:workerToken,MUSE_HARNESS_SESSION_ROOT:workerRoot,TMPDIR:store.dataDir,
        TEMP:store.dataDir,TMP:store.dataDir},
    });
    if (outcome==='completed') return run;
    return assert.rejects(run);
  }

  const rewind='/v1/turns/'+id+'/rewind';
  const lookup=requestId=>call(rewind+'?sessionId='+sonetto+'&requestId='+requestId);
  const selected=randomUUID();
  assert.equal((await call(rewind+'/preview','POST',{sessionId:sonetto,requestId:selected})).status,202);
  await runWorker('preview');
  assert.equal((await lookup(selected)).data.preview.canApply,true);

  const other=randomUUID();
  const otherPath=rewind+'/preview?requestId='+other;
  assert.equal((await call(otherPath+'&waitMs=0')).status,202);
  await runWorker('preview');
  const preview=await call(otherPath);
  assert.equal(preview.status,200);
  assert.equal(preview.data.previewId,other);
  assert.equal(preview.data.canApply,true);
  assert.deepEqual(preview.data.files.map(({path,action})=>[path,action]),
    [['existing.txt','restore'],['created.txt','delete']]);
  assert.equal(await readFile(created,'utf8'),'New file\n');

  const applyId=randomUUID();
  assert.deepEqual(await call(rewind,'POST',{requestId:applyId}),
    {status:409,data:{error:'workspace_rewind_preview_required'}});
  assert.equal((await call(rewind,'POST',{requestId:applyId,previewId:null})).status,400);
  assert.equal((await call(rewind,'POST',{requestId:applyId,previewId:randomUUID()})).data.error,
    'workspace_rewind_preview_required');
  assert.equal((await lookup(applyId)).status,404);
  const input={sessionId:sonetto,requestId:applyId,previewId:selected};
  const acceptedApply=await call(rewind,'POST',input);
  assert.deepEqual(acceptedApply,{status:202,data:{requestId:applyId,state:'queued',previewId:selected}});
  await runWorker('apply');
  const applied=await lookup(applyId);
  assert.equal(applied.status,200);
  assert.equal(applied.data.applied,true);
  assert.equal(applied.data.previewId,selected);
  assert.deepEqual(await call(rewind,'POST',input),applied);
  assert.equal((await call(rewind,'POST',{...input,previewId:other})).data.error,'workspace_rewind_request_conflict');
  assert.equal(await readFile(original,'utf8'),'Before\n');
  await assert.rejects(readFile(created),{code:'ENOENT'});
  reopen();
  const snapshot=(await call(flow+'/workbench')).data;
  assert.equal(snapshot.turns[0].fileChanges.state,'reverted');
  assert.equal(snapshot.turns[0].rewound,true);
  assert.equal((await call('/v1/turns/'+id+'/file-changes?sessionId='+sonetto)).data.state,'reverted');
});

test('cancel is a no-op on finished turns while queued/running turns stop, and model selection is CAS', async t=>{
  const {call,sonetto,worker,workerAction,project}=await workbenchFixture(t);
  const flow='/v1/sessions/'+sonetto;
  const accepted=await call(flow+'/messages','POST',{requestId:randomUUID(),message:'Cancel states'});
  assert.equal(accepted.status,202);
  const id=accepted.data.id;
  assert.equal((await call('/v1/turns/'+id+'/cancel','POST',{})).data.status,'cancelled');
  const queued=await call(flow+'/messages','POST',{requestId:randomUUID(),message:'Queued cancel'});
  assert.equal(queued.status,202);
  assert.equal((await call('/v1/turns/'+queued.data.id+'/cancel','POST',{})).data.status,'cancelled');
  const finished=await call(flow+'/messages','POST',{requestId:randomUUID(),message:'Finished cancel'});
  assert.equal((await workerAction('claim',{project,worker})).data.job.id,finished.data.id);
  assert.equal((await workerAction(finished.data.id,{worker,seq:1,kind:'completed',text:'Done'})).status,200);
  assert.equal((await call('/v1/turns/'+finished.data.id+'/cancel','POST',{})).data.status,'completed');

  const model=await call(flow+'/workbench/model');
  assert.equal(model.status,200);
  const catalog=await call('/v1/models');
  const choice={provider:'sonetto',model:catalog.data.data[0].id,level:catalog.data.data[0].reasoning_levels[0]};
  const stale=await call(flow+'/workbench/model','POST',{expectedVersion:'stale',choice});
  assert.deepEqual(stale,{status:409,data:{error:'model_selection_stale'}});
  const changed=await call(flow+'/workbench/model','POST',{expectedVersion:model.data.version,choice});
  assert.equal(changed.status,200);
  assert.notEqual(changed.data.version,model.data.version);
  assert.deepEqual(await call(flow+'/workbench/model','POST',{expectedVersion:model.data.version,choice}),
    {status:409,data:{error:'model_selection_stale'}});
});
