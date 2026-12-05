import { createServer } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import fileOps from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import assert from 'node:assert/strict';
import test from 'node:test';
import { apiHandler } from '../dist/server.js';
import { ConversationService } from '../dist/conversation.js';
import { StateStore } from '../dist/state.js';
import { createLogger } from '../dist/logger.js';
import { fixture, stdioAllowed, until } from './helpers.mjs';
import { apply as registerProjectTools } from '../harness/tools.mjs';
import { applyWorkspaceFileRewind, prepareUndo, previewWorkspaceFileRewind } from '../harness/runtime/workspace-rollback.mjs';
import { createCopyPublisher } from '../harness/runtime/windows-worker-copy.mjs';
import { receiptModelText } from '../harness/workbench/activity.mjs';

async function workbenchFixture(t, settings={}) {
  const {config,store,cleanup}=await fixture(t);
  const owner='o'.repeat(43), project='Native actions test';
  const environment={MUSE_HARNESS_PROJECT:project,MUSE_HARNESS_SONETTO_TOKEN:'a'.repeat(43),
    MUSE_HARNESS_VERTIN_TOKEN:'b'.repeat(43)};
  const openHandler = (override={}, database=store) => {
    const {protectedLiterals=[],...configOverride}=override;
    const chat=new ConversationService(database,{},createLogger(),protectedLiterals);
    const keep=Object.fromEntries(Object.keys(environment).map(key=>[key,process.env[key]]));
    Object.assign(process.env,environment);
    try { return apiHandler({...config,pairingToken:owner,...settings,...configOverride},chat); }
    finally {
      for (const [key,value] of Object.entries(keep)) {
        if (value===undefined) delete process.env[key];
        else process.env[key]=value;
      }
    }
  };
  let handler=openHandler();
  const dropResponses=new Set();
  const socket=createServer((request,response)=>{
    if (request.method==='POST' && dropResponses.delete(request.url)) {
      response.end=()=>response.destroy();
    }
    void handler(request,response);
  });
  await new Promise(resolve=>socket.listen(0,'127.0.0.1',resolve));
  cleanup(()=>new Promise(resolve=>socket.close(resolve)));
  const origin='http://127.0.0.1:'+socket.address().port;
  const call=async (url,method='GET',data,token=owner,headers={})=>{
    const response=await fetch(origin+url,{method,
      headers:{...(token ? {authorization:'Bearer '+token} : {}),'content-type':'application/json',...headers},
      ...(data ? {body:JSON.stringify(data)} : {})});
    return {status:response.status,data:await response.json()};
  };
  const sessions=(await call('/v1/sessions')).data.sessions;
  const sonetto=sessions.find(session=>session.projectId===project && session.projectChat?.assistant==='Sonetto').id;
  const vertin=sessions.find(session=>session.projectId===project && session.projectChat?.assistant==='Vertin').id;
  const worker=randomUUID();
  const workerAction=(verb,data)=>call('/v1/harness/Sonetto/'+verb,'POST',data,environment.MUSE_HARNESS_SONETTO_TOKEN);
  return {store,call,sonetto,vertin,worker,workerAction,project,origin,
    workerToken:environment.MUSE_HARNESS_SONETTO_TOKEN,
    dropResponse:path=>dropResponses.add(path),
    reopen:(override,freshConnection=false)=>{
      if (!freshConnection) { handler=openHandler(override); return; }
      const fresh=new StateStore(config.dataDir);
      cleanup(()=>fresh.close());
      handler=openHandler(override,fresh);
    }};
}

test('managed Workbench reapplies late text protection to completed copies, older activity and original receipts', async t=>{
  const {store,call,vertin,worker,project,reopen}=await workbenchFixture(t);
  const workerPost=(path,data)=>call('/v1/harness/Vertin/'+path,'POST',data,'b'.repeat(43));
  const intake=await workerPost('claim',{worker,project});
  assert.equal(intake.status,200);
  const created=await call(`/v1/sessions/${vertin}/workbench/tasks?project=${encodeURIComponent(project)}`,'POST',
    {requestId:randomUUID(),fingerprint:'c'.repeat(64),modelVersion:'1'});
  assert.equal(created.status,200);
  const session=`/v1/sessions/${created.data.session}`;
  const requestId=randomUUID();
  const submitted=await call(session+'/messages','POST',{requestId,message:'Original request.'});
  assert.equal(submitted.status,202);
  const turnId=submitted.data.id;
  assert.equal((await workerPost('claim',{project,worker})).data.job.id,turnId);

  const literal='Private synthetic phrase';
  const answer=`Visible completed answer. ${literal}. Visible ending.`;
  const status='Actual completion status.';
  const assistant=(id,seq)=>workerPost(turnId,{worker,seq,kind:'activity',activity:{kind:'assistantText',id,text:answer}});
  assert.equal((await assistant('older-answer',1)).status,200);
  for(let seq=2;seq<=100;seq++) {
    assert.equal((await workerPost(turnId,{worker,seq,kind:'activity',
      activity:{kind:'modelPhase',id:`phase-${seq}`,phase:'generating'}})).status,200);
  }
  assert.equal((await assistant('latest-answer',101)).status,200);
  assert.equal((await workerPost(turnId,{worker,seq:102,kind:'completed',text:status,modelText:answer})).status,200);
  const load=async()=>{
    const result=await call(session+'/workbench?history=1');
    assert.equal(result.status,200);
    return result.data;
  };
  const original=await load();
  const first=original.turns.find(row=>row.id===turnId);
  assert.equal(first.modelText,answer);
  assert.deepEqual(first.assistantSelectionSource,{source:turnId,sourceVersion:first.assistantSelectionSource?.sourceVersion});
  assert.match(first.assistantSelectionSource.sourceVersion,/^[0-9a-f]{64}$/);
  assert.equal(first.activity.find(row=>row.id==='latest-answer').output,answer);
  assert.ok(original.history.nextActivity[first.position]);
  const olderUrl=(history,row)=>`${session}/workbench?history=1&activityTurn=${row.position}`+
    `&beforeSeq=${history.nextActivity[row.position]}&historyRevision=${history.revision}`;
  const before=await call(olderUrl(original.history,first));
  assert.equal(before.status,200);
  assert.equal(before.data.turns[0].activity.find(row=>row.id==='older-answer').output,answer);
  assert.equal(before.data.turns[0].modelText,undefined);
  assert.equal(before.data.turns[0].assistantSelectionSource,undefined);

  const fact=store.life.writeMemory({key:'synthetic privacy fixture',value:literal,
    sessionId:created.data.session,expectedVersion:null});
  store.life.protect([literal]);
  const verify=async protect=>{
    const safe=protect(answer);
    assert.notEqual(safe,answer);
    const current=await load();
    const row=current.turns.find(item=>item.id===turnId);
    assert.equal(row.modelText,safe);
    assert.equal(row.assistantSelectionSource,undefined);
    assert.deepEqual(row.userSelectionSource,first.userSelectionSource);
    assert.equal(row.activity.find(item=>item.id==='latest-answer').output,safe);
    assert.equal(row.reply,protect(first.reply));
    assert.equal(row.terminalLabel,first.terminalLabel);
    assert.equal(row.final,first.final);
    assert.equal(row.message,'Original request.');
    assert.equal(row.canSelectUserText,true);
    const direct=await call(session+'/workbench');
    assert.equal(direct.data.turns.find(item=>item.id===turnId).modelText,safe);
    const older=await call(olderUrl(current.history,row));
    assert.equal(older.status,200);
    assert.equal(older.data.turns[0].activity.find(item=>item.id==='older-answer').output,safe);
    assert.equal(older.data.turns[0].modelText,undefined);
    const receipt=await call(`${session}/messages/${requestId}`);
    assert.equal(receipt.status,200);
    assert.equal(receipt.data.turn.id,turnId);
    assert.equal(receipt.data.turn.reply,safe);
    assert.ok(!JSON.stringify([current,direct.data,older.data,receipt.data]).includes(literal));
  };
  await verify(text=>store.life.protectedText(text));
  reopen();
  await verify(text=>store.life.protectedText(text));
  store.life.forget(fact.key,fact.version);
  reopen({},true);
  await verify(text=>store.life.sanitize(text));
  assert.equal(store.db.prepare("SELECT input FROM harness_activity WHERE job=? AND id='final'").get(turnId).input,answer);
});

test('paired task sends ordered completed user and assistant selections through the actual SDK', {timeout:90_000},async t=>{
  if (!await stdioAllowed(t)) return;
  const {store,call,vertin,worker,project,reopen,origin,dropResponse}=await workbenchFixture(t);
  const workerPost=(path,data)=>call('/v1/harness/Vertin/'+path,'POST',data,'b'.repeat(43));
  const claim=async()=> (await workerPost('claim',{worker,project})).data.job;
  assert.equal(await claim(),null);
  const create=async()=>{
    const result=await call(`/v1/sessions/${vertin}/workbench/tasks?project=${encodeURIComponent(project)}`,'POST',
      {requestId:randomUUID(),fingerprint:'e'.repeat(64),modelVersion:'1'});
    assert.equal(result.status,200);
    return '/v1/sessions/'+result.data.session;
  };
  const session=await create(), other=await create(), workbench=session+'/workbench';
  const send=(message,quote,requestId=randomUUID(),path=session,token='o'.repeat(43))=>
    call(path+'/messages','POST',{requestId,message,...(quote ? {quote} : {})},token);
  const original='Take the original green pin. echo echo.';
  const completed='Use the red fixture.\n\nOpen the blue fixture.\n\nRepeat duplicate duplicate.';
  const reasoning='Synthetic private decision process.';
  const submitted=await send(original);
  assert.equal(submitted.status,202);
  const source=submitted.data.id;
  const work=join(store.dataDir,'selection-work'), sessions=join(store.dataDir,'selection-sdk');
  await mkdir(work);
  await writeFile(join(work,'fixture.txt'),'Local project selection fixture.');
  const wires=[], release=Promise.withResolvers();
  const relay=createServer(async(req,res)=>{
    if (req.url!=='/v1/chat/completions') { res.writeHead(404).end(); return; }
    wires.push(JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString()));
    const first=wires.length===1;
    if (first) await release.promise;
    res.writeHead(200,{'content-type':'text/event-stream'});
    const emit=(delta,finish_reason=null)=>res.write('data: '+JSON.stringify({id:'text-selection-fixture',object:'chat.completion.chunk',
      created:1,model:'deepseek-v4.1-flash',choices:[{index:0,delta,finish_reason}]})+'\n\n');
    if (first) emit({role:'assistant',reasoning_content:reasoning});
    emit({role:'assistant',content:first ? completed : 'Reviewed the ordered selections.'});
    emit({},'stop');
    res.end('data: [DONE]\n\n');
  });
  await new Promise(resolve=>relay.listen(0,'127.0.0.1',resolve));
  t.after(()=>{release.resolve();relay.closeAllConnections();relay.close();});
  const base=Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^MUSE_/i.test(key)));
  const run=()=>promisify(execFile)(process.execPath,['harness/chat-worker.mjs','Vertin',work,'--once'],{
    timeout:30_000,env:{...base,MUSE_HARNESS_PROJECT:project,MUSE_HARNESS_CHAT_URL:origin,
      MUSE_HARNESS_WORKER_TOKEN:'b'.repeat(43),MUSE_HARNESS_SESSION_ROOT:sessions,
      MUSE_HARNESS_PROFILE:'product',MUSE_LLM_API_KEY:'fixture',MUSE_LLM_MODEL:'deepseek-v4.1-flash',
      MUSE_LLM_BASE_URL:'http://127.0.0.1:'+relay.address().port,TMPDIR:store.dataDir},
  });
  const first=run();
  void first.catch(()=>{});
  try {
    await Promise.race([until(()=>wires.length===1,20_000),first.then(({stdout,stderr})=>assert.fail(stdout+stderr))]);
    const running=(await call(workbench)).data;
    assert.equal(running.turns[0].status,'running');
    assert.equal(running.turns[0].userSelectionSource,undefined);
    assert.equal(running.turns[0].assistantSelectionSource,undefined);
  } finally { release.resolve(); }
  assert.match((await first).stdout,/"status":"completed"/);

  const row=(await call(workbench+'?history=1&displayReasoning=1')).data.turns[0];
  const modelSource=row.assistantSelectionSource, userSource=row.userSelectionSource;
  assert.equal(row.modelText,completed);
  assert.equal(row.message,original);
  assert.equal(row.canSelectUserText,true);
  assert.notEqual(row.terminalLabel,completed);
  assert.notEqual(modelSource.sourceVersion,userSource.sourceVersion);
  assert.equal(modelSource.source,source);
  assert.equal(userSource.source,source);
  const anonymous=(await call(workbench,'GET',undefined,null)).data;
  assert.equal(anonymous.capabilities.projectTextSelectionVersion,undefined);
  assert.equal(anonymous.turns[0].assistantSelectionSource,undefined);
  assert.equal(anonymous.turns[0].userSelectionSource,undefined);
  assert.equal((await call(workbench)).data.capabilities.projectTextSelectionVersion,1);
  assert.equal((await call('/v1/sessions/'+vertin+'/workbench')).data.capabilities.projectTextSelectionVersion,undefined);

  const items=[
    {role:'assistant',...modelSource,text:'Open the blue fixture',comment:'First “quoted” note.'},
    {role:'user',...userSource,text:'original green pin'},
    {role:'assistant',...modelSource,text:'Use the red fixture',comment:'Then use this one.'},
  ];
  const group=(items)=>({kind:'projectTextSelections',version:1,items});
  const quote=group(items), message='Explain the three cited excerpts.', nonce=randomUUID();
  assert.equal((await send(message,quote,randomUUID(),session,null)).status,401);
  assert.equal((await send(message,quote,randomUUID(),other)).status,409);
  assert.equal((await send('/plan Explain',quote)).status,409);
  for (const item of [
    {...items[0],role:'user'},
    {...items[0],sourceVersion:'0'.repeat(64)},
    {...items[0],text:'duplicate'},
    {...items[0],text:row.terminalLabel},
    {...items[0],text:reasoning},
  ]) assert.deepEqual(await send(message,group([item])),{status:409,data:{error:'project_quote_unavailable'}});
  assert.equal((await send(message,group([items[0],items[0]]))).status,409);
  for (const malformed of [
    {...quote,source},
    {...quote,version:2},
    group([]),
    group(Array(9).fill(items[0])),
    group([{...items[0],comment:'a'.repeat(2001)}]),
    group([{...items[0],text:'a'.repeat(8001)}]),
    group(Array(3).fill({...items[0],text:'a'.repeat(6000)})),
  ]) assert.equal((await send(message,malformed)).status,422);
  assert.equal((await send('z'.repeat(16380),quote)).status,422);
  assert.equal(store.turns(session.split('/').at(-1)).length,1);
  assert.equal(store.turns(other.split('/').at(-1)).length,0);
  assert.equal(store.db.prepare('SELECT count(*) AS count FROM harness_project_text_selections').get().count,0);

  dropResponse(session+'/messages');
  await assert.rejects(send(message,quote,nonce));
  const receipt=await send(message,quote,nonce);
  assert.equal(receipt.status,202);
  const target=receipt.data.id;
  assert.equal((await send(message,group([...items].reverse()),nonce)).data.error,'message_request_conflict');
  assert.equal((await send(message,group([{...items[0],comment:'New note'},...items.slice(1)]),nonce)).data.error,'message_request_conflict');
  assert.equal((await send(message,quote)).status,409);
  assert.equal(store.turn(target).message,message);
  assert.equal(store.db.prepare('SELECT turnId FROM message_requests WHERE requestId=?').get(nonce).turnId,target);
  const meta=store.db.prepare('SELECT * FROM harness_project_text_selections WHERE turn=?').get(target);
  assert.equal(meta.itemCount,items.length);
  for (const item of items) assert.equal(meta.selectionItems.includes(item.text),false);
  assert.equal(store.db.prepare('SELECT source FROM harness_user_selections WHERE turn=?').get(target).source,null);

  assert.match((await run()).stdout,/"status":"completed"/);
  assert.equal(wires.length,2);
  const instruction=message+'\n\n# userselect:\n```userselect\n'+JSON.stringify(
    items.map(({text,comment})=>({text,...(comment!==undefined?{comment}:{})})))+'\n```';
  const matched=wires[1].messages.filter(entry=>entry.role==='user'&&typeof entry.content==='string'&&entry.content.includes(instruction));
  assert.equal(matched.length,1);
  assert.equal(matched[0].content.match(/# userselect:/g).length,1);
  assert.equal(store.turn(target).status,'completed');
  assert.equal(store.turn(target).message,message);
  reopen({},true);
  const readTarget=async()=> (await call(workbench+'?history=1')).data.turns.find(turn=>turn.id===target);
  assert.deepEqual((await readTarget()).textSelections,items);
  assert.equal((await readTarget()).message,message);

  const pending=await send('Withhold the entire mixed group.',quote);
  assert.equal(pending.status,202);
  // Change only a part outside the excerpts. Both assistant excerpts still appear,
  // but the previously issued version can no longer authorize their submission.
  store.db.prepare("UPDATE harness_activity SET input=input||' Revised.' WHERE job=? AND id='final'").run(source);
  assert.equal((await readTarget()).textSelections,undefined);
  assert.equal(await claim(),null);
  assert.equal(store.turn(pending.data.id).status,'interrupted');
  assert.equal(store.db.prepare('SELECT lease FROM harness_jobs WHERE id=?').get(pending.data.id).lease,null);
  assert.equal((await send(message,quote,nonce)).data.id,target);
  assert.equal((await send(message,quote)).status,409);
  assert.equal((await readTarget()).textSelections,undefined);
});

