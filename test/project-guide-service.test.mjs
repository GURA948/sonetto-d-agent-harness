import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import { ConversationService } from '../dist/conversation.js';
import { createLogger } from '../dist/logger.js';
import { apiHandler } from '../dist/server.js';
import { StateStore } from '../dist/state.js';
import { fixture, stdioAllowed, until } from './helpers.mjs';

const project='Guide service fixture';
const owner='o'.repeat(43), workerToken='v'.repeat(43);
const environment={MUSE_HARNESS_PROJECT:project,MUSE_HARNESS_SONETTO_TOKEN:'s'.repeat(43),
  MUSE_HARNESS_VERTIN_TOKEN:workerToken};
const sessionPath=id=>'/v1/sessions/'+id;
const guidePath=(id,commandId)=>sessionPath(id)+'/workbench/guide-commands/'+commandId;
const guideInput=(id,message='Stay on the original turn.')=>({expectedForegroundExecutionId:id,message});

async function guideFixture(t) {
  const {config,store,cleanup}=await fixture(t);
  const make=(state,ownerId='original')=>{
    const previous=Object.fromEntries(Object.keys(environment).map(key=>[key,process.env[key]]));
    Object.assign(process.env,environment);
    try {
      return apiHandler({...config,pairingToken:owner,ownerId},new ConversationService(state,{},createLogger()));
    } finally {
      for (const [key,value] of Object.entries(previous)) {
        if (value===undefined) delete process.env[key];
        else process.env[key]=value;
      }
    }
  };
  let handler=make(store);
  const dropped=new Set();
  const socket=createServer((request,response)=>{
    if (request.method==='POST' && dropped.delete(request.url)) response.end=()=>response.destroy();
    void handler(request,response);
  });
  await new Promise(resolve=>socket.listen(0,'127.0.0.1',resolve));
  cleanup(()=>new Promise(resolve=>socket.close(resolve)));
  const origin='http://127.0.0.1:'+socket.address().port;
  const call=async (path,method='GET',body,token=owner)=>{
    const response=await fetch(origin+path,{method,headers:{...(token?{authorization:'Bearer '+token}:{}),
      'content-type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)})});
    return {status:response.status,data:await response.json()};
  };
  const sessions=(await call('/v1/sessions')).data.sessions;
  const root=sessions.find(row=>row.projectId===project && row.projectChat?.assistant==='Vertin').id;
  const workerAction=(verb,value)=>call('/v1/harness/Vertin/'+verb,'POST',value,workerToken);
  const claim=(worker=randomUUID())=>workerAction('claim',{project,worker,affinity:'a'.repeat(64)});
  assert.equal((await claim()).data.job,null); // Real ready signal for the independent task.
  const startTask=async (planEnabled=false)=>{
    const created=await call(sessionPath(root)+'/workbench/tasks?project='+encodeURIComponent(project),'POST',
      {requestId:randomUUID(),fingerprint:'a'.repeat(64),modelVersion:'1',planEnabled});
    assert.equal(created.status,200,JSON.stringify(created));
    const session=created.data.session;
    const msg=await call(sessionPath(session)+'/messages','POST',
      {requestId:randomUUID(),message:planEnabled?'/plan Fixture plan':'Fixture original task'});
    assert.equal(msg.status,202,JSON.stringify(msg));
    return {session,id:msg.data.id};
  };
  const bind=(task,worker,seq=0)=>{
    const window={task:task.session,job:task.id,lease:worker,session:randomUUID(),turn:1,generation:randomUUID()};
    const beat=(report=window)=>workerAction(task.id,{worker,kind:'heartbeat',guideWindow:report});
    const report=async (id,state,more={},bound=window)=>{
      const result=await workerAction(task.id,{worker,kind:'guideReceipt',seq:seq+1,id,state,window:bound,...more});
      if (result.status===200) seq++;
      return result;
    };
    return {window,beat,report,worker};
  };
  return {store,call,root,origin,workerAction,claim,startTask,bind,
    drop:path=>dropped.add(path),reopen:(ownerId='original')=>{
      const fresh=new StateStore(config.dataDir);
      cleanup(()=>fresh.close());
      handler=make(fresh,ownerId);
    }};
}

test('paired guides are once-only for the exact original window and record only the SDK consumption proof',async t=>{
  const f=await guideFixture(t);
  const manager=(await f.call(sessionPath(f.root)+'/messages','POST',
    {requestId:randomUUID(),message:'Actual project manager work.'})).data;
  const managerWorker=randomUUID();
  const managerClaim=(await f.claim(managerWorker)).data.job;
  assert.equal(managerClaim.id,manager.id);
  assert.equal(managerClaim.projectManager,true);
  assert.equal(managerClaim.guideVersion,undefined);
  assert.equal((await f.workerAction(manager.id,{kind:'completed',seq:1,worker:managerWorker,text:'Done'})).status,200);

  const task=await f.startTask(), worker=randomUUID();
  const claimed=(await f.claim(worker)).data.job;
  assert.equal(claimed.id,task.id);
  assert.equal(claimed.guideVersion,1);
  assert.equal(claimed.guideIndependentTask,true);
  assert.equal(claimed.projectManager,true);
  assert.equal((await f.claim(worker)).data.job.guideVersion,undefined);
  const bound=f.bind(task,worker,claimed.seq);
  const snapshot=()=>f.call(sessionPath(task.session)+'/workbench');
  const command=randomUUID(), path=guidePath(task.session,command);
  const input=guideInput(task.id);
  assert.equal((await f.call(path,'GET',undefined,null)).status,401);
  assert.equal((await f.call(path,'POST',input,'incorrect')).status,401);
  assert.equal((await f.call(path)).status,404);
  assert.equal((await f.call(path,'POST',input)).status,409);
  assert.equal((await bound.beat(null)).status,200);
  assert.equal((await snapshot()).data.guideExecutionId,null);
  assert.equal((await bound.beat({...bound.window,lease:randomUUID()})).status,409);
  assert.equal((await bound.beat()).status,200);
  assert.equal((await snapshot()).data.capabilities.managedGuideCommandVersion,1);
  assert.equal((await snapshot()).data.guideExecutionId,task.id);
  assert.equal((await f.call(sessionPath(task.session)+'/workbench','GET',undefined,null)).data.guideExecutionId,undefined);
  assert.equal((await f.call(guidePath(f.root,command),'POST',input)).status,404);
  assert.equal((await f.call(path,'POST',{...input,attachments:[]})).status,400);
  assert.equal((await f.call(path+'?task=1')).status,400);

  const many=await Promise.all([f.call(path,'POST',input),f.call(path,'POST',input)]);
  const admittedAt=many[0].data.admittedAt;
  assert.ok(Number.isSafeInteger(admittedAt) && admittedAt>0);
  const queued={commandId:command,sessionId:task.session,foregroundExecutionId:task.id,state:'queued',message:input.message,admittedAt};
  assert.deepEqual(many.map(row=>row.data),[queued,queued]);
  assert.equal((await f.call(path,'POST',guideInput(task.id,'Another message'))).status,409);
  assert.equal((await f.call(path,'POST',guideInput(randomUUID()))).status,409);
  assert.equal((await bound.beat({...bound.window,generation:randomUUID()})).status,409);
  assert.deepEqual((await bound.beat()).data.guides,[{...bound.window,id:command,message:input.message}]);
  assert.equal((await bound.beat()).data.guides,undefined);
  assert.equal((await f.call(path)).data.state,'delivering');

  assert.equal((await bound.report(command,'consumed',{eventSeq:19})).status,409);
  assert.equal((await bound.report(command,'admitted',{}, {...bound.window,session:randomUUID()})).status,409);
  assert.equal((await bound.report(command,'admitted')).status,200);
  assert.equal((await f.call(path)).data.state,'admitted');
  assert.equal((await bound.report(command,'sent')).status,200);
  assert.equal((await f.call(path)).data.state,'sent');
  assert.equal((await bound.report(command,'consumed')).status,409);
  assert.equal((await bound.report(command,'consumed',{eventSeq:19})).status,200);
  const proved={...queued,state:'consumed',consumedEventSeq:19,receiptSequence:3};
  assert.deepEqual((await f.call(path)).data,proved);
  assert.deepEqual((await snapshot()).data.guideCommands,[proved]);
  assert.equal((await f.call(sessionPath(task.session)+'/workbench','GET',undefined,null)).data.guideCommands,undefined);
  assert.equal(f.store.turn(task.id).reply.includes(input.message),false);
  assert.equal(f.store.turns(task.session).length,1);

  const history=[];
  for (let i=0;i<17;i++) {
    const id=randomUUID();
    history.push(id);
    assert.equal((await f.call(guidePath(task.session,id),'POST',guideInput(task.id,'History item '+i))).status,200);
    assert.equal((await bound.beat()).data.guides[0].id,id);
    assert.equal((await bound.report(id,'rejected')).status,200);
  }
  const limited=(await snapshot()).data;
  assert.equal(limited.guideCommandsTruncated,true);
  assert.deepEqual(limited.guideCommands.map(row=>row.commandId),history.slice(-16));
  assert.deepEqual((await f.call(path)).data,proved);

  const notSent=guidePath(task.session,randomUUID());
  assert.equal((await f.call(notSent,'POST',guideInput(task.id,'Never start after stop.'))).data.state,'queued');
  const stop=sessionPath(task.session)+'/workbench/stop-commands/'+randomUUID();
  const stopped=await f.call(stop,'POST',{expectedForegroundExecutionId:task.id});
  assert.equal(stopped.data.disposition,'stoppedByCommand');
  assert.equal((await f.call(notSent)).data.state,'rejected');
  assert.equal((await f.call(path)).data.state,'consumed');
  assert.equal((await snapshot()).data.guideExecutionId,null);
  assert.equal((await bound.beat()).status,409);
  assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM harness_guide_commands').get().n,19);
});

test('guide delivery loss, pause, changed authorization and cold reopen never reissue an old request',async t=>{
  const f=await guideFixture(t);
  const open=async ()=>{
    const task=await f.startTask(), worker=randomUUID();
    const claimed=(await f.claim(worker)).data.job;
    assert.equal(claimed.id,task.id);
    assert.equal(claimed.guideVersion,1);
    const bound=f.bind(task,worker,claimed.seq);
    assert.equal((await bound.beat()).status,200);
    return {task,bound};
  };
  const one=await open();
  const queued=guidePath(one.task.session,randomUUID());
  assert.equal((await f.call(queued,'POST',guideInput(one.task.id))).data.state,'queued');
  assert.equal((await f.call(sessionPath(f.root)+'/project-control','POST',{action:'pause'})).status,200);
  assert.equal((await f.call(queued)).data.state,'rejected');
  assert.equal((await one.bound.beat()).data.guides,undefined);
  assert.equal((await f.call(sessionPath(f.root)+'/project-control','POST',{action:'resume'})).status,200);
  assert.equal((await one.bound.beat()).data.guides,undefined);
  assert.equal((await f.call(guidePath(one.task.session,randomUUID()),'POST',guideInput(one.task.id))).status,409);
  assert.equal((await f.workerAction(one.task.id,{worker:one.bound.worker,kind:'completed',seq:1,text:'Ended'})).status,200);

  const two=await open();
  const permission=f.store.permissions.list()[0];
  const restricted=guidePath(two.task.session,randomUUID());
  assert.equal((await f.call(restricted,'POST',guideInput(two.task.id))).data.state,'queued');
  f.store.permissions.change(permission.scope,{version:permission.version,decision:'revoke'});
  assert.equal((await f.call(restricted)).data.state,'rejected');
  assert.equal((await two.bound.beat()).data.guides,undefined);
  assert.equal((await f.workerAction(two.task.id,{worker:two.bound.worker,kind:'completed',seq:1,text:'Ended'})).status,200);

  const three=await open();
  const command=randomUUID(), path=guidePath(three.task.session,command);
  f.drop(path);
  await assert.rejects(f.call(path,'POST',guideInput(three.task.id)),/fetch failed/);
  assert.equal((await f.call(path)).data.state,'queued');
  f.drop('/v1/harness/Vertin/'+three.task.id);
  await assert.rejects(three.bound.beat(),/fetch failed/);
  assert.equal((await f.call(path)).data.state,'delivering');
  assert.equal((await three.bound.beat()).data.guides,undefined);
  assert.equal((await three.bound.report(command,'admitted')).status,200);
  assert.equal((await three.bound.report(command,'sent')).status,200);
  f.reopen();
  assert.equal((await f.call(path)).data.state,'unknown');
  assert.equal((await three.bound.beat()).data.guides,undefined);
  assert.equal((await f.claim(three.bound.worker)).data.job.guideVersion,undefined);
  assert.equal((await three.bound.report(command,'consumed',{eventSeq:21})).status,200);
  assert.equal((await f.call(path)).data.consumedEventSeq,21);
  f.reopen('other-owner');
  assert.equal((await f.call(sessionPath(three.task.session)+'/workbench')).data.guideCommands.length,0);
  assert.equal((await f.call(path)).status,404);
  assert.equal((await f.call(path,'POST',guideInput(three.task.id))).status,404);
  f.reopen();
  assert.equal((await f.call(path)).data.state,'consumed');
  assert.equal((await f.workerAction(three.task.id,{worker:three.bound.worker,kind:'completed',seq:4,text:'Ended'})).status,200);

  const expired=await open(), expiry=guidePath(expired.task.session,randomUUID());
  assert.equal((await f.call(expiry,'POST',guideInput(expired.task.id))).status,200);
  assert.equal((await expired.bound.beat()).data.guides.length,1);
  f.store.db.prepare('UPDATE harness_guide_jobs SET lastSeen=0 WHERE job=?').run(expired.task.id);
  assert.equal((await f.call(expiry)).data.state,'unknown');
  assert.equal((await expired.bound.beat()).data.guides,undefined);
  assert.equal((await f.workerAction(expired.task.id,{worker:expired.bound.worker,kind:'completed',seq:1,text:'Ended'})).status,200);

  const planned=await f.startTask(true);
  const planning=(await f.claim()).data.job;
  assert.equal(planning.id,planned.id);
  assert.equal(planning.guideVersion,undefined);
});

test('queue fallback distinguishes untouched, sealed proof, unknown, and legacy commands',async t=>{
  const f=await guideFixture(t), task=await f.startTask(), worker=randomUUID(), bound=f.bind(task,worker);
  assert.equal((await f.claim(worker)).data.job.guideQueueFallbackVersion,1);
  assert.equal((await bound.beat()).status,200);
  const path=id=>guidePath(task.session,id);
  const queue=id=>sessionPath(task.session)+'/workbench/queue-commands/'+id;
  const admit=async (message,optIn=true)=>{
    const id=randomUUID(), input={...guideInput(task.id,message),...(optIn?{allowQueueFallback:true}:{})};
    const receipt=await f.call(path(id),'POST',input);
    assert.equal(receipt.status,200,JSON.stringify(receipt));
    return {id,input,receipt:receipt.data};
  };
  const legacy=await admit('Legacy guide',false), lost=await admit('Lost heartbeat reply');
  assert.deepEqual((await f.call(path(legacy.id),'POST',{...legacy.input,allowQueueFallback:true})).data,legacy.receipt);
  f.drop('/v1/harness/Vertin/'+task.id);
  await assert.rejects(bound.beat(),/fetch failed/);
  const proved=await admit('Sealed SDK mailbox proof'), sent=await admit('Crossed the SDK dispatch marker');
  assert.deepEqual((await bound.beat()).data.guides.map(r=>r.id),[proved.id,sent.id]);
  assert.equal((await bound.report(proved.id,'admitted')).status,200);
  assert.equal((await bound.report(proved.id,'notDispatched')).status,409);
  assert.equal((await bound.report(sent.id,'admitted')).status,200);
  assert.equal((await bound.report(sent.id,'sent')).status,200);
  const selection=f.store.setModelSelection(task.session,null,'sonetto','original-model','high');
  const untouched=await admit('Never selected for heartbeat');
  f.store.setModelSelection(task.session,selection.version,'sonetto','different-model','low');
  assert.equal((await f.call(queue(untouched.id),'POST',guideInput(task.id,untouched.input.message))).status,409);
  assert.equal((await bound.beat(null)).status,200);
  assert.equal((await bound.report(proved.id,'notDispatched',{}, {...bound.window,generation:randomUUID()})).status,409);
  assert.equal((await bound.report(proved.id,'notDispatched',{seq:10})).status,400);
  assert.equal((await bound.report(proved.id,'notDispatched')).status,200);
  assert.equal((await bound.report(sent.id,'notDispatched')).status,409);
  assert.equal((await bound.report(sent.id,'unknown')).status,200);
  assert.equal((await f.call(queue(proved.id))).status,404);
  const terminal={worker,kind:'completed',seq:6,text:'Normal original terminal'};
  f.store.db.exec(`CREATE TRIGGER fixture_abort_fallback BEFORE INSERT ON harness_queue_commands
    WHEN EXISTS(SELECT 1 FROM harness_queue_commands) BEGIN SELECT raise(ABORT,'fixture queue write failed'); END`);
  assert.equal((await f.workerAction(task.id,terminal)).status,500);
  assert.equal(f.store.turn(task.id).status,'running');
  assert.equal(f.store.db.prepare('SELECT COUNT(*) AS n FROM harness_queue_commands').get().n,0);
  f.store.db.exec('DROP TRIGGER fixture_abort_fallback');
  f.drop('/v1/harness/Vertin/'+task.id);
  await assert.rejects(f.workerAction(task.id,terminal),/fetch failed/);
  assert.equal((await f.workerAction(task.id,terminal)).status,200);
  assert.equal((await bound.report(proved.id,'notDispatched',{seq:4})).status,200);
  assert.equal((await bound.report(proved.id,'sent',{seq:7})).status,409);
  assert.equal((await bound.report(proved.id,'consumed',{seq:7,eventSeq:9})).status,409);
  assert.equal(f.store.turns(task.session).length,1);
  for (const item of [legacy,lost,sent]) {
    assert.equal((await f.call(path(item.id))).data.state,'unknown');
    assert.equal((await f.call(queue(item.id))).status,404);
  }
  for (const item of [proved,untouched]) {
    assert.deepEqual((await f.call(path(item.id))).data,{delivery:'queue',...item.receipt});
    assert.deepEqual((await f.call(queue(item.id))).data,item.receipt);
  }
  assert.deepEqual({...f.store.db.prepare('SELECT model, level FROM harness_queue_commands WHERE commandId=?').get(untouched.id)},
    {model:'original-model',level:'high'});
  assert.equal(f.store.db.prepare('SELECT COUNT(*) AS n FROM harness_queue_commands').get().n,2);
  f.reopen();
  assert.deepEqual((await f.call(path(untouched.id),'POST',untouched.input)).data,{delivery:'queue',...untouched.receipt});
});

test('fallback reserves the ordinary session capacity and never crosses an expired or revoked source',async t=>{
  for (const condition of ['expired','revoked','previous H','stopped']) await t.test(condition,async t=>{
    const f=await guideFixture(t), task=await f.startTask(), worker=randomUUID(), bound=f.bind(task,worker);
    assert.equal((await f.claim(worker)).data.job.id,task.id);
    assert.equal((await bound.beat()).status,200);
    const commandId=randomUUID(), path=guidePath(task.session,commandId);
    const input={...guideInput(task.id),allowQueueFallback:true};
    assert.equal((await f.call(path,'POST',{...input,allowQueueFallback:false})).status,400);
    assert.equal((await f.call(path,'POST',{...input,message:'/pause'})).status,400);
    assert.equal((await f.call(path,'POST',input)).status,200);
    const queue=id=>sessionPath(task.session)+'/workbench/queue-commands/'+id;
    if (condition==='expired') {
      for (let i=0;i<7;i++) assert.equal((await f.call(queue(randomUUID()),'POST',guideInput(task.id,'Ordinary '+i))).status,200);
      assert.equal((await f.call(queue(randomUUID()),'POST',guideInput(task.id,'Overflow'))).data.error,'project_queue_full');
      f.store.db.prepare('UPDATE harness_guide_jobs SET lastSeen=0 WHERE job=?').run(task.id);
    } else if (condition==='revoked') {
      assert.equal((await bound.beat()).data.guides[0].id,commandId);
      assert.equal((await bound.report(commandId,'admitted')).status,200);
      assert.equal((await bound.beat(null)).status,200);
      assert.equal((await bound.report(commandId,'notDispatched')).status,200);
      const permission=f.store.permissions.list()[0];
      f.store.permissions.change(permission.scope,{version:permission.version,decision:'revoke'});
    } else if (condition==='previous H') {
      await bound.beat(null);
      f.reopen();
    } else {
      const stop=sessionPath(task.session)+'/workbench/stop-commands/'+randomUUID();
      assert.equal((await f.call(stop,'POST',{expectedForegroundExecutionId:task.id})).data.disposition,'stoppedByCommand');
    }
    const terminal=await f.workerAction(task.id,{worker,kind:'completed',seq:condition==='revoked'?3:1,text:'Late or ineligible terminal'});
    assert.equal(terminal.status,condition==='stopped'?409:200);
    assert.equal((await f.call(queue(commandId))).status,404);
    assert.equal((await f.call(path)).data.delivery,undefined);
    assert.equal(f.store.turns(task.session).length,1);
  });
});

test('actual ProjectHarnessChat, worker and DSH consume an approved guide at the original tool boundary', {timeout:45_000}, async t=>{
  if (!await stdioAllowed(t)) return;
  const f=await guideFixture(t), task=await f.startTask(), accepted=Promise.withResolvers(), release=Promise.withResolvers();
  const work=join(f.store.dataDir,'guide-workspace'), sessions=join(f.store.dataDir,'guide-sessions');
  await mkdir(work);
  await writeFile(join(work,'a.txt'),'synthetic original content');
  const wire=[];
  const model=createServer(async(req,res)=>{
    if (req.url==='/blocked') { accepted.resolve(); await release.promise; res.end('B tool complete'); return; }
    if (req.url!=='/v1/chat/completions') { res.writeHead(404).end(); return; }
    wire.push(JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString()));
    res.writeHead(200,{'content-type':'text/event-stream'});
    const emit=(delta,finish_reason=null)=>res.write('data: '+JSON.stringify({id:'real-guide',object:'chat.completion.chunk',
      created:1,model:'deepseek-v4.1-flash',choices:[{index:0,delta,finish_reason}]})+'\n\n');
    if (wire.length===1) {
      const url='http://127.0.0.1:'+model.address().port+'/blocked';
      const commands=[['read_project_lines',{path:'a.txt'}],['run_project_test',{command:'node',
        args:['-e','fetch('+JSON.stringify(url)+').then(r=>r.text()).then(console.log)']}]];
      emit({role:'assistant',tool_calls:commands.map(([name,args],index)=>({index,id:'call_'+index,type:'function',
        function:{name,arguments:JSON.stringify(args)}}))});
      emit({},'tool_calls');
    } else {
      emit({role:'assistant',content:'Finished original SDK turn.'});
      emit({},'stop');
    }
    res.end('data: [DONE]\n\n');
  });
  await new Promise(resolve=>model.listen(0,'127.0.0.1',resolve));
  t.after(()=>{model.closeAllConnections();model.close();});
  const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^MUSE_/i.test(key)));
  const running=promisify(execFile)(process.execPath,['harness/chat-worker.mjs','Vertin',work,'--once'],{
    timeout:35_000,env:{...env,MUSE_HARNESS_PROJECT:project,MUSE_HARNESS_CHAT_URL:f.origin,
      MUSE_HARNESS_WORKER_TOKEN:workerToken,MUSE_HARNESS_SESSION_ROOT:sessions,
      MUSE_HARNESS_PROFILE:'product',MUSE_LLM_API_KEY:'fixture',MUSE_LLM_MODEL:'deepseek-v4.1-flash',
      MUSE_LLM_BASE_URL:'http://127.0.0.1:'+model.address().port,TMPDIR:f.store.dataDir},
  });
  void running.catch(()=>{});
  const commandId=randomUUID(), path=guidePath(task.session,commandId);
  const input={...guideInput(task.id,'Approved original guide '+randomUUID()),allowQueueFallback:true};
  try {
    await Promise.race([accepted.promise,running.then(()=>assert.fail('worker finished before the blocked tool'))]);
    const workbench=sessionPath(task.session)+'/workbench';
    await until(async()=> (await f.call(workbench)).data.guideExecutionId===task.id,10_000);
    assert.equal((await f.call(path,'POST',input)).data.state,'queued');
    await until(async()=> (await f.call(path)).data.state==='admitted',10_000);
    assert.equal(wire.length,1);
    release.resolve();
    const result=await running;
    assert.match(result.stdout,/"status":"completed"/);
    assert.equal(wire.length,2);
    const stored=(await f.call(path)).data;
    assert.equal(stored.state,'consumed');
    assert.equal(stored.delivery,undefined);
    assert.equal((await f.call(workbench)).data.queueCommands.length,0);
    assert.equal(stored.message,input.message);
    const files=(await readdir(sessions,{recursive:true})).filter(name=>name.endsWith('.jsonl'));
    const log=(await Promise.all(files.map(file=>readFile(join(sessions,file),'utf8')))).join('\n');
    const events=log.trim().split('\n').filter(Boolean).map(line=>JSON.parse(line));
    assert.equal(events.filter(event=>event.type==='turn/start').length,1);
    const consumed=events.filter(event=>event.type==='user/message' && event.data.id===commandId);
    assert.equal(consumed.length,1);
    assert.equal(stored.consumedEventSeq,consumed[0].seq);
    assert.deepEqual(wire[1].messages.filter(message=>JSON.stringify(message.content).includes(input.message)).map(message=>message.role),['user']);
    assert.deepEqual(wire[1].messages.filter(message=>message.role==='tool').map(message=>message.tool_call_id),['call_0','call_1']);
    assert.equal((await f.call(workbench)).data.guideExecutionId,null);
    assert.equal(f.store.turns(task.session).length,1);
    assert.match(f.store.turn(task.id).reply,/Finished original SDK turn/);
    assert.equal(f.store.turn(task.id).reply.includes(input.message),false);
  } finally {
    release.resolve();
    await running.catch(()=>{});
  }
});