test('Workbench protects retained streaming text and keeps the original terminal text limit and empty receipt', async t=>{
  const {store,call,vertin,worker,project}=await workbenchFixture(t);
  const workerPost=(path,data)=>call('/v1/harness/Vertin/'+path,'POST',data,'b'.repeat(43));
  assert.equal((await workerPost('claim',{worker,project})).status,200);
  const created=await call(`/v1/sessions/${vertin}/workbench/tasks?project=${encodeURIComponent(project)}`,'POST',
    {requestId:randomUUID(),fingerprint:'d'.repeat(64),modelVersion:'1'});
  const session=`/v1/sessions/${created.data.session}`;
  const message=async text=>{
    const submitted=await call(session+'/messages','POST',{requestId:randomUUID(),message:text});
    assert.equal(submitted.status,202);
    assert.equal((await workerPost('claim',{worker,project})).data.job.id,submitted.data.id);
    return submitted.data.id;
  };
  const read=async id=>(await call(session+'/workbench')).data.turns.find(row=>row.id===id);
  const turn=await message('Stream a reply.');
  const secret='SyntheticStreamProtection';
  const pending=`Public streamed text ${secret}. Next ${secret.slice(0,15)}`;
  assert.equal((await workerPost(turn,{worker,seq:1,kind:'activity',
    activity:{kind:'assistantDraft',id:'original-draft',text:pending}})).status,200);
  assert.equal((await read(turn)).activity.find(row=>row.id==='original-draft').output,pending);
  store.life.protect([secret]);
  const active=await read(turn);
  assert.equal(active.status,'running');
  assert.equal(active.activity.find(row=>row.id==='original-draft').output,store.life.protectedPreviewText(pending));
  assert.ok(!JSON.stringify(active).includes(secret));
  assert.ok(!JSON.stringify(active).includes(secret.slice(0,15)));
  assert.equal(active.modelText,undefined);
  assert.equal(active.stream,undefined);

  assert.equal((await workerPost(turn,{worker,seq:2,kind:'failed',text:'Actual failure status.',modelText:''})).status,200);
  const failed=await read(turn);
  assert.equal(failed.status,'failed');
  assert.equal(failed.modelText,'');
  assert.match(failed.terminalLabel,/Actual failure status/);

  const completed=await message('Retain the exact bounded reply.');
  const full='Visible beginning. '+'袴'.repeat(90_000)+' Unretained terminal suffix.';
  const saved=receiptModelText(full);
  assert.ok(saved.length<full.length);
  assert.equal((await workerPost(completed,{worker,seq:1,kind:'completed',text:'Complete.',modelText:saved})).status,200);
  const retained=await read(completed);
  assert.equal(retained.modelText,saved);
  assert.equal(retained.stream,undefined);
  assert.ok(!retained.modelText.includes('Unretained terminal suffix.'));
});

test('native Workbench actions preserve the original turn, re-admit once, and retain scope', async t=>{
  const {call,sonetto,vertin,worker,workerAction,project}=await workbenchFixture(t);
  const flow='/v1/sessions/'+sonetto;
  const submitted=await call(flow+'/messages','POST',{requestId:randomUUID(),message:'Original native task'});
  assert.equal(submitted.status,202);
  const original=submitted.data.id;
  const claimed=await workerAction('claim',{project,worker});
  assert.equal(claimed.data.job.id,original);
  const edit=randomUUID();
  assert.equal((await workerAction(original,{worker,seq:1,kind:'activity',
    activity:{kind:'toolStart',id:edit,name:'edit_project_text',text:'{}'}})).status,200);
  assert.equal((await workerAction(original,{worker,seq:2,kind:'activity',
    activity:{kind:'toolEnd',id:edit,text:JSON.stringify({file:'note.txt',line:1,removed:'preview',
      inserted:'partial preview',additions:5,deletions:2,truncated:true})}})).status,200);
  const finished=await workerAction(original,{worker,seq:3,kind:'completed',text:'Original result'});
  assert.equal(finished.status,200);
  const path='/v1/turns/'+original;
  const input={sessionId:sonetto,requestId:randomUUID()};
  assert.equal((await call(path+'/retry','POST',input,'incorrect')).status,401);
  assert.equal((await call(path+'/retry','POST',{...input,sessionId:vertin})).status,404);
  const before=await call(flow+'/workbench');
  const source=before.data.turns.find(turn=>turn.id===original);
  assert.equal(source.canRetry,true);
  assert.equal(source.owned,1);
  assert.equal(source.canFeedback,true);
  assert.deepEqual(source.fileChanges,{files:1,additions:5,deletions:2,complete:false,state:'active'});
  const detail=await call(path+'/file-changes?sessionId='+sonetto);
  assert.equal(detail.data.items[0].path,'note.txt');
  assert.deepEqual(detail.data.items[0].patches,[]);
  assert.equal((await call(path+'/file-changes?sessionId='+vertin)).status,404);
  assert.deepEqual((await call(path+'/feedback','POST',{sessionId:sonetto,feedback:'like'})).data,{turnId:original,feedback:'like'});
  assert.equal((await call(flow+'/workbench')).data.turns.find(turn=>turn.id===original).feedback,'like');
  assert.equal((await call(path+'/feedback','POST',{sessionId:sonetto,feedback:null})).status,200);
  const result=await call(path+'/retry','POST',input);
  assert.equal(result.status,202);
  assert.notEqual(result.data.turnId,original);
  const replay=await call(path+'/retry','POST',input);
  assert.deepEqual(replay,{status:200,data:{...result.data,replayed:true}});
  assert.equal((await call(path+'/retry','POST',{...input,requestId:randomUUID()})).status,409);
  const viewed=(await call(flow+'/workbench')).data.turns;
  assert.equal(viewed.filter(turn=>turn.message==='Original native task').length,2);
  assert.equal(viewed.find(turn=>turn.id===original).status,'completed');
  assert.match(viewed.find(turn=>turn.id===original).reply,/Original result/);
  assert.equal(viewed.find(turn=>turn.id===original).feedback,null);
  assert.equal(viewed.find(turn=>turn.id===result.data.turnId).status,'queued');
  assert.equal((await call('/v1/approvals?sessionId='+sonetto)).status,200);
  assert.equal((await call('/v1/approvals?sessionId='+sonetto+'&sessionId='+vertin)).status,400);
});

test('project session summaries expose existing visible turns without changing the runtime history flag', async t=>{
  const {store,call,sonetto,worker,workerAction,project,reopen}=await workbenchFixture(t);
  const flow='/v1/sessions/'+sonetto;
  const list=async id=>(await call('/v1/sessions')).data.sessions.find(row=>row.id===id);
  assert.equal((await list(sonetto)).hasHistory,0);
  const submitted=await call(flow+'/messages','POST',{requestId:randomUUID(),message:'Visible project history'});
  assert.equal(submitted.status,202);
  const id=submitted.data.id;
  assert.equal((await workerAction('claim',{project,worker})).data.job.id,id);
  assert.equal((await workerAction(id,{worker,seq:1,kind:'completed',text:'Completed project reply'})).status,200);
  assert.equal(store.session(sonetto).hasHistory,0);
  reopen();
  assert.equal((await list(sonetto)).hasHistory,1);
  const ordinary = (await call('/v1/sessions','POST',{kind:'side'})).data;
  assert.equal((await list(ordinary.id)).hasHistory,0);
  assert.equal((await call(flow)).data.hasHistory,1);
  const snapshot=(await call('/v1/sync?sessionId='+sonetto+'&limit=10')).data;
  assert.equal(snapshot.sessions.find(row=>row.id===sonetto).hasHistory,1);
  assert.equal(snapshot.session.hasHistory,1);
  const original=snapshot.session.turns.find(row=>row.id===id);
  assert.match(original.reply,/Completed project reply$/);
  assert.equal((await call('/v1/turns/'+id+'/delete','POST',{version:original.messageVersion,decision:'delete_message'})).status,200);
  assert.equal((await list(sonetto)).hasHistory,0);
});

test('editing a plain user turn repairs the active transcript and worker context as one request', async t=>{
  const {store,call,sonetto,vertin,worker,workerAction,project}=await workbenchFixture(t);
  const flow='/v1/sessions/'+sonetto;
  const affinity='a'.repeat(64);
  const claim=()=>workerAction('claim',{project,worker,affinity});
  const finish=id=>workerAction(id,{worker,seq:1,kind:'completed',text:'Synthetic result'});
  async function submit(message) {
    const requestId=randomUUID();
    const result=await call(flow+'/messages','POST',{requestId,message});
    assert.equal(result.status,202);
    return {id:result.data.id,requestId};
  }
  const earlier=await submit('First kept message');
  assert.equal((await claim()).data.job.id,earlier.id);
  assert.equal((await finish(earlier.id)).status,200);
  const source=await submit('Original replaced message');
  const editPath='/v1/turns/'+source.id+'/rerun-edited';
  const payload={sessionId:sonetto,requestId:randomUUID(),text:'Edited real input'};
  assert.equal((await call(editPath,'POST',payload)).data.error,'session_busy');
  assert.equal((await claim()).data.job.context.previousJob,earlier.id);
  assert.equal((await finish(source.id)).status,200);
  const initial=await call('/v1/sync?sessionId='+sonetto);
  assert.equal((await call(flow+'/workbench')).data.turns.at(-1).canEdit,true);
  assert.equal((await call(editPath,'POST',payload,'incorrect')).status,401);
  assert.equal((await call(editPath,'POST',{...payload,sessionId:vertin})).status,404);
  assert.equal((await call('/v1/turns/'+earlier.id+'/rerun-edited','POST',payload)).data.error,'turn_edit_unavailable');
  assert.equal((await call(editPath,'POST',{...payload,text:'/rollback'})).status,400);

  const edit=await call(editPath,'POST',payload);
  assert.equal(edit.status,202);
  assert.deepEqual(edit.data,{sessionId:sonetto,requestId:payload.requestId,turnId:edit.data.turnId,replayed:false,filesRewound:false});
  assert.deepEqual(await call(editPath,'POST',payload),{status:200,data:{...edit.data,replayed:true}});
  assert.equal((await call(editPath,'POST',{...payload,text:'Different edit'})).data.error,'message_request_conflict');
  assert.equal(store.turn(source.id).message,'Original replaced message');
  const oldReceipt=await call(flow+'/messages/'+source.requestId);
  assert.equal(oldReceipt.data.turn.id,source.id);
  const delta=await call('/v1/sync?sessionId='+sonetto+'&cursor='+encodeURIComponent(initial.data.cursor));
  assert.deepEqual(delta.data.session.turns.map(turn=>turn.id),[earlier.id,edit.data.turnId]);
  assert.ok(delta.data.changedTurns.some(turn=>turn.id===source.id && turn.deleted===true));
  assert.ok(!(await call('/v1/sessions/'+vertin)).data.turns.some(turn=>turn.message.includes('Edited real input')));

  const editedJob=(await claim()).data.job;
  assert.equal(editedJob.id,edit.data.turnId);
  assert.equal(editedJob.context.previousJob,null);
  assert.equal(editedJob.instruction,'Edited real input');
  assert.deepEqual(editedJob.history.map(row=>row.message),['First kept message']);
  assert.equal((await finish(editedJob.id)).status,200);
  const continuation=await submit('Next ordinary input');
  const continued=(await claim()).data.job;
  assert.equal(continued.id,continuation.id);
  assert.equal(continued.context.previousJob,editedJob.id);
  assert.ok(!continued.history.some(row=>row.message==='Original replaced message'));
  assert.equal((await finish(continued.id)).status,200);
  store.recordTurnAttachments(continued.id,[{
    attachmentId:'image-fixture',name:'original.png',mediaType:'image/png',width:1,height:1,bytes:20,
  }]);
  assert.equal((await call(flow+'/workbench')).data.turns.at(-1).canEdit,false);
  assert.equal((await call('/v1/turns/'+continued.id+'/rerun-edited','POST',
    {sessionId:sonetto,requestId:randomUUID(),text:'Unsafe attachment edit'})).data.error,'turn_edit_unavailable');
});

test('editing after stop requires proof that the old worker no longer owns the execution', async t=>{
  const {store,call,sonetto,worker,workerAction,project}=await workbenchFixture(t);
  const submit=message=>call('/v1/sessions/'+sonetto+'/messages','POST',{requestId:randomUUID(),message});
  const stop=turn=>call('/v1/turns/'+turn+'/cancel','POST',{});
  const edit=(turn,text)=>call('/v1/turns/'+turn+'/rerun-edited','POST',{sessionId:sonetto,requestId:randomUUID(),text});
  const queued=(await submit('Queued edit source')).data.id;
  assert.equal((await edit(queued,'Unsafe while queued')).data.error,'session_busy');
  assert.equal((await stop(queued)).data.status,'cancelled');
  const replacement=await edit(queued,'Safe after stop without worker');
  assert.equal(replacement.status,202);
  assert.equal((await workerAction('claim',{project,worker})).data.job.id,replacement.data.turnId);
  assert.equal((await stop(replacement.data.turnId)).data.status,'cancelled');
  assert.equal((await edit(replacement.data.turnId,'Unsafe after logical stop')).data.error,'turn_edit_unavailable');
  store.db.prepare('INSERT INTO harness_worker_stops VALUES(?,?,?)')
    .run(replacement.data.turnId,worker,'Synthetic observation of worker exit');
  const resumed=await edit(replacement.data.turnId,'Safe after confirmed stop');
  assert.equal(resumed.status,202);
  const job=(await workerAction('claim',{project,worker})).data.job;
  assert.equal(job.id,resumed.data.turnId);
  assert.equal(job.context.previousJob,null);
  assert.deepEqual(job.history,[]);
});

const stopCommandPath = (session, id) => `/v1/sessions/${session}/workbench/stop-commands/${id}`;
const stopTarget = expectedForegroundExecutionId => ({expectedForegroundExecutionId});
const stopReceipt = (sessionId, commandId, foregroundExecutionId, disposition) =>
  ({status:200,data:{commandId,sessionId,foregroundExecutionId,disposition}});

test('native stop receipts record the winning occurrence and roll back with the logical stop', async t=>{
  const {store,call,sonetto,vertin,worker,workerAction,project}=await workbenchFixture(t);
  const submit=async text=>{
    const result=await call('/v1/sessions/'+sonetto+'/messages','POST',{requestId:randomUUID(),message:text});
    assert.equal(result.status,202);
    return result.data.id;
  };
  const first=await submit('Concurrent original work');
  assert.equal((await workerAction('claim',{project,worker})).data.job.id,first);
  const firstKey=randomUUID(), otherKey=randomUUID(), path=stopCommandPath(sonetto,firstKey);
  const workbenchPath='/v1/sessions/'+sonetto+'/workbench';
  assert.equal((await call(workbenchPath)).data.capabilities.managedStopCommandVersion,1);
  const unpaired=await call(workbenchPath,'GET',undefined,null);
  assert.equal(unpaired.status,200);
  assert.equal(unpaired.data.capabilities.managedStopCommandVersion,undefined);
  assert.equal((await call(path,'GET',undefined,null)).status,401);
  assert.equal((await call(path,'POST',stopTarget(first),'wrong-owner')).status,401);
  assert.equal((await call(path,'POST',stopTarget(first),'a'.repeat(43))).status,401);
  assert.deepEqual(await call(path),{status:404,data:{error:'workbench_stop_command_not_found'}});
  const mirror=store.db.prepare('SELECT mirror FROM harness_jobs WHERE id=?').get(first).mirror;
  assert.equal((await call(stopCommandPath(vertin,randomUUID()),'POST',stopTarget(mirror))).status,404);
  assert.equal((await call(stopCommandPath(vertin,randomUUID()),'POST',stopTarget(first))).status,404);
  assert.equal((await call(path+'?guess=1')).status,400);
  assert.equal((await call(path,'POST',{})).status,400);
  assert.equal((await call(path,'POST',{...stopTarget(first),target:mirror})).status,400);
  assert.equal(store.turn(first).status,'running');
  const submissions=await Promise.all([
    call(path,'POST',stopTarget(first)),call(stopCommandPath(sonetto,otherKey),'POST',stopTarget(first)),
    call(path,'POST',stopTarget(first)),
  ]);
  assert.ok(submissions.every(result=>result.status===200),JSON.stringify(submissions));
  assert.deepEqual(submissions[0],submissions[2]);
  const firstDisposition=submissions[0].data.disposition;
  const secondDisposition=submissions[1].data.disposition;
  assert.deepEqual(new Set([firstDisposition,secondDisposition]),new Set(['stoppedByCommand','alreadyStopped']));
  assert.deepEqual(await call(path),stopReceipt(sonetto,firstKey,first,firstDisposition));
  assert.deepEqual(await call(stopCommandPath(sonetto,otherKey)),stopReceipt(sonetto,otherKey,first,secondDisposition));
  assert.equal(store.turn(first).status,'cancelled');
  assert.equal(store.db.prepare('SELECT count(*) AS total FROM harness_workbench_stop_commands').get().total,2);
  assert.equal(store.db.prepare('SELECT count(*) AS total FROM harness_worker_stops').get().total,0);

  const next=await submit('Next foreground work');
  assert.equal((await call(path,'POST',stopTarget(next))).status,409);
  assert.equal((await call(stopCommandPath(vertin,firstKey))).status,404);
  assert.equal((await call(stopCommandPath(vertin,firstKey),'POST',stopTarget(next))).status,404);
  assert.equal(store.turn(next).status,'queued');
  const rollbackId=randomUUID(), rollbackPath=stopCommandPath(sonetto,rollbackId);
  store.db.exec("CREATE TRIGGER fixture_stop_rollback BEFORE INSERT ON harness_workbench_stop_commands BEGIN SELECT RAISE(ABORT,'fixture stop write error'); END");
  assert.equal((await call(rollbackPath,'POST',stopTarget(next))).status,500);
  assert.equal(store.turn(next).status,'queued');
  assert.equal((await call(rollbackPath)).status,404);
  store.db.exec('DROP TRIGGER fixture_stop_rollback');
  assert.deepEqual(await call(rollbackPath,'POST',stopTarget(next)),stopReceipt(sonetto,rollbackId,next,'stoppedByCommand'));

  const raced=await submit('Stopped by the legacy consumer');
  assert.equal((await call('/v1/turns/'+raced+'/cancel','POST',{})).data.status,'cancelled');
  const lateId=randomUUID();
  assert.deepEqual(await call(stopCommandPath(sonetto,lateId),'POST',stopTarget(raced)),stopReceipt(sonetto,lateId,raced,'alreadyStopped'));
  const completes=await submit('Finishes naturally first');
  assert.equal((await workerAction('claim',{project,worker})).data.job.id,completes);
  assert.equal((await workerAction(completes,{worker,seq:1,kind:'completed',text:'Natural result'})).status,200);
  const newer=await submit('A later run');
  const endedId=randomUUID();
  assert.deepEqual(await call(stopCommandPath(sonetto,endedId),'POST',stopTarget(completes)),
    stopReceipt(sonetto,endedId,completes,'alreadyEnded'));
  assert.equal(store.turn(newer).status,'queued');
  store.db.prepare('INSERT INTO turn_annotations(turnId,version,deletedAt) VALUES(?,?,?)').run(first,randomUUID(),Date.now());
  assert.equal((await call(path)).status,404);
  const archivedId=randomUUID();
  store.db.prepare('UPDATE sessions SET archived=1 WHERE id=?').run(sonetto);
  assert.equal((await call(rollbackPath)).status,404);
  assert.equal((await call(workbenchPath)).data.capabilities.managedStopCommandVersion,undefined);
  assert.equal((await call(stopCommandPath(sonetto,archivedId),'POST',stopTarget(newer))).status,404);
  assert.equal(store.turn(newer).status,'queued');
});

test('native stop receipt survives the lost HTTP response and remains bound to the original owner', async t=>{
  const {store,call,sonetto,dropResponse,reopen}=await workbenchFixture(t,{ownerId:'original-owner'});
  const execution=(await call('/v1/sessions/'+sonetto+'/messages','POST',
    {message:'One stop with no reply',requestId:randomUUID()})).data.id;
  const id=randomUUID(), path=stopCommandPath(sonetto,id);
  dropResponse(path);
  await assert.rejects(call(path,'POST',stopTarget(execution)),/fetch failed/);
  assert.equal(store.turn(execution).status,'cancelled');
  const persisted=store.db.prepare('SELECT actor,disposition FROM harness_workbench_stop_commands WHERE commandId=?').get(id);
  assert.equal(persisted.actor,'user:original-owner');
  assert.equal(persisted.disposition,'stoppedByCommand');

  const rotated='r'.repeat(43);
  reopen({pairingToken:rotated},true);
  assert.equal((await call(path)).status,401);
  const confirmed=stopReceipt(sonetto,id,execution,'stoppedByCommand');
  assert.deepEqual(await call(path,'GET',undefined,rotated),confirmed);
  assert.deepEqual(await call(path,'POST',stopTarget(execution),rotated),confirmed);
  reopen({pairingToken:rotated,ownerId:'different-owner'},true);
  assert.equal((await call(path,'GET',undefined,rotated)).status,404);
  assert.equal((await call(path,'POST',stopTarget(execution),rotated)).status,404);
  assert.equal(store.db.prepare('SELECT count(*) AS total FROM harness_workbench_stop_commands').get().total,1);
});

test('native stop distinguishes a live input and manager forward from their physical execution', async t=>{
  const {store,call,sonetto,vertin,worker,workerAction,project}=await workbenchFixture(t);
  const send=async (session,message)=>{
    const response=await call('/v1/sessions/'+session+'/messages','POST',{requestId:randomUUID(),message});
    assert.equal(response.status,202,JSON.stringify(response));
    return response.data.id;
  };
  const stop=(session,id,command=randomUUID())=>call(stopCommandPath(session,command),'POST',stopTarget(id));
  const original=await send(sonetto,'Original manager run');
  assert.equal((await workerAction('claim',{project,worker})).data.job.id,original);
  assert.equal((await workerAction(original,{worker,kind:'heartbeat',liveInput:true})).status,200);
  const vertinClaim=await call('/v1/harness/Vertin/claim','POST',{project,worker:randomUUID()},'b'.repeat(43));
  assert.equal(vertinClaim.status,200);
  assert.equal(vertinClaim.data.job,null);
  const input=await send(vertin,'Live addition to existing project');
  const inputRow=store.db.prepare('SELECT * FROM harness_live_inputs WHERE id=?').get(input);
  assert.equal(inputRow.job,original);
  assert.equal((await stop(vertin,input)).data.disposition,'targetChanged');
  assert.equal((await stop(sonetto,inputRow.mirror)).status,404);
  // Compatibility fixture: an original input row with its own physical admission.
  // A history-only placeholder above cannot stop its linked worker.
  store.db.prepare("UPDATE turns SET status='queued' WHERE id=?").run(input);
  const visible=(await call('/v1/sessions')).data.sessions.find(row=>row.id===vertin);
  assert.equal(visible.activeTurnId,input);
  assert.equal((await stop(vertin,input)).data.disposition,'stoppedByCommand');
  assert.equal(store.turn(input).status,'cancelled');
  assert.equal(store.turn(original).status,'running');
  assert.equal((await workerAction(original,{worker,kind:'heartbeat',liveInput:true,sealInput:true})).status,200);

  const projected=await send(vertin,'Wait for the manager');
  const forwarded=store.db.prepare('SELECT j.id,f.pending FROM harness_jobs j JOIN harness_manager_forwards f ON f.job=j.id WHERE j.mirror=?').get(projected);
  assert.equal(forwarded.pending,1);
  assert.equal((await stop(vertin,projected)).status,404);
  assert.equal((await stop(sonetto,forwarded.id)).data.disposition,'targetChanged');
  assert.equal((await workerAction(original,{worker,seq:1,kind:'completed',text:'Original finished'})).status,200);
  assert.equal((await workerAction('claim',{project,worker})).data.job.id,forwarded.id);
  assert.equal((await stop(sonetto,forwarded.id)).data.disposition,'stoppedByCommand');
  assert.equal(store.turn(forwarded.id).status,'cancelled');
});

function phoneProgressReader(call, session) {
  return async ({token='1',cursor,owner,scoped=true}={})=>{
    const path=`/v1/sync?sessionId=${session}${scoped?'&limit=20':''}${cursor?'&cursor='+encodeURIComponent(cursor):''}`;
    return call(path,'GET',undefined,owner,{'x-sonetto-sync':token});
  };
}

test('project assistant progress uses the anchored root proof and clears with lease, permissions and process identity', async t=>{
  const {store,call,sonetto,vertin,project,workerAction,reopen}=await workbenchFixture(t);
  const affinity='a'.repeat(64);
  const sessionPath='/v1/sessions/'+sonetto;
  const read=phoneProgressReader(call,sonetto);
  const start=async (message, worker=randomUUID())=>{
    const submission=await call(sessionPath+'/messages','POST',{requestId:randomUUID(),message});
    assert.equal(submission.status,202);
    const claim=await workerAction('claim',{project,worker,affinity});
    assert.equal(claim.data.job.id,submission.data.id);
    return bind(claim.data.job,worker);
  };
  const bind=(job,worker)=>{
    let seq=job.seq;
    const rootSessionId='native-root';
    assert.match(job.assistantDraftClaim,/^[0-9a-f-]{36}$/);
    const send=(kind,more={})=>workerAction(job.id,{kind,worker,seq:++seq,...more});
    const activity=(kind,id,text,proof)=>send('activity',{activity:{kind,id,text,name:'tool'},assistantDraftProof:proof});
    const draft=(text,{root=rootSessionId,id=root+'/answer/1/1',proof={rootSessionId:root,claimId:job.assistantDraftClaim}}={})=>
      activity('assistantDraft',id,text,proof);
    return {job,worker,send,activity,draft};
  };

  const secret='fixture-preview-protected';
  store.life.protect([secret]);
  const run=await start('Produce a safe short update');
  const original=(await read()).data;
  assert.equal(original.session.assistantProgress,undefined);
  assert.equal(original.session.turns.find(row=>row.id===run.job.id).status,'running');
  assert.equal((await run.send('progress',{text:'Internal tool status and /tmp/unshared-path'})).status,200);
  assert.equal((await run.activity('toolStart','tool/1','/tmp/unshared-path')).status,200);
  assert.equal((await run.draft('Legacy draft',{proof:null})).status,200);
  assert.equal((await run.draft('Child draft',{id:'child/native-root/answer/1/1'})).status,200);
  assert.equal((await run.draft('Bad lease proof',{proof:{rootSessionId:'native-root',claimId:randomUUID()}})).status,200);
  const before=(await read()).data;
  assert.equal(before.session.assistantProgress,undefined);
  assert.equal((await run.draft('Checking the first part fixture-preview-')).status,200);
  const first=(await read({token:before.snapshotToken,cursor:before.cursor})).data;
  assert.equal(first.cursor,before.cursor);
  assert.notEqual(first.snapshotToken,before.snapshotToken);
  assert.deepEqual(first.changes,[]);
  assert.deepEqual(first.session.assistantProgress,{
    turnId:run.job.id, revision:first.session.assistantProgress.revision,text:'Checking the first part',
  });
  assert.match(first.session.assistantProgress.revision,/^[0-9a-f-]{36}$/);
  assert.equal(first.session.turns.find(row=>row.id===run.job.id).streamingReply,undefined);
  assert.equal((await read({owner:null})).data.session.assistantProgress,undefined);
  assert.equal((await read({scoped:false})).data.session.assistantProgress,undefined);
  assert.equal((await read({owner:'wrong-owner'})).status,401);
  assert.equal((await phoneProgressReader(call,vertin)()).data.session.assistantProgress,undefined);
  assert.equal((await read({token:first.snapshotToken,cursor:first.cursor})).data.unchanged,true);
  assert.equal((await run.draft('Alternate root cannot replace it',{root:'other-root'})).status,200);
  assert.equal((await read({token:first.snapshotToken,cursor:first.cursor})).data.unchanged,true);

  assert.equal((await run.draft('Checking the first part '+secret+' and a second part')).status,200);
  const second=(await read({token:first.snapshotToken,cursor:first.cursor})).data;
  assert.equal(second.cursor,first.cursor);
  assert.notEqual(second.snapshotToken,first.snapshotToken);
  assert.notEqual(second.session.assistantProgress.revision,first.session.assistantProgress.revision);
  assert.equal(second.session.assistantProgress.text,'Checking the first part [REDACTED] and a second part');
  assert.equal((await run.send('checkpoint',{checkpoint:randomUUID(),pause:'project'})).status,200);
  assert.equal((await read()).data.session.assistantProgress,undefined);
  const nextWorker=randomUUID();
  const next=bind((await workerAction('claim',{project,worker:nextWorker,affinity})).data.job,nextWorker);
  assert.equal(next.job.id,run.job.id);
  assert.notEqual(next.job.assistantDraftClaim,run.job.assistantDraftClaim);
  assert.equal((await run.draft('Old lease cannot publish')).status,403);
  assert.equal((await read()).data.session.assistantProgress,undefined);
  assert.equal((await next.draft('The new lease has begun',{id:'native-root/answer/2/1'})).status,200);
  assert.equal((await read()).data.session.assistantProgress.text,'The new lease has begun');

  const permission=store.permissions.list()[0];
  store.permissions.change(permission.scope,{version:permission.version,decision:'revoke'});
  const withdrawn=(await read()).data;
  assert.equal(withdrawn.session.assistantProgress,undefined);
  assert.equal((await next.draft('Old authorizations cannot publish')).status,200);
  assert.equal((await read()).data.session.assistantProgress,undefined);
  assert.equal((await next.send('completed',{text:'Work done',modelText:'Final assistant answer.'})).status,200);
  const terminal=(await read()).data;
  assert.equal(terminal.session.assistantProgress,undefined);
  assert.match(terminal.session.turns.find(row=>row.id===next.job.id).reply,/Final assistant answer/);
  assert.equal(terminal.session.turns.find(row=>row.id===next.job.id).streamingReply,undefined);

  const append=await start('Appending input clears root progress');
  assert.equal((await append.draft('Original context progress')).status,200);
  assert.equal((await read()).data.session.assistantProgress.text,'Original context progress');
  const heartbeat=()=>workerAction(append.job.id,{kind:'heartbeat',worker:append.worker,liveInput:true});
  assert.equal((await heartbeat()).status,200);
  const input=await call(sessionPath+'/messages','POST',{requestId:randomUUID(),message:'An additional input'});
  assert.equal(input.status,202);
  assert.equal((await heartbeat()).data.inputs[0].id,input.data.id);
  assert.equal((await read()).data.session.assistantProgress,undefined);
  assert.equal((await append.draft('Appended model input cannot become a root preview')).status,200);
  assert.equal((await read()).data.session.assistantProgress,undefined);
  assert.equal((await append.send('completed',{text:'Done after additional input'})).status,200);

  const memory=await start('Scope changes prevent replay');
  assert.equal((await memory.draft('Draft bound to its context')).status,200);
  const active=(await read()).data;
  assert.equal(active.session.assistantProgress.text,'Draft bound to its context');
  store.life.writeMemory({sessionId:sonetto,key:'Changed assumption',value:'new state',expectedVersion:null});
  const contextChanged=(await read({token:active.snapshotToken,cursor:active.cursor})).data;
  assert.notEqual(contextChanged.snapshotToken,active.snapshotToken);
  assert.equal(contextChanged.session.assistantProgress,undefined);
  assert.equal((await memory.send('failed',{text:'No longer current'})).status,200);

  const pending=await start('Stop clears an active sample');
  assert.equal((await pending.draft('Currently working')).status,200);
  assert.equal((await read()).data.session.assistantProgress.text,'Currently working');
  assert.equal((await call(stopCommandPath(sonetto,randomUUID()),'POST',stopTarget(pending.job.id))).data.disposition,'stoppedByCommand');
  assert.equal((await read()).data.session.assistantProgress,undefined);
  assert.equal((await pending.draft('Late progress')).status,409);

  const crash=await start('Controller cold reopen');
  assert.equal((await crash.draft('Discard on reopen')).status,200);
  assert.equal((await read()).data.session.assistantProgress.text,'Discard on reopen');
  reopen(undefined,true);
  assert.equal((await read()).data.session.assistantProgress,undefined);
  const reClaim=(await workerAction('claim',{project,worker:crash.worker,affinity})).data.job;
  assert.equal(reClaim.id,crash.job.id);
  assert.equal(reClaim.assistantDraftClaim,undefined);
  assert.equal((await crash.draft('Old accepted worker context is not re-admitted')).status,200);
  assert.equal((await read()).data.session.assistantProgress,undefined);
  assert.equal((await crash.send('completed',{text:'Actually complete',modelText:'Final cold answer.'})).status,200);
  assert.match((await read()).data.session.turns.find(row=>row.id===crash.job.id).reply,/Final cold answer/);
});

test('mobile display reasoning is opt-in and has the active original turn lease', async t=>{
  const {call,sonetto,vertin,project,worker,workerAction,reopen}=await workbenchFixture(t);
  const read=(session=sonetto,options={})=>call('/v1/sync?sessionId='+session+
    (options.scoped===false?'':'&limit=100')+(options.optIn===false?'':'&displayReasoning=1')+
    (options.cursor?'&cursor='+encodeURIComponent(options.cursor):''),'GET',undefined,options.owner,
    {'x-sonetto-sync':options.token??'1'});
  const accepted=await call('/v1/sessions/'+sonetto+'/messages','POST',{requestId:randomUUID(),message:'Show the authorized thought separately'});
  const {job}=(await workerAction('claim',{project,worker})).data;
  assert.equal(job.id,accepted.data.id);
  let seq=job.seq;
  const root='fixture-native-root';
  const proof={claimId:job.assistantDraftClaim,rootSessionId:root};
  const data=(text,id=root+'/model/1/1',claim=proof,endedAt)=>({worker,seq:++seq,kind:'activity',
    activity:{kind:'modelReasoning',id,reasoning:{text,startedAt:1,endedAt},privateReplay:'not a display field'},assistantDraftProof:claim});
  const publish=async(...args)=>assert.equal((await workerAction(job.id,data(...args))).status,200);
  const initial=(await read()).data;
  assert.equal(initial.session.assistantDisplayReasoning,undefined);
  await publish('child thought','child/'+root+'/model/1/1');
  await publish('old worker thought',root+'/model/1/1',{...proof,claimId:randomUUID()});
  assert.equal((await read()).data.session.assistantDisplayReasoning,undefined);
  await publish('first displayable segment');
  const first=(await read(sonetto,{cursor:initial.cursor,token:initial.snapshotToken})).data;
  const sample=first.session.assistantDisplayReasoning;
  assert.deepEqual(sample,{turnId:job.id,rowId:sample.rowId,revision:sample.revision,text:'first displayable segment',streaming:true});
  for(const id of [sample.rowId,sample.revision]) assert.match(id,/^[0-9a-f-]{36}$/);
  assert.equal(first.cursor,initial.cursor);
  assert.notEqual(first.snapshotToken,initial.snapshotToken);
  assert.equal((await read(sonetto,{cursor:first.cursor,token:first.snapshotToken})).data.unchanged,true);
  assert.equal((await read(sonetto,{optIn:false})).data.session.assistantDisplayReasoning,undefined);
  assert.equal((await read(sonetto,{scoped:false})).data.session.assistantDisplayReasoning,undefined);
  assert.equal((await read(sonetto,{owner:null})).data.session.assistantDisplayReasoning,undefined);
  assert.equal((await read(sonetto,{owner:'foreign-owner'})).status,401);
  assert.equal((await read(vertin)).data.session.assistantDisplayReasoning,undefined);
  const foreign=await call('/v1/harness/Vertin/'+job.id,'POST',data('foreign role thought'),'b'.repeat(43));
  assert.ok([403,404].includes(foreign.status));
  seq--; // A denied worker event consumes no sequence in the original lease.
  await publish('first displayable segment, then the second',root+'/model/1/1',proof,2);
  const second=(await read(sonetto,{cursor:first.cursor,token:first.snapshotToken})).data;
  assert.equal(second.cursor,first.cursor);
  assert.notEqual(second.snapshotToken,first.snapshotToken);
  assert.deepEqual(second.session.assistantDisplayReasoning,{...sample,revision:second.session.assistantDisplayReasoning.revision,
    text:'first displayable segment, then the second',streaming:false});
  assert.notEqual(second.session.assistantDisplayReasoning.revision,sample.revision);
  assert.equal(second.session.turns.find(turn=>turn.id===job.id).streamingReply,undefined);
  reopen(undefined,true);
  assert.equal((await read()).data.session.assistantDisplayReasoning,undefined);
  await publish('The old process proof cannot revive a private display');
  assert.equal((await read()).data.session.assistantDisplayReasoning,undefined);
  assert.equal((await workerAction(job.id,{worker,seq:++seq,kind:'completed',text:'Internal status',modelText:'Exact final answer'})).status,200);
  const settled=(await read()).data.session;
  assert.equal(settled.assistantDisplayReasoning,undefined);
  assert.equal(settled.turns.find(turn=>turn.id===job.id).reply,'Exact final answer');
  assert.equal(settled.completedDisplayReasoningTurns,undefined);
});

test('completed mobile thinking is bound to the original turn and pairing after SQLite reopen', async t=>{
  const {call,sonetto,vertin,project,worker,workerAction,reopen,store}=await workbenchFixture(t,{ownerId:'same-owner'});
  const sync=(session=sonetto,token,optIn=true)=>call('/v1/sync?sessionId='+session+'&limit=100'+
    (optIn?'&displayReasoning=1':''),'GET',undefined,token);
  const path=(session,turn)=>'/v1/sessions/'+session+'/turns/'+turn+'/display-reasoning';
  const submitted=await call('/v1/sessions/'+sonetto+'/messages','POST',{requestId:randomUUID(),message:'Display safely'});
  const {job}=(await workerAction('claim',{project,worker})).data;
  assert.equal(job.id,submitted.data.id);
  const root='native-root';
  const opted={claimId:job.assistantDraftClaim,rootSessionId:root};
  let seq=job.seq;
  const activity=(id,text,proof)=>workerAction(job.id,{worker,seq:++seq,kind:'activity',assistantDraftProof:proof,
    activity:{kind:'modelReasoning',id,reasoning:{text,startedAt:1,endedAt:2},providerReplay:'never exported'}});
  const completed=path(sonetto,job.id);
  const display='An authorized, settled display segment';
  assert.equal((await activity(root+'/model/1/1',display,opted)).status,200);
  assert.equal((await activity(root+'/model/2/1','Unproved activity from a later step')).status,200);
  const active=(await sync()).data.session.assistantDisplayReasoning;
  assert.equal(active.text,display);
  assert.equal(active.streaming,false);
  assert.equal((await call(completed)).status,404);
  const mirror=(await sync(vertin)).data.session.turns.at(-1).id;
  assert.equal((await workerAction(job.id,{worker,seq:++seq,kind:'completed',text:'Status only',modelText:'Exact reply'})).status,200);
  const check=async()=>{
    const view=(await sync()).data.session;
    assert.equal(view.assistantDisplayReasoning,undefined);
    assert.deepEqual(view.completedDisplayReasoningTurns,[{turnId:job.id,rowId:active.rowId}]);
    assert.equal(view.turns.find(row=>row.id===job.id).reply,'Exact reply');
    assert.ok(!JSON.stringify(view).includes(display));
    assert.deepEqual(await call(completed),{status:200,data:{sessionId:sonetto,turnId:job.id,rowId:active.rowId,text:display}});
  };
  await check();
  assert.equal((await sync(sonetto,undefined,false)).data.session.completedDisplayReasoningTurns,undefined);
  assert.equal((await sync(sonetto,null)).data.session.completedDisplayReasoningTurns,undefined);
  assert.equal((await call(completed,'GET',undefined,null)).status,401);
  assert.equal((await call(path(vertin,job.id))).status,404);
  assert.equal((await call(path(vertin,mirror))).status,404);
  assert.ok(!(await call('/v1/sessions/'+sonetto+'/workbench')).data.turns.some(turn=>turn.completedDisplayReasoningTurns));
  reopen(undefined,true);
  await check();
  const newPairing='p'.repeat(43);
  reopen({pairingToken:newPairing},true);
  assert.equal((await call(completed)).status,401);
  assert.equal((await call(completed,'GET',undefined,newPairing)).status,404);
  assert.equal((await sync(sonetto,newPairing)).data.session.completedDisplayReasoningTurns,undefined);
  reopen(undefined,true);
  const permission=store.permissions.list()[0];
  store.permissions.change(permission.scope,{version:permission.version,decision:'revoke'});
  assert.equal((await call(completed)).status,404);
  assert.equal((await sync()).data.session.completedDisplayReasoningTurns,undefined);
});

test('current protection retires only affected mobile thinking in live, settled and cold reads', async t=>{
  const {call,sonetto,project,workerAction,reopen,store}=await workbenchFixture(t);
  const read=async(previous)=> (await call('/v1/sync?sessionId='+sonetto+'&limit=100&displayReasoning=1'+
    (previous?'&cursor='+encodeURIComponent(previous.cursor):''),'GET',undefined,undefined,
    {'x-sonetto-sync':previous?.snapshotToken??'1'})).data;
  const detail=turn=>call('/v1/sessions/'+sonetto+'/turns/'+turn+'/display-reasoning');
  const start=async(message)=>{
    const submitted=await call('/v1/sessions/'+sonetto+'/messages','POST',{requestId:randomUUID(),message});
    assert.equal(submitted.status,202);
    const worker=randomUUID();
    const {job}=(await workerAction('claim',{project,worker})).data;
    assert.equal(job.id,submitted.data.id);
    let seq=job.seq;
    const send=async(kind,data)=>assert.equal((await workerAction(job.id,{kind,worker,seq:++seq,...data})).status,200);
    return {turn:job.id, thought:(text,settled=false)=>send('activity',{
      activity:{kind:'modelReasoning',id:'fixture-root/model/1/1',reasoning:{text,startedAt:1,...(settled?{endedAt:2}:{})}},
      assistantDraftProof:{claimId:job.assistantDraftClaim,rootSessionId:'fixture-root'}}),
      complete:modelText=>send('completed',{text:'Execution status',modelText})};
  };
  const disappeared=(previous,next)=>{
    assert.equal(next.cursor,previous.cursor);
    assert.notEqual(next.snapshotToken,previous.snapshotToken);
    assert.equal(next.session.assistantDisplayReasoning,undefined);
  };
  const safeText='**普通思考。** Safe punctuation, code and emoji 🙂.';
  const safe=await start('Unrelated safe turn');
  await safe.thought(safeText,true);
  await safe.complete('**Exact safe reply.**');
  const safeRow=(await detail(safe.turn)).data.rowId;
  const safeMarkers=[{turnId:safe.turn,rowId:safeRow}];
  assert.equal((await detail(safe.turn)).data.text,safeText);

  const warmLiteral='fixture-new-warm-literal-4062',coldLiteral='fixture-new-cold-literal-4063';
  const liveLiteral='fixture-new-live-literal-4061';
  const active=await start('Original protected display turn');
  await active.thought('Safe intro '+liveLiteral+' safe suffix.');
  const live=await read();
  assert.ok(live.session.assistantDisplayReasoning.text.includes(liveLiteral));
  const context=store.life.contextVersion();
  store.life.protect([liveLiteral]);
  assert.equal(store.life.contextVersion(),context);
  const afterLive=await read(live);
  disappeared(live,afterLive);
  assert.deepEqual(afterLive.session.completedDisplayReasoningTurns,safeMarkers);

  await active.thought('Another eligible prefix: fixture-unfinished');
  const partial=await read();
  assert.ok(partial.session.assistantDisplayReasoning.text.endsWith('fixture-unfinished'));
  store.life.protect(['fixture-unfinished-new-literal-4064']);
  disappeared(partial,await read(partial));

  const finalThought='Display text '+warmLiteral+' '+coldLiteral+' safe suffix.';
  await active.thought(finalThought,true);
  await active.complete('**Exact original reply.**');
  const completed=await read();
  assert.equal(completed.session.completedDisplayReasoningTurns.length,2);
  assert.equal((await detail(active.turn)).data.text,finalThought);
  store.life.protect([warmLiteral]);
  assert.equal(store.life.contextVersion(),context);
  const afterComplete=await read(completed);
  disappeared(completed,afterComplete);
  assert.deepEqual(afterComplete.session.completedDisplayReasoningTurns,safeMarkers);
  assert.equal((await detail(active.turn)).status,404);
  assert.equal((await detail(safe.turn)).data.text,safeText);

  const pending=await start('Protection changes just before final receipt');
  const settleLiteral='fixture-new-settlement-literal-4065';
  await pending.thought('Thought '+settleLiteral+' before permission checking.',true);
  assert.equal((await read()).session.assistantDisplayReasoning.turnId,pending.turn);
  store.life.protect([settleLiteral]);
  await pending.complete('Exact settlement reply');
  assert.equal(store.db.prepare('SELECT 1 FROM harness_completed_display_reasoning WHERE turnId=?').get(pending.turn),undefined);

  // The cold process only has a new rule, so it independently withdraws the old row.
  reopen(undefined,true);
  const beforeCold=await read();
  assert.equal(beforeCold.session.completedDisplayReasoningTurns.length,2);
  reopen({protectedLiterals:[coldLiteral]},true);
  const cold=await read(beforeCold);
  disappeared(beforeCold,cold);
  assert.deepEqual(cold.session.completedDisplayReasoningTurns,safeMarkers);
  assert.equal((await detail(active.turn)).status,404);
  assert.equal((await detail(safe.turn)).data.text,safeText);
  assert.equal(cold.session.turns.find(turn=>turn.id===active.turn).reply,'**Exact original reply.**');
  assert.equal(cold.session.turns.find(turn=>turn.id===safe.turn).reply,'**Exact safe reply.**');
});

test('actual project worker publishes only its typed own root SDK answer before completion', {timeout:45_000}, async t=>{
  if (!await stdioAllowed(t)) return;
  const {store,call,sonetto,project,workerToken,origin}=await workbenchFixture(t);
  const read=phoneProgressReader(call,sonetto);
  let stream;
  const model=createServer(async (request,response)=>{
    for await (const _ of request) { /* Drain the SDK request. */ }
    if (request.url!=='/v1/chat/completions') { response.writeHead(404).end(); return; }
    stream=response;
    stream.writeHead(200,{'content-type':'text/event-stream'});
    frame({role:'assistant',reasoning_content:'Fixture private reasoning'});
    frame({content:'Checking the first step.'});
  });
  function frame(delta,finish_reason=null) {
    stream.write('data: '+JSON.stringify({id:'project-live-sdk',object:'chat.completion.chunk',created:1,model:'fixture',
      choices:[{index:0,delta,finish_reason}]})+'\n\n');
  }
  t.after(()=>{model.closeAllConnections();model.close();});
  await new Promise(resolve=>model.listen(0,'127.0.0.1',resolve));
  const workspace=join(store.dataDir,'progress-fixture.txt');
  await writeFile(workspace,'fixture project');
  const submitted=await call('/v1/sessions/'+sonetto+'/messages','POST',{requestId:randomUUID(),message:'Check progress'});
  assert.equal(submitted.status,202);
  const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^MUSE_/i.test(key)));
  const running=promisify(execFile)(process.execPath,['harness/chat-worker.mjs','Sonetto',workspace,'--once'],{
    timeout:30_000,env:{...env,MUSE_HARNESS_PROJECT:project,MUSE_HARNESS_CHAT_URL:origin,
      MUSE_HARNESS_WORKER_TOKEN:workerToken,MUSE_HARNESS_SESSION_ROOT:join(store.dataDir,'progress-worker'),
      MUSE_HARNESS_PROFILE:'product',MUSE_LLM_API_KEY:'fixture',MUSE_LLM_MODEL:'fixture',
      MUSE_LLM_BASE_URL:'http://127.0.0.1:'+model.address().port,
      TMPDIR:store.dataDir,TMP:store.dataDir,TEMP:store.dataDir},
  });
  void running.catch(()=>{});
  try {
    await until(()=>stream,12_000);
    const first=await until(async ()=>{
      const snapshot=(await read()).data;
      return snapshot.session?.assistantProgress?.text==='Checking the first step.' && snapshot;
    },12_000);
    assert.equal(first.session.assistantProgress.turnId,submitted.data.id);
    assert.equal(stream.writableEnded,false);
    frame({content:' The second step is next.'});
    const second=await until(async ()=>{
      const snapshot=(await read({cursor:first.cursor,token:first.snapshotToken})).data;
      return snapshot.session?.assistantProgress?.text==='Checking the first step. The second step is next.' && snapshot;
    },8_000);
    assert.notEqual(second.snapshotToken,first.snapshotToken);
    assert.equal(second.cursor,first.cursor);
    assert.equal(stream.writableEnded,false);
    frame({},'stop');
    stream.end('data: [DONE]\n\n');
    const result=await running;
    assert.match(result.stdout,/"status":"completed"/);
    const final=(await read()).data.session;
    assert.equal(final.assistantProgress,undefined);
    assert.match(final.turns.find(row=>row.id===submitted.data.id).reply,/Checking the first step. The second step is next./);
  } finally {
    if (stream && !stream.writableEnded) stream.destroy();
    await running.catch(()=>{});
  }
});

test('project forks enumerate durable read-only history and run input without mirroring to the parent', async t=>{
  const {store,call,sonetto,vertin,worker,workerAction,project,reopen}=await workbenchFixture(t);
  const route=id=>'/v1/sessions/'+id;
  async function complete(session,message,modelText='Exact synthetic reply') {
    const accepted=await call(route(session)+'/messages','POST',{requestId:randomUUID(),message});
    assert.equal(accepted.status,202);
    const {job}= (await workerAction('claim',{project,worker})).data;
    assert.equal(job.id,accepted.data.id);
    assert.equal((await workerAction(job.id,{worker,seq:1,kind:'completed',text:'Synthetic result',modelText})).status,200);
    return job;
  }
  const fork=(parent,turnId,requestId)=>call(route(parent)+'/workbench/fork','POST',{turnId,requestId});
  const anchor=await complete(sonetto,'Original fork anchor');
  const requestId=randomUUID();
  const created=await fork(sonetto,anchor.id,requestId);
  assert.equal(created.status,201);
  const branch=created.data.sessionId;
  const newer=await complete(sonetto,'Parent-only text');
  assert.deepEqual(await fork(sonetto,anchor.id,requestId),{status:200,data:{...created.data,replayed:true}});
  assert.equal((await fork(sonetto,newer.id,requestId)).data.error,'message_request_conflict');
  assert.equal((await fork(vertin,anchor.id,randomUUID())).status,404);
  reopen();
  assert.deepEqual((await call(route(sonetto)+'/workbench/branches')).data.map(row=>row.id),[branch]);
  const before=(await call('/v1/sync?sessionId='+branch)).data;
  assert.equal(before.session.hasInheritedHistory,true);
  assert.equal(before.sessions.find(session=>session.id===branch).hasHistory,1);
  assert.deepEqual(before.session.turns,[]);
  const inherited=(await call(route(branch)+'/inherited-history')).data.turns;
  assert.deepEqual(inherited.map(row=>row.id),[anchor.id]);
  assert.equal(inherited[0].reply,'Exact synthetic reply');
  const snapshot=(await call(route(branch)+'/workbench')).data;
  assert.deepEqual(snapshot.turns.map(row=>[row.id,row.inherited,row.canEdit,row.canFork,row.activity.length]),
    [[anchor.id,true,false,false,0]]);
  assert.equal(snapshot.turns[0].modelText,'Exact synthetic reply');

  const edited=await call('/v1/turns/'+newer.id+'/rerun-edited','POST',
    {sessionId:sonetto,requestId:randomUUID(),text:'Edited parent text'});
  assert.equal(edited.status,202);
  const editClaim=await workerAction('claim',{project,worker});
  assert.equal(editClaim.data.job.id,edited.data.turnId);
  assert.equal((await workerAction(edited.data.turnId,{worker,seq:1,kind:'completed',text:'Synthetic result'})).status,200);
  const newFork=await fork(sonetto,edited.data.turnId,randomUUID());
  assert.deepEqual((await call(route(newFork.data.sessionId)+'/inherited-history')).data.turns.map(row=>[row.id,row.reply]),
    [[anchor.id,'Exact synthetic reply'],[edited.data.turnId,store.life.retainedTurnText(store.turn(edited.data.turnId)).reply]]);

  const branchJob=await complete(branch,'Independent branch input');
  assert.equal(branchJob.context.session,branch);
  assert.equal(branchJob.context.previousJob,null);
  assert.deepEqual(branchJob.history.map(row=>row.message),['Original fork anchor']);
  assert.equal(store.db.prepare('SELECT mirror FROM harness_jobs WHERE id=?').get(branchJob.id).mirror,null);
  assert.ok(!(await call(route(sonetto))).data.turns.some(turn=>turn.message==='Independent branch input'));
  assert.ok(!(await call(route(vertin))).data.turns.some(turn=>turn.message.includes('Independent branch input')));
  const nested=await fork(branch,branchJob.id,randomUUID());
  const nestedHistory=route(nested.data.sessionId)+'/inherited-history';
  const newestPage=(await call(nestedHistory+'?limit=1')).data;
  assert.deepEqual(newestPage.turns.map(row=>[row.id,row.reply]),[[branchJob.id,'Exact synthetic reply']]);
  const olderPage=nestedHistory+'?limit=1&before='+newestPage.before+'&revision='+newestPage.revision;
  assert.deepEqual((await call(olderPage)).data.turns.map(row=>[row.id,row.reply]),[[anchor.id,'Exact synthetic reply']]);
  assert.equal((await call(nestedHistory,'GET',undefined,'invalid')).status,401);
  // Existing user-only cuts may have a Worker final body on the source turn.
  store.db.prepare('UPDATE conversation_branches SET cutUserOnly=1 WHERE sessionId=?').run(nested.data.sessionId);
  assert.equal((await call(nestedHistory)).data.turns.at(-1).reply,null);

  const empty=await complete(sonetto,'No model answer',' \n ');
  const emptyFork=await fork(sonetto,empty.id,randomUUID());
  assert.equal((await call(route(emptyFork.data.sessionId)+'/inherited-history')).data.turns.at(-1).reply,null);
  const longBody='Only an authorized tail is retained.\n'+'answer text '.repeat(2000);
  const long=await complete(sonetto,'Large model answer',longBody);
  const longFork=await fork(sonetto,long.id,randomUUID());
  assert.equal((await call(route(longFork.data.sessionId)+'/inherited-history')).data.turns.at(-1).reply,longBody.slice(-24000));
  assert.equal((await call(route(branch)+'/messages','POST',{requestId:randomUUID(),message:'/rollback'})).status,409);

  const enqueued=await call(route(branch)+'/messages','POST',{requestId:randomUUID(),message:'Branch whose source is soon deleted'});
  assert.equal(enqueued.status,202);
  const activePage=(await call(nestedHistory+'?limit=1')).data;
  const memory=store.life.writeMemory({sessionId:sonetto,sourceTurnId:anchor.id,key:'source-memory',value:'source value',expectedVersion:null});
  store.life.forget(memory.key,memory.version);
  const hidden=(await call(route(branch)+'/inherited-history')).data.turns[0];
  assert.deepEqual([hidden.id,hidden.message,hidden.reply],[anchor.id,'[已更正或忘记]',null]);
  assert.equal((await call(nestedHistory+'?limit=1&before='+activePage.before+'&revision='+activePage.revision)).data.error,'history_changed');
  store.db.prepare('UPDATE sessions SET deletedAt=? WHERE id=?').run(Date.now(),sonetto);
  assert.equal((await workerAction('claim',{project,worker})).data.job,null);
  assert.equal(store.turn(enqueued.data.id).status,'failed');
});

test('managed fork keeps the promoted task lineage and the same scoped receipt across H reopen', async t=>{
  const {store,call,sonetto,vertin,worker,project,reopen}=await workbenchFixture(t);
  const scope='?project='+encodeURIComponent(project), path='/v1/sessions/'+vertin+'/workbench/tasks';
  const workerToken='b'.repeat(43);
  const workerCall=(action,data)=>call('/v1/harness/Vertin/'+action,'POST',data,workerToken);
  await workerCall('claim',{project,worker});
  const task=(await call(path+scope,'POST',{requestId:randomUUID(),fingerprint:'a'.repeat(64),modelVersion:'1'})).data.session;
  const anchor=(await call('/v1/sessions/'+task+'/messages','POST',{requestId:randomUUID(),message:'Managed fork anchor'})).data.id;
  assert.equal((await workerCall('claim',{project,worker})).data.job.id,anchor);
  assert.equal((await workerCall(anchor,{worker,seq:1,kind:'completed',text:'Complete',modelText:'Retained original'})).status,200);
  const requestId=randomUUID(), fork=path+'/forks/'+task+'/'+requestId;
  assert.deepEqual((await call(fork+scope)).data,{receipt:null});
  assert.equal((await call(fork+'?project=foreign','POST',{turnId:anchor})).status,404);
  assert.equal((await call(path+'/forks/'+sonetto+'/'+requestId+scope,'POST',{turnId:anchor})).status,404);
  const first=await call(fork+scope,'POST',{turnId:anchor});
  assert.equal(first.status,201);
  const child=first.data.sessionId;
  assert.equal((await call(fork+scope,'POST',{turnId:randomUUID()})).status,409);
  assert.deepEqual((await call(fork+scope,'POST',{turnId:anchor})).data,{...first.data,replayed:true});
  reopen();
  const {replayed,...receipt}=first.data;
  assert.deepEqual((await call(fork+scope)).data,{receipt});
  const ledger=(await call(path+scope+'&view=index')).data.index;
  assert.deepEqual(ledger.map(row=>[row.id,row.parentSessionId]),[[vertin,null],[task,null],[child,task]]);
  const childPath='/v1/sessions/'+child;
  const inherited=(await call(childPath+'/workbench')).data.turns[0];
  assert.deepEqual([inherited.id,inherited.modelText,inherited.owned,inherited.canFork],[anchor,'Retained original',0,false]);
  assert.equal((await call(childPath+'/messages','POST',{requestId:randomUUID(),message:'Branch only'})).status,202);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM harness_workbench_forks').get().n,1);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM turns WHERE sessionId=? AND message=?').get(task,'Branch only').n,0);
});

for(const managed of [false,true]) test('native rewind previews and applies both file actions on the original real worker - '+(managed?'managed task':'primary'), {timeout:45_000}, async t=>{
  const fixture=await workbenchFixture(t);
  const {store,call,vertin,worker,project,origin,reopen}=fixture;
  const taskPath='/v1/sessions/'+vertin+'/workbench/tasks?project='+encodeURIComponent(project);
  const session=managed?(await call(taskPath,'POST',{requestId:randomUUID(),fingerprint:'b'.repeat(64),modelVersion:'1'})).data.session:fixture.sonetto;
  const role=managed?'Vertin':'Sonetto',workerToken=managed?'b'.repeat(43):fixture.workerToken;
  const workerAction=(verb,data)=>call('/v1/harness/'+role+'/'+verb,'POST',data,workerToken);
  const flow='/v1/sessions/'+session;
  const command=(id,token)=>call(flow+'/workbench/rewind-commands/'+id,'GET',undefined,token);
  assert.equal((await call(flow+'/workbench')).data.capabilities.managedFileRewindApplyVersion,undefined);
  const workspace=await realpath(await mkdir(join(store.dataDir,'rewind-workspace'),{recursive:true}));
  const workerRoot=await realpath(await mkdir(join(store.dataDir,'rewind-worker'),{recursive:true}));
  const settings=[hostname(),workerRoot,workspace];
  const affinity=createHash('sha256').update(JSON.stringify(settings)).digest('hex');
  if(managed) assert.equal((await workerAction('claim',{project,worker,affinity})).status,200);
  const original=join(workspace,'existing.txt');
  const created=join(workspace,'created.txt');
  await writeFile(original,'Before\n');
  const accepted=await call(flow+'/messages','POST',{requestId:randomUUID(),message:'Synthetic project file change'});
  assert.equal(accepted.status,202);
  const id=accepted.data.id;
  assert.equal((await workerAction('claim',{project,worker,affinity})).data.job.id,id);
  const requestId=randomUUID();
  const rewind='/v1/turns/'+id+'/rewind';
  const previewBody={sessionId:session,requestId};
  const lookup=requestId=>call(rewind+'?sessionId='+session+'&requestId='+requestId);
  assert.equal((await call(rewind+'/preview','POST',previewBody)).data.error,'workspace_rewind_turn_unavailable');

  const tools=new Map();
  registerProjectTools({on(){},tools:{register(tool){tools.set(tool.name,tool);}}},
    {workspace,filePath:workspace,editable:true,trace:join(store.dataDir,'rewind-tool-trace.jsonl')});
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
      assert.equal((await workerAction(id,{worker,seq:++seq,kind:'activity',
        activity:{kind:'toolStart',id:action,name,text:JSON.stringify(input)}})).status,200);
      const output=await tools.get(name).execute(input,exec);
      assert.equal((await workerAction(id,{worker,seq:++seq,kind:'activity',
        activity:{kind:'toolEnd',id:action,text:JSON.stringify(output)}})).status,200);
    }
  } finally {
    if (prior===undefined) delete process.env[key]; else process.env[key]=prior;
  }
  assert.equal((await workerAction(id,{worker,seq:++seq,kind:'completed',text:'Two files changed',hasRecordedEdits:true})).status,200);
  const workbench=async()=> (await call(flow+'/workbench')).data;
  assert.equal((await workbench()).capabilities.turnFileRewind,true);
  assert.equal((await workbench()).capabilities.managedFileRewindApplyVersion,managed?1:undefined);
  assert.equal((await workbench()).turns[0].canRewindFiles,true);
  assert.equal((await call(rewind+'/preview','POST',previewBody,'not-owner')).status,401);
  assert.equal((await call(rewind+'/preview','POST',{...previewBody,sessionId:vertin})).status,404);
  const pending=await call(rewind+'/preview','POST',previewBody);
  assert.deepEqual(pending,{status:202,data:{requestId,state:'queued',previewId:requestId}});
  assert.deepEqual(await call(rewind+'/preview','POST',previewBody),{status:200,data:pending.data});
  assert.equal((await workbench()).turns[0].rewound,undefined);
  assert.equal((await workerAction('claim',{project,worker,affinity})).data.job,null,'older workers cannot receive preview jobs');
  assert.equal((await workerAction('claim',{project,worker,affinity:'0'.repeat(64),fileRewind:true})).data.job,null);

  async function runWorker(phase,outcome='completed') {
    const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^MUSE_/i.test(key)));
    const run=promisify(execFile)(process.execPath,['harness/chat-worker.mjs',role,workspace,'--once','--edit'],{
      timeout:12_000,windowsHide:true,env:{...env,MUSE_HARNESS_PROJECT:project,MUSE_HARNESS_CHAT_URL:origin,
        MUSE_HARNESS_WORKER_TOKEN:workerToken,MUSE_HARNESS_SESSION_ROOT:workerRoot,TMPDIR:store.dataDir,TEMP:store.dataDir,TMP:store.dataDir},
    });
    if (outcome==='failed') {
      await assert.rejects(run,error=>{
        assert.equal(error.code,1);
        assert.match(error.stdout,new RegExp('"status":"failed","fileRewind":"'+phase+'"'));
        return true;
      });
    } else {
      const result=await run;
      assert.match(result.stdout,new RegExp('"status":"completed","fileRewind":"'+phase+'"'));
    }
  }
  await runWorker('preview');
  reopen();
  const ready=(await lookup(requestId)).data;
  assert.equal(ready.state,'completed');
  assert.equal(ready.preview.canApply,true);
  assert.deepEqual(ready.preview.safeFiles.map(({path,action})=>[path,action]),
    [['existing.txt','restore'],['created.txt','delete']]);
  assert.equal(await readFile(original,'utf8'),'After\n');
  assert.equal(await readFile(created,'utf8'),'New file\n');

  if(managed) {
    assert.equal((await command(requestId)).status,404,'preview phase is not an apply command');
    const saved=store.db.prepare('SELECT receipt FROM workspace_rewind_requests WHERE requestId=?').get(requestId).receipt;
    const mutate=store.db.prepare('UPDATE workspace_rewind_requests SET receipt=? WHERE requestId=?');
    const corrupt=JSON.parse(saved);corrupt.preview.canApply=false;
    corrupt.preview.unsafeFiles=[{path:'created.txt',reason:'external_modified',operationCount:1,toolNames:['Write']}];
    mutate.run(JSON.stringify(corrupt),requestId);
    assert.equal((await call(rewind,'POST',{sessionId:session,requestId:randomUUID(),previewId:requestId})).status,409);
    const wrongFiles=JSON.parse(saved);wrongFiles.preview.safeFiles[0].path='another.txt';
    mutate.run(JSON.stringify(wrongFiles),requestId);
    assert.equal((await call(rewind,'POST',{sessionId:session,requestId:randomUUID(),previewId:requestId})).status,409);
    assert.equal(store.db.prepare("SELECT count(*) AS n FROM workspace_rewind_requests WHERE phase='apply'").get().n,0);
    mutate.run(saved,requestId);
  }
  await writeFile(created,'New external modification\n');
  const conflictId=randomUUID();
  const apply=previewId=>({sessionId:session,requestId:randomUUID(),previewId});
  assert.equal((await call(rewind,'POST',apply(randomUUID()))).data.error,'workspace_rewind_preview_required');
  assert.equal((await call(rewind,'POST',{...apply(requestId),requestId:conflictId})).status,202);
  assert.equal((await call(rewind,'POST',apply(requestId))).data.error,'workspace_rewind_apply_conflict');
  await runWorker('apply','failed');
  const conflict=(await lookup(conflictId)).data;
  assert.equal(conflict.state,'failed');
  assert.equal(conflict.applied,false);
  if(managed) {
    assert.equal((await command(conflictId)).data.disposition,'notApplied');
    const r=store.db.prepare('SELECT job,receipt FROM workspace_rewind_requests WHERE requestId=?').get(conflictId);
    const uncertain=JSON.parse(r.receipt); uncertain.unresolved=true;
    store.db.prepare('UPDATE workspace_rewind_requests SET receipt=? WHERE job=?').run(JSON.stringify(uncertain),r.job);
    assert.equal((await command(conflictId)).data.disposition,'needsReview');
    assert.equal((await call(rewind,'POST',apply(requestId))).status,409);
    store.db.prepare('UPDATE workspace_rewind_requests SET receipt=? WHERE job=?').run(r.receipt,r.job);
  }
  assert.deepEqual(conflict.preview.unsafeFiles.map(row=>[row.path,row.reason]),[['created.txt','external_modified']]);
  assert.equal(await readFile(original,'utf8'),'After\n');
  assert.equal(await readFile(created,'utf8'),'New external modification\n');
  assert.equal((await workbench()).turns[0].rewound,undefined);

  await writeFile(created,'New file\n');
  const nextPreview=await call(rewind+'/preview','POST',{sessionId:session,requestId:randomUUID()});
  await runWorker('preview');
  const body=apply(nextPreview.data.previewId);
  assert.equal((await call(rewind,'POST',body)).status,202);
  assert.equal((await call(rewind,'POST',body)).status,200);
  if(managed) {
    const expected={version:1,sessionId:session,source:id,commandId:body.requestId,previewId:body.previewId,disposition:'pending'};
    assert.deepEqual((await command(body.requestId)).data,expected);
    const op=store.db.prepare('SELECT job FROM workspace_rewind_requests WHERE sessionId=? AND requestId=?').get(session,body.requestId);
    for(const status of ['interrupted','cancelled','failed']) {
      store.db.prepare('UPDATE turns SET status=? WHERE id=?').run(status,op.job);
      assert.deepEqual((await command(body.requestId)).data,{...expected,disposition:'needsReview'});
      assert.equal((await call(rewind,'POST',apply(body.previewId))).status,409);
    }
    store.db.prepare("UPDATE turns SET status='queued' WHERE id=?").run(op.job);
    assert.equal((await command(body.requestId,'wrong')).status,401);
    assert.equal((await command(randomUUID())).status,404);
    assert.equal((await call('/v1/sessions/'+vertin+'/workbench/rewind-commands/'+body.requestId)).status,404);
    assert.equal((await call(rewind,'POST',{...body,previewId:requestId})).status,409);
  }
  await runWorker('apply');
  reopen();
  const result=(await lookup(body.requestId)).data;
  assert.equal(result.state,'completed');
  assert.equal(result.applied,true);
  if(managed) {
    const receipt=await command(body.requestId);
    assert.equal(receipt.status,200);
    assert.deepEqual(receipt.data,{version:1,sessionId:session,source:id,commandId:body.requestId,previewId:body.previewId,
      disposition:'applied',preview:result.preview,response:result.response});
    assert.equal((await call(rewind,'POST',body)).data.applied,true);
    assert.equal(store.db.prepare("SELECT count(*) AS n FROM workspace_rewind_requests WHERE source=? AND phase='apply'").get(id).n,2);
  }
  assert.equal((await call(rewind,'POST',apply(nextPreview.data.previewId))).data.error,'workspace_rewind_apply_conflict');
  assert.equal(await readFile(original,'utf8'),'Before\n');
  await assert.rejects(readFile(created),{code:'ENOENT'});
  assert.deepEqual((await workbench()).turns.map(row=>[row.id,row.rewound,row.canRewindFiles]),[[id,true,false]]);
  const sync=(await call('/v1/sync?sessionId='+session)).data;
  assert.deepEqual(sync.session.turns.map(row=>[row.id,row.rewound]),[[id,true]]);
  if(managed) {
    const other=(await call(taskPath,'POST',{requestId:randomUUID(),fingerprint:'c'.repeat(64),modelVersion:'1'})).data.session;
    assert.equal((await call('/v1/sessions/'+other+'/messages','POST',{requestId:randomUUID(),message:'Other task'})).status,202);
    assert.equal((await call('/v1/sessions/'+other+'/workbench/rewind-commands/'+body.requestId)).status,404);
    store.db.prepare('INSERT INTO turn_annotations(turnId,version,deletedAt) VALUES(?,?,?)').run(id,randomUUID(),Date.now());
    assert.equal((await command(body.requestId)).status,404);
  }
});

test('a failed second file restore compensates completed workspace writes', async t=>{
  const {config}=await fixture(t);
  const workspace=await realpath(await mkdir(join(config.dataDir,'rewind-compensation'),{recursive:true}));
  const journal=join(config.dataDir,'rewind-journal');
  const existing=join(workspace,'existing.txt'), created=join(workspace,'created.txt');
  await writeFile(existing,'After\n');
  await writeFile(created,'New file\n');
  await (await prepareUndo(journal,existing,'Before\n','After\n'))();
  await (await prepareUndo(journal,created,null,'New file\n'))();
  const targets=[
    {path:'existing.txt',writeCount:1,toolNames:['Edit']},
    {path:'created.txt',writeCount:1,toolNames:['Write']},
  ];
  const preview=await previewWorkspaceFileRewind(journal,workspace,targets);
  assert.equal(preview.preview.canApply,true);
  const unlink=fileOps.unlink;
  const blocked=t.mock.method(fileOps,'unlink',async file=>{
    if (file===created) {
      assert.equal(await readFile(existing,'utf8'),'Before\n');
      throw Object.assign(Error('Synthetic second write failure'),{code:'EACCES'});
    }
    return unlink(file);
  });
  syncBuiltinESMExports();
  try {
    const result=await applyWorkspaceFileRewind(journal,workspace,targets,preview.fingerprint);
    assert.equal(blocked.mock.calls.filter(({arguments:args})=>args[0]===created).length,1);
    assert.equal(result.applied,false);
    assert.equal(result.unresolved,false);
    assert.equal(await readFile(existing,'utf8'),'After\n');
    assert.equal(await readFile(created,'utf8'),'New file\n');
    await assert.rejects(readFile(join(journal,'restored.json')),{code:'ENOENT'});
  } finally {
    blocked.mock.restore();
    syncBuiltinESMExports();
  }
});

test('managed preserve edit uses the owned Vertin turn, exact model version and durable scoped supersession', async t=>{
  const {store,call,vertin,sonetto,project,worker,reopen}=await workbenchFixture(t);
  const flow='/v1/sessions/'+vertin;
  const workerCall=(path,body)=>call('/v1/harness/Vertin/'+path,'POST',body,'b'.repeat(43));
  const claim=()=>workerCall('claim',{worker,project,affinity:'b'.repeat(64)});
  await claim();
  const submitted=await call(flow+'/messages','POST',{message:'Original input',requestId:randomUUID()});
  assert.equal(submitted.status,202,JSON.stringify(submitted.data));
  const source=submitted.data.id;
  assert.equal((await claim()).data.job?.id,source);
  assert.equal((await workerCall(source,{worker,seq:1,kind:'completed',text:'Done'})).status,200);
  const picked=store.setModelSelection(vertin,null,'sonetto','fixture-model','high');
  const path='/v1/turns/'+source+'/rerun-edited';
  const managed={intent:'1'.repeat(64),modelVersion:picked.version,model:'fixture-model',level:'high'};
  const body={sessionId:vertin,requestId:randomUUID(),text:'Replacement input',managed};
  for(const change of [{modelVersion:'wrong'},{model:'other'},{level:'low'}])
    assert.equal((await call(path,'POST',{...body,managed:{...managed,...change}})).data.error,'model_selection_stale');
  assert.equal((await call(path,'POST',{...body,sessionId:sonetto})).status,404);
  const result=await call(path,'POST',body);
  assert.equal(result.status,202);
  assert.equal(result.data.filesRewound,false);
  store.setModelSelection(vertin,picked.version,'sonetto','other','low');
  reopen();
  const again=await call(path,'POST',body);
  assert.equal(again.data.replayed,true);
  assert.equal(again.data.turnId,result.data.turnId);
  assert.equal((await call(path,'POST',{...body,text:'Conflicting input'})).status,409);
  const receipt=await call(flow+'/messages/'+body.requestId);
  assert.deepEqual(receipt.data.managedEdit,{source,intent:managed.intent});
  assert.equal(receipt.data.turn.id,result.data.turnId);
  assert.equal((await call('/v1/sessions/'+sonetto+'/messages/'+body.requestId)).data.managedEdit,undefined);
});

test('direct activity scope precedes the 100-event limit and rechecks the original child owner',async t=>{
  const {call,store,project,sonetto,worker,workerAction}=await workbenchFixture(t);
  const flow='/v1/sessions/'+sonetto;
  const submit=async text=>{
    const id=(await call(flow+'/messages','POST',{requestId:randomUUID(),message:text})).data.id;
    assert.equal((await workerAction('claim',{project,worker,affinity:'a'.repeat(64)})).data.job.id,id);
    assert.equal((await workerAction(id,{worker,seq:1,kind:'completed',text:'Done'})).status,200);
    return id;
  };
  const source=await submit('first parent');
  const child=randomUUID(),grandchild=randomUUID();
  const put=store.db.prepare('INSERT INTO harness_activity(job,id,seq,kind,name,input,output,failed,started,ended,duration) VALUES(?,?,?,?,?,?,NULL,0,1,NULL,NULL)');
  const card=(job,id,seq,parent)=>put.run(job,'child/'+id,seq,'subagent','Employee',JSON.stringify({title:'Work',instruction:'Read',parentToolCallId:parent+'/dispatch'}));
  card(source,child,5,'root');
  card(source,grandchild,6,child);
  put.run(source,'root/keep',7,'tool','root-tool',null);
  for(let i=0;i<105;i++) put.run(source,(i%2?'child/':'')+child+'/tool'+i,8+i,'tool','child-tool',null);
  const childPath=flow+'/workbench?child='+child;
  const read=await call(childPath);
  assert.equal(read.data.activityScope,'direct');
  assert.equal(read.data.capabilities?.managedStopCommandVersion,undefined);
  assert.equal(read.data.turns[0].activity.length,100);
  assert.ok(read.data.turns[0].activity.every(row=>row.name==='child-tool'));
  const parent=(await call(flow+'/workbench')).data.turns.find(row=>row.id===source);
  assert.ok(parent.activity.some(row=>row.id==='child/'+child));
  assert.ok(parent.activity.some(row=>row.id==='root/keep'));
  assert.ok(!parent.activity.some(row=>row.name==='child-tool' || row.id==='child/'+grandchild));
  const next=await submit('second parent');
  card(next,child,7,'other');
  assert.equal((await call(childPath)).status,409);
  store.db.prepare('INSERT INTO turn_supersessions(source,replacement) VALUES(?,?)').run(source,next);
  assert.equal((await call(childPath)).data.turns[0].activity.length,0);
  store.db.prepare('INSERT INTO turn_annotations(turnId,version,deletedAt) VALUES(?,?,?)').run(next,randomUUID(),123);
  assert.equal((await call(childPath)).status,404);
});

test('scoped history pages retrieve 105 turns and 105 events with a versioned exclusive cursor',async t=>{
  const {store,call,sonetto,vertin,project}=await workbenchFixture(t);
  const path='/v1/sessions/'+sonetto+'/workbench?history=1';
  let last;
  for(let i=0;i<105;i++){
    last=store.createTurn(sonetto,'user '+i,undefined,undefined,'done').id;
    store.db.prepare('INSERT INTO harness_jobs VALUES(?,?,?,NULL,NULL,0,?)').run(last,project,'Sonetto',i);
  }
  const child=randomUUID();
  const ins=store.db.prepare('INSERT INTO harness_activity(job,id,seq,kind,name,input,started) VALUES(?,?,?,?,?,?,1)');
  ins.run(last,'child/'+child,1,'subagent','Employee','{}');
  for(let i=2;i<=106;i++) ins.run(last,child+'/tool'+i,i,'tool','read','{}');
  const first=(await call(path)).data;
  const {revision}=first.history;
  store.createTurn(vertin,"neighbor",undefined,undefined,"done");
  store.db.prepare("UPDATE harness_presence SET lastSeen=lastSeen+1").run();
  const ids=first.turns.map(x=>x.id);
  let cursor=first.history.nextTurn;
  while(cursor){
    const result=await call(path+'&historyRevision='+revision+'&beforeTurn='+cursor);
    assert.equal(result.status,200,JSON.stringify(result.data.error));
    ids.unshift(...result.data.turns.map(x=>x.id));
    cursor=result.data.history.nextTurn;
  }
  assert.equal(new Set(ids).size,105);
  const cp=path+'&child='+child;
  const initial=(await call(cp)).data;
  const older='&activityTurn=1&beforeSeq='+initial.history.nextActivity['1']+'&historyRevision='+initial.history.revision;
  assert.equal((await call(cp+older)).data.turns[0].activity.length,5);
  assert.equal((await call(cp+older,'GET',undefined,'bad')).status,401);
  assert.notEqual((await call(cp.replace(sonetto,vertin)+older)).status,200);
  assert.equal((await call(path+'&beforeTurn=1&beforeTurn=2')).status,400);
  store.db.prepare('INSERT INTO turn_annotations(turnId,version,deletedAt) VALUES(?,?,?)').run(last,randomUUID(),123);
  assert.equal((await call(cp+older)).status,409);
});

test('paired older history projects only eligible display markers and invalidates the generation on protection', async t=>{
  const {call,sonetto,vertin,project,workerAction,reopen,store}=await workbenchFixture(t,{ownerId:'page-fixture'});
  const path='/v1/sessions/'+sonetto;
  const latestPath='/v1/sync?sessionId='+sonetto+'&limit=100';
  const live=async (previous)=>call(latestPath+'&displayReasoning=1'+(previous?'&cursor='+encodeURIComponent(previous.cursor):''),
    'GET',undefined,undefined,{'x-sonetto-sync':previous?.snapshotToken??'1'});
  const detail=(id,token)=>call(path+'/turns/'+id+'/display-reasoning','GET',undefined,token);
  const oldLiteral='synthetic-paged-privacy-literal';
  async function finish(message, thought) {
    const turn=await call(path+'/messages','POST',{requestId:randomUUID(),message});
    assert.equal(turn.status,202);
    const worker=randomUUID();
    const {job}=(await workerAction('claim',{project,worker})).data;
    assert.equal(job.id,turn.data.id);
    assert.equal((await workerAction(job.id,{kind:'activity',worker,seq:job.seq+1,
      activity:{kind:'modelReasoning',id:'page-fixture/model/1/1',reasoning:{text:thought,startedAt:1,endedAt:2}},
      assistantDraftProof:{claimId:job.assistantDraftClaim,rootSessionId:'page-fixture'}})).status,200);
    assert.equal((await workerAction(job.id,{kind:'completed',worker,seq:job.seq+2,text:'Worker done',modelText:'Original '+message})).status,200);
    const {data}=await detail(job.id);
    assert.equal(data.text,thought);
    return {turnId:job.id,rowId:data.rowId};
  }
  const protectedMarker=await finish('first answer','Synthetic thought '+oldLiteral);
  const safeMarker=await finish('second answer','Unrelated display thought.');
  for(let i=0;i<100;i++) store.createTurn(sonetto,'Recent '+i,undefined,undefined,'Reply '+i);
  const first=(await live()).data;
  const generation=first.session.completedDisplayReasoningGeneration;
  assert.match(generation,/^[a-f0-9]{64}$/);
  assert.equal(first.session.completedDisplayReasoningTurns,undefined);
  assert.equal(first.session.turns.length,100);
  const pagePath=path+'/history?before='+first.session.historyBefore+'&limit=100';
  const original=(await call(pagePath)).data;
  assert.deepEqual(original.turns.map(turn=>turn.reply),['Original first answer','Original second answer']);
  assert.deepEqual(Object.keys(original).sort(),['before','turns']);
  assert.deepEqual((await call(pagePath+'&displayReasoning=1','GET',undefined,null)).data,original);
  assert.equal((await call(pagePath+'&displayReasoning=1','GET',undefined,'not-the-pairing')).status,401);
  assert.equal((await call(latestPath)).data.session.completedDisplayReasoningGeneration,undefined);
  const page=(await call(pagePath+'&displayReasoning=1')).data;
  assert.equal(page.completedDisplayReasoningGeneration,generation);
  assert.deepEqual(page.completedDisplayReasoningTurns,[protectedMarker,safeMarker]);
  assert.deepEqual(page.turns,original.turns);
  assert(!JSON.stringify(page).includes(oldLiteral));
  assert.equal((await call(`/v1/sessions/${vertin}/history?before=${first.session.historyBefore}&limit=100&displayReasoning=1`)).data
    .completedDisplayReasoningTurns,undefined);
  assert.equal((await live(first)).data.unchanged,true);

  const context=store.life.contextVersion();
  store.life.protect([oldLiteral]);
  assert.equal(store.life.contextVersion(),context);
  const changed=(await live(first)).data;
  assert.equal(changed.cursor,first.cursor);
  assert.notEqual(changed.snapshotToken,first.snapshotToken);
  assert.notEqual(changed.session.completedDisplayReasoningGeneration,generation);
  assert.equal(changed.session.completedDisplayReasoningTurns,undefined);
  const after=(await call(pagePath+'&displayReasoning=1')).data;
  assert.deepEqual(after.completedDisplayReasoningTurns,[safeMarker]);
  assert.deepEqual(after.turns,original.turns);
  assert.equal((await detail(protectedMarker.turnId)).status,404);
  assert.equal((await detail(safeMarker.turnId)).data.text,'Unrelated display thought.');
  store.life.protect([oldLiteral]);
  assert.equal((await live(changed)).data.unchanged,true);

  const rotated='p'.repeat(43);
  reopen({pairingToken:rotated,protectedLiterals:[oldLiteral]},true);
  const newPage=(await call(pagePath+'&displayReasoning=1','GET',undefined,rotated)).data;
  assert.notEqual(newPage.completedDisplayReasoningGeneration,after.completedDisplayReasoningGeneration);
  assert.equal(newPage.completedDisplayReasoningTurns,undefined);
  assert.deepEqual(newPage.turns,original.turns);
  assert.equal((await detail(safeMarker.turnId,rotated)).status,404);
});

test('workbench file artifacts describe the original UTF-8 file created by the actual SDK worker', {timeout:60_000}, async t=>{
  if (!await stdioAllowed(t)) return;
  const {store,call,vertin,project,origin,reopen}=await workbenchFixture(t);
  const created=await call(`/v1/sessions/${vertin}/workbench/tasks?project=${encodeURIComponent(project)}`,'POST',
    {requestId:randomUUID(),fingerprint:'f'.repeat(64),modelVersion:'1'});
  assert.equal(created.status,200);
  const task=`/v1/sessions/${created.data.session}`;
  const workspace=await realpath(await mkdir(join(store.dataDir,'artifact-copy'),{recursive:true}));
  const workerRoot=await realpath(await mkdir(join(store.dataDir,'artifact-worker'),{recursive:true}));
  await mkdir(join(workspace,'generated'));
  const path='generated/结果.txt', text='已生成。\nSecond line.\n', body=Buffer.from(text,'utf8');
  const requests=[];
  const model=createServer(async (request,response)=>{
    if (request.url!=='/v1/chat/completions') {response.writeHead(404).end();return;}
    const wire=JSON.parse(Buffer.concat(await Array.fromAsync(request)).toString());
    requests.push(wire);
    response.writeHead(200,{'content-type':'text/event-stream'});
    const emit=(delta,finish_reason=null)=>response.write('data: '+JSON.stringify({id:'file-artifact-fixture',object:'chat.completion.chunk',
      created:1,model:wire.model,choices:[{index:0,delta,finish_reason}]})+'\n\n');
    if (wire.messages.some(message=>message.role==='tool')) {
      emit({role:'assistant',content:'Project report ready.'});
      emit({},'stop');
    } else {
      emit({role:'assistant',tool_calls:[{index:0,id:'create-project-report',type:'function',
        function:{name:'create_project_file',arguments:JSON.stringify({path,text})}}]});
      emit({},'tool_calls');
    }
    response.end('data: [DONE]\n\n');
  });
  await new Promise(resolve=>model.listen(0,'127.0.0.1',resolve));
  t.after(()=>{model.closeAllConnections();model.close();});
  const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^MUSE_|^DEEPSEEK_API_KEY$/i.test(key)));
  const running=promisify(execFile)(process.execPath,['harness/chat-worker.mjs','Vertin',workspace,'--once','--edit'],{
    timeout:36_000,env:{...env,MUSE_HARNESS_PROJECT:project,MUSE_HARNESS_CHAT_URL:origin,
      MUSE_HARNESS_WORKER_TOKEN:'b'.repeat(43),MUSE_HARNESS_SESSION_ROOT:workerRoot,
      MUSE_HARNESS_PROFILE:'product',MUSE_LLM_API_KEY:'fixture',MUSE_LLM_MODEL:'deepseek-v4.1-flash',
      MUSE_LLM_BASE_URL:`http://127.0.0.1:${model.address().port}`,TMPDIR:store.dataDir},
  });
  t.after(()=>running.child.kill());
  void running.catch(()=>{});
  await Promise.race([until(()=>store.db.prepare("SELECT lastReady FROM harness_presence WHERE project=? AND assistant='Vertin'").get(project)?.lastReady,15_000),
    running.then(({stdout,stderr})=>assert.fail(stdout+stderr))]);
  const submitted=await call(task+'/messages','POST',{requestId:randomUUID(),message:'Create the project report.'});
  assert.equal(submitted.status,202,JSON.stringify(submitted.data));
  const turnId=submitted.data.id;
  assert.match((await running).stdout,/"status":"completed"/);
  assert.equal(requests.length,2);
  assert.ok(requests[0].tools.some(tool=>tool.function.name==='create_project_file'));
  assert.deepEqual(await readFile(join(workspace,path)),body);
  const read=async()=> (await call(task+'/workbench?history=1')).data.turns.find(turn=>turn.id===turnId);
  const native=await read();
  assert.equal(native.artifacts,undefined);
  assert.equal(native.projectFileArtifacts.length,1);
  const [artifact]=native.projectFileArtifacts;
  assert.match(artifact.id,/^[0-9a-f-]{36}$/);
  assert.equal(artifact.ref,`urn:sonetto:project-file-artifact:${artifact.id}`);
  assert.equal(artifact.sourceTurnId,turnId);
  assert.equal(artifact.name,'结果.txt');
  assert.equal(artifact.relativePath,path);
  assert.equal(artifact.size,body.length);
  assert.equal(artifact.sha,createHash('sha256').update(body).digest('hex'));
  const affinity=createHash('sha256').update(JSON.stringify([hostname(),workerRoot,workspace])).digest('hex');
  assert.deepEqual(artifact.source,{executor:'Vertin',workspaceAffinity:affinity});
  const tool=native.activity.find(row=>row.id===artifact.activityId);
  assert.deepEqual([tool.name,tool.failed],['create_project_file',0]);
  assert.equal(JSON.stringify(artifact).includes(workspace),false);
  assert.equal(JSON.stringify(artifact).includes('已生成。'),false);
  assert.equal(artifact.canOpen,undefined);
  assert.equal((await call(task+'/workbench','GET',undefined,'wrong-token')).status,401);
  assert.equal((await call(task+'/workbench','GET',undefined,'')).data.turns[0].projectFileArtifacts,undefined);
  reopen({},true);
  assert.deepEqual((await read()).projectFileArtifacts,[artifact]);
});

test('workbench file artifacts fail closed across worker copy, receipt, child, history and deletion', async t=>{
  const {store,call,vertin,sonetto,worker,project}=await workbenchFixture(t);
  const root=`/v1/sessions/${vertin}`;
  const affinity='a'.repeat(64), child=randomUUID(), sibling=randomUUID();
  const workerPost=(path,body)=>call('/v1/harness/Vertin/'+path,'POST',{worker,...body},'b'.repeat(43));
  assert.equal((await workerPost('claim',{project,affinity})).status,200);
  const accepted=await call(root+'/messages','POST',{requestId:randomUUID(),message:'Produce the project file fixture.'});
  assert.equal(accepted.status,202,JSON.stringify(accepted.data));
  const job=accepted.data.id;
  assert.equal((await workerPost('claim',{project,affinity})).data.job.id,job);
  let seq=0;
  const activity=async (value,fileArtifactAffinity)=>{
    const result=await workerPost(job,{seq:++seq,kind:'activity',activity:value,fileArtifactAffinity});
    assert.equal(result.status,200,JSON.stringify(result.data));
  };
  const receipt=(file,sizeBytes=11)=>JSON.stringify({file,sha256:'c'.repeat(64),artifact:{relativePath:file,sizeBytes}});
  const finish=(id,text,copy=affinity,failed=false)=>activity({kind:'toolEnd',id,text,failed},copy);
  async function tool(id,text,copy,failed,name='create_project_file') {
    await activity({kind:'toolStart',id,name,text:'{"path":"original input is not a verified artifact"}'});
    await finish(id,text,copy,failed);
  }
  for (const id of [child,sibling]) await activity({kind:'subagentStart',id:'child/'+id,name:'Employee',title:'Child',text:'Work',parentToolCallId:'root/dispatch'});
  await tool('root/create',receipt('result.txt'));
  await tool(child+'/create',receipt('child/result.txt'));
  await tool('root/legacy',JSON.stringify({file:'legacy.txt',sha256:'c'.repeat(64)}));
  await tool('root/incorrect-copy',receipt('incorrect-copy.txt'),'b'.repeat(64));
  await tool('root/no-copy',receipt('no-copy.txt'),null);
  await tool('root/failed',receipt('failed.txt'),affinity,true);
  await tool('root/non-create',receipt('non-create.txt'),affinity,false,'run_project_test');
  await tool('root/unusable-path',receipt('dir/../invalid.txt'));
  await tool('root/too-large',receipt('too-large.txt',2*1024*1024+1));
  await tool('root/late-conflict',receipt('before-conflict.txt'));
  await finish('root/late-conflict',receipt('after-conflict.txt'));
  store.life.protect(['sensitive-fixture']);
  await tool('root/protected',receipt('sensitive-fixture.txt'));
  const metadata=(result,turnId=job)=>result.data.turns?.find(row=>row.id===turnId)?.projectFileArtifacts;
  store.db.prepare('UPDATE harness_job_checkpoints SET affinity=? WHERE job=?').run('b'.repeat(64),job);
  const normal=await call(root+'/workbench');
  assert.deepEqual(metadata(normal).map(row=>row.relativePath),['result.txt']);
  assert.equal(metadata(normal)[0].source.workspaceAffinity,affinity,'a later lease does not change the recorded copy');
  assert.equal(metadata(await call(`/v1/sessions/${sonetto}/workbench`)),undefined);
  const childURL=root+'/workbench?history=1&child='+child;
  const original=metadata(await call(childURL),child);
  assert.deepEqual(original.map(row=>row.relativePath),['child/result.txt']);
  assert.equal(original[0].sourceTurnId,job);
  assert.equal(metadata(await call(childURL.replace(child,sibling)),sibling),undefined);
  assert.equal(metadata(await call(childURL.replace(vertin,sonetto)),child),undefined);

  const add=store.db.prepare("INSERT INTO harness_activity(job,id,seq,kind,name,started) VALUES(?,?,?,'tool','Read',1)");
  for(let i=0;i<105;i++) add.run(job,child+'/newer-'+i,++seq);
  const recent=await call(childURL);
  assert.equal(metadata(recent,child),undefined);
  const older=childURL+'&activityTurn=1&beforeSeq='+recent.data.history.nextActivity['1']+'&historyRevision='+recent.data.history.revision;
  assert.deepEqual(metadata(await call(older),child),original);
  store.life.protect(['child/result.txt']);
  assert.equal(metadata(await call(older),child),undefined);
  store.db.prepare('INSERT INTO turn_annotations(turnId,version,deletedAt) VALUES(?,?,?)').run(job,randomUUID(),Date.now());
  assert.equal((await call(childURL)).status,404);
  assert.equal(metadata(await call(root+'/workbench')),undefined);
});

test('worker copy descriptor follows the ready claim, survives same-copy restart and rejects revoked scope',async t=>{
  const {store,call,vertin,sonetto,project}=await workbenchFixture(t);
  const machine='3abc1111-2222-4333-8444-555566667777';
  const workerSettings=await mkdir(join(store.dataDir,'worker-settings'),{recursive:true});
  assert.ok(workerSettings);
  const path=join(workerSettings,'worker.lock.work-copy.json');
  const workspace=await realpath(await mkdir(join(store.dataDir,'windows-copy'),{recursive:true}));
  const nextWorkspace=await realpath(await mkdir(join(store.dataDir,'next-copy'),{recursive:true}));
  const affinity='a'.repeat(64), nextAffinity='b'.repeat(64);
  const claim=(worker,workerCopy,copy=affinity,generation,role='Vertin',token='b'.repeat(43))=>
    call(`/v1/harness/${role}/claim`,'POST',{project,worker,affinity:copy,generation,workerCopy},token);
  const verified=(id,session=vertin,token=undefined)=>call(`/v1/sessions/${session}/workbench`,'GET',undefined,token,
    {'x-sonetto-worker-copy':id});
  const start=await createCopyPublisher(path,{workspace,project,affinity},machine);
  const worker=randomUUID();
  assert.deepEqual(start.request(),{version:1});
  assert.equal((await claim(worker,start.request(),affinity,undefined,'Vertin','wrong-token')).status,403);
  assert.equal((await claim(worker,start.request(),affinity,undefined,'Sonetto','a'.repeat(43))).data.workerCopyContext,undefined);
  const offered=await claim(worker,start.request());
  assert.equal(offered.status,200);
  assert.deepEqual(offered.data.workerCopyContext,{version:1,rootSessionId:vertin,project});
  await start.observe(offered.data);
  await assert.rejects(readFile(path),{code:'ENOENT'});
  const confirmed=await claim(worker,start.request());
  assert.equal(confirmed.status,200);
  await start.observe(confirmed.data);
  const raw=await readFile(path,'utf8');
  const original=JSON.parse(raw);
  assert.deepEqual(original,confirmed.data.workerCopyDescriptor);
  assert.equal(original.workspaceAffinity,affinity);
  assert.equal(original.generation,null);
  assert.equal(raw.includes(machine),false);
  assert.equal(raw.includes(workspace),false);
  assert.equal(raw.includes('b'.repeat(43)),false);
  const otherRoot=await createCopyPublisher(path,{workspace,project,affinity},machine);
  await otherRoot.observe({workerCopyContext:{version:1,rootSessionId:randomUUID(),project}});
  assert.notEqual(otherRoot.request().machineDigest,original.machineDigest);
  assert.notEqual(otherRoot.request().workspaceDigest,original.workspaceDigest);
  assert.deepEqual((await verified(original.enrollmentId)).data.workerCopyDescriptor,original);
  assert.equal((await verified(original.enrollmentId,vertin,'wrong-token')).status,401);
  assert.equal((await verified(original.enrollmentId,vertin,'')).status,401);
  assert.equal((await verified(original.enrollmentId,sonetto)).status,404);
  assert.equal((await call(`/v1/sessions/${vertin}/workbench`)).data.workerCopyDescriptor,undefined);

  const restarted=randomUUID();
  assert.deepEqual((await claim(restarted,start.request())).data.workerCopyDescriptor,original);
  const changed=await createCopyPublisher(path,{workspace:nextWorkspace,project,affinity:nextAffinity},machine);
  await changed.observe((await claim(restarted,changed.request(),nextAffinity)).data);
  const newCopy=(await claim(restarted,changed.request(),nextAffinity)).data.workerCopyDescriptor;
  await changed.observe({workerCopyDescriptor:newCopy});
  assert.equal(JSON.parse(await readFile(path,'utf8')).workspaceAffinity,nextAffinity);
  assert.notEqual(newCopy.enrollmentId,original.enrollmentId);
  assert.equal((await verified(original.enrollmentId)).status,404);
  assert.deepEqual((await verified(newCopy.enrollmentId)).data.workerCopyDescriptor,newCopy);

  const generation=randomUUID();
  store.db.prepare("INSERT INTO harness_worker_generations VALUES('Vertin',?)").run(generation);
  assert.equal((await verified(newCopy.enrollmentId)).status,404);
  assert.equal((await claim(restarted,changed.request(),nextAffinity)).data.workerCopyDescriptor,undefined);
  const fresh=(await claim(restarted,changed.request(),nextAffinity,generation)).data.workerCopyDescriptor;
  assert.equal(fresh.generation,generation);
  assert.notEqual(fresh.enrollmentId,newCopy.enrollmentId);
  assert.deepEqual((await verified(fresh.enrollmentId)).data.workerCopyDescriptor,fresh);
  store.db.prepare('UPDATE harness_worker_copy_enrollments SET confirmedAt=? WHERE enrollmentId=?')
    .run(Date.now()-25*60*60*1000,fresh.enrollmentId);
  assert.deepEqual((await verified(fresh.enrollmentId)).data.workerCopyDescriptor,fresh,'elapsed time is not revocation');
  assert.equal((await claim(restarted,changed.request(),nextAffinity,generation)).data.workerCopyDescriptor.enrollmentId,fresh.enrollmentId);
  store.db.prepare('UPDATE sessions SET archived=1,version=? WHERE id=?').run(randomUUID(),vertin);
  assert.equal((await verified(fresh.enrollmentId)).status,404);
  store.db.prepare('UPDATE sessions SET archived=0,version=? WHERE id=?').run(randomUUID(),vertin);
  assert.equal((await verified(fresh.enrollmentId)).status,404);
});
