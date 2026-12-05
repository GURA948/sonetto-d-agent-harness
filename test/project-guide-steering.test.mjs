import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { apply, guideBindingDigest, guideMailbox } from '../harness/runtime/guide-steering.mjs';

for (const scenario of ['tools','recoverable tool error','terminal']) test('worker guide with '+scenario,{timeout:30000},async t=>{
  const tools=scenario!=='terminal';
  const root=await mkdtemp(join(tmpdir(),'guide-worker-')),work=join(root,'workspace'),sessions=join(root,'sessions');
  await mkdir(work);await writeFile(join(work,'a.txt'),'synthetic file');
  const job=randomUUID(),task=randomUUID(),id=randomUUID(),text='guide-'+randomUUID();
  const blocked=Promise.withResolvers(),release=Promise.withResolvers(),wires=[],receipts=[];
  let window,requested=false,server,worker,coldJob;
  t.after(async()=>{
    release.resolve();worker?.kill();server.closeAllConnections();await new Promise(done=>server.close(done));await rm(root,{force:true,recursive:true});
  });
  const origin=()=> 'http://127.0.0.1:'+server.address().port;
  server=createServer(async(req,res)=>{
    if(req.url==='/blocked') {blocked.resolve();await release.promise;res.end('tool B done');return;}
    const chunks=[];for await(const chunk of req) chunks.push(chunk);
    const body=JSON.parse(Buffer.concat(chunks).toString());
    if(req.url==='/v1/chat/completions') {
      wires.push(body);
      res.writeHead(200,{'content-type':'text/event-stream'});
      const emit=(delta,finish_reason=null)=>res.write('data: '+JSON.stringify({id:'local',object:'chat.completion.chunk',
        created:1,model:'deepseek-v4.1-flash',choices:[{index:0,delta,finish_reason}]})+'\n\n');
      if(wires.length===1 && tools) {
        const commands=[['read_project_lines',{path:scenario==='recoverable tool error'?'missing.txt':'a.txt'}],['run_project_test',{command:'node',
          args:['-e','fetch('+JSON.stringify(origin()+'/blocked')+').then(r=>r.text()).then(console.log)']}]];
        emit({role:'assistant',tool_calls:commands.map(([name,args],index)=>({index,id:'call_'+index,type:'function',
          function:{name,arguments:JSON.stringify(args)}}))});emit({},'tool_calls');
      } else {
        if(!tools && wires.length===1) {blocked.resolve();await release.promise;}
        emit({role:'assistant',content:'synthetic answer'});emit({},'stop');
      }
      res.end('data: [DONE]\n\n');return;
    }
    const send=value=>{res.setHeader('content-type','application/json');res.end(JSON.stringify(value));};
    if(req.url.endsWith('/claim')) return send({job:{id:coldJob??job,instruction:coldJob?'fresh ordinary request':'synthetic primary',
      placement:'local',seq:0,...(coldJob?{}:{guideVersion:1}),
      context:{session:task,version:'0'.repeat(64),previousJob:coldJob?job:null,peerHistory:[]},agentPreset:'minimal'}});
    if(body.kind==='heartbeat'){
      if(body.guideWindow && !requested){
        window=body.guideWindow;await blocked.promise;requested=true;
        const input={...window,id,message:text};
        return send({accepted:true,guides:[{...input,session:randomUUID(),id:randomUUID(),message:'wrong-session'},
          {...input,lease:randomUUID(),id:randomUUID(),message:'retired-lease'},
          {...input,id:'bad-id',message:'wrong-id'},input,input]});
      }
      return send({accepted:true,inputs:[],sealed:!!body.sealInput});
    }
    if(body.kind==='guideReceipt'){
      receipts.push(body);if(body.state==='admitted') release.resolve();
    }
    send({accepted:true});
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const startWorker=()=>spawn(process.execPath,['harness/chat-worker.mjs','Vertin',work,'--once'],{env:{PATH:process.env.PATH,TMPDIR:root,
    MUSE_HARNESS_PROJECT:'synthetic',MUSE_HARNESS_CHAT_URL:origin(),MUSE_HARNESS_WORKER_TOKEN:'local-only',
    MUSE_HARNESS_SESSION_ROOT:sessions,MUSE_LLM_API_KEY:'local-only',MUSE_LLM_BASE_URL:origin(),MUSE_LLM_MODEL:'deepseek-v4.1-flash'},
    stdio:['ignore','pipe','pipe']});
  worker=startWorker();
  let stderr='';worker.stderr.on('data',chunk=>stderr+=chunk);worker.stdout.resume();
  assert.equal((await once(worker,'close'))[0],0,stderr);
  assert.ok(requested);assert.equal(wires.length,tools?2:1);
  assert.deepEqual(receipts.map(r=>[r.id,r.state]),(tools?['admitted','sent','consumed']:['admitted','rejected']).map(state=>[id,state]));
  assert.equal(JSON.stringify(wires).includes('wrong-session'),false);
  if(tools){
    assert.deepEqual(wires[1].messages.filter(m=>JSON.stringify(m.content).includes(text)).map(m=>m.role),['user']);
    assert.deepEqual(wires[1].messages.filter(m=>m.role==='tool').map(m=>m.tool_call_id),['call_0','call_1']);
    assert.ok(Number.isSafeInteger(receipts.at(-1).eventSeq));
    const logs=(await readdir(sessions,{recursive:true})).filter(p=>p.endsWith('.jsonl'));
    const history=(await Promise.all(logs.map(path=>readFile(join(sessions,path),'utf8')))).join('\n');
    assert.equal(history.split('"type":"turn/start"').length-1,1);
    const events=history.trim().split('\n').map(line=>JSON.parse(line));
    const entered=events.filter(e=>e.type==='user/message' && e.data.id===id);
    assert.equal(entered.length,1);
    assert.equal(entered[0].data.source.sonettoGuide.turn,1);
    assert.equal(entered[0].seq,receipts.at(-1).eventSeq);
    assert.deepEqual(events.filter(e=>e.type==='tool/result').map(e=>e.data.message.isError),[scenario==='recoverable tool error',false]);
    if(scenario==='tools'){
      // Recreate a sudden process loss from an exact prefix written by the real
      // SDK: the next-step splice persisted, the original turn never claimed it.
      const file=join(sessions,logs[0]),lines=(await readFile(file,'utf8')).trimEnd().split('\n');
      const splice=lines.findIndex(line=>{const e=JSON.parse(line);return e.type==='agent/inbox/spliced' &&
        e.data.target==='next-step' && e.data.inserted?.some(m=>m.id===id);});
      assert.ok(splice>0);
      await writeFile(file,lines.slice(0,splice+1).join('\n')+'\n');
      coldJob=randomUUID();
      worker=startWorker();worker.stderr.on('data',chunk=>stderr+=chunk);worker.stdout.resume();
      assert.equal((await once(worker,'close'))[0],0,stderr);
      assert.equal(wires.length,3);
      assert.ok(wires[2].messages.some(m=>m.role==='user'&&JSON.stringify(m.content).includes('fresh ordinary request')));
      assert.ok(!JSON.stringify(wires[2].messages).includes(text));
      const replay=(await readFile(file,'utf8')).trimEnd().split('\n').map(row=>JSON.parse(row));
      assert.equal(replay.filter(e=>e.type==='user/message' && e.data.id===id).length,0);
    }
  }
});

test('sealed generation refuses valid IDs and does not create a private input',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'guide-seal-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  const scope=Object.fromEntries(['task','job','lease','session','generation'].map(k=>[k,randomUUID()]));
  const reports=[],box=guideMailbox(dir,scope,r=>reports.push(r)),id=randomUUID();
  box.anchor(id);box.observe({type:'step/start',data:{turn:3}});box.observe({type:'user/message',data:{id}});
  box.seal();box.receive({...scope,turn:3,id:randomUUID(),message:'late input'});
  assert.equal(reports.at(-1).guideReceipt.state,'rejected');assert.equal((await readdir(dir)).some(f=>f.endsWith('.input')),false);
});

test('a sealed normal mailbox proves only entries that never reached the SDK dispatch marker',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'guide-proof-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const scope=Object.fromEntries(['task','job','lease','session','generation'].map(k=>[k,randomUUID()]));
  const reports=[],box=guideMailbox(directory,scope,r=>reports.push(r)),anchor=randomUUID();
  box.anchor(anchor);
  box.observe({type:'step/start',data:{turn:1}});
  box.observe({type:'user/message',data:{id:anchor}});
  const untouched=randomUUID(),dispatching=randomUUID(),sent=randomUUID();
  for (const id of [untouched,dispatching,sent]) box.receive({...scope,turn:1,id,message:'Original text'});
  await writeFile(join(directory,dispatching+'.result'),JSON.stringify({state:'dispatching'}));
  await writeFile(join(directory,sent+'.result'),JSON.stringify({state:'sent'}));
  box.observe({type:'turn/end',data:{turn:1}});
  box.finish(true);
  assert.deepEqual(reports.slice(-3).map(({guideReceipt:r})=>[r.id,r.state]),
    [[untouched,'notDispatched'],[dispatching,'unknown'],[sent,'unknown']]);
});

test('a restart without the original grant rejects an orphaned next-step guide',async()=>{
  let preStep;
  const sessionId=randomUUID();
  apply({on(type,fn){if(type==='agent/pre-step') preStep=fn;}},{sessionId});
  const orphan={id:randomUUID(),source:{kind:'user',sonettoGuide:{binding:'old',turn:3}}};
  const ordinary={id:randomUUID(),source:{kind:'user'}};
  const event={agent:{session:{id:sessionId}},turn:4,signal:AbortSignal.timeout(5000)};
  const next=async()=>({kind:'enter'});
  assert.deepEqual(await preStep({...event,messages:[orphan]},next),{kind:'reject'});
  assert.deepEqual(await preStep({...event,messages:[ordinary]},next),{kind:'enter'});
  assert.deepEqual(await preStep({...event,messages:[orphan,ordinary]},async()=>({kind:'enter',messages:[orphan,ordinary]})),
    {kind:'enter',messages:[ordinary]});
});

test('an uncorroborated recovery result and an abort cannot authorize a fresh step',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'guide-recovery-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const scope=Object.fromEntries(['task','job','lease','session','generation'].map(k=>[k,randomUUID()]));
  const callbacks=new Map(),abort=new AbortController(),session={id:scope.session};
  let sends=0;
  const agent={session,status:'running',steer(){sends++;}};
  const ctx={agents:{get:()=>agent},on(type,callback){callbacks.set(type,[...(callbacks.get(type)??[]),callback]);}};
  const scopeKey=guideBindingDigest(scope),box=guideMailbox(directory,scope,()=>{}),anchor=randomUUID();
  box.anchor(anchor);box.observe({type:'step/start',data:{turn:1}});
  box.observe({type:'user/message',data:{id:anchor}});
  box.receive({...scope,turn:1,id:randomUUID(),message:'origin-bound'});
  apply(ctx,{directory,sessionId:scope.session,binding:scopeKey});
  for(const enter of callbacks.get('agent/pre-step')) await enter({agent,turn:1,step:1,signal:abort.signal,
    messages:[{id:anchor,source:{kind:'user'}}]},async()=>({kind:'enter'}));
  const event=(type,data)=>callbacks.get('session/event')[0](session,{type,data:{turn:1,step:1,...data}});
  const outcome=id=>callbacks.get('tools/result')[0]({agent,callId:id},{});
  event('step/start',{});
  event('assistant/message',{message:{content:['a','b'].map(id=>({type:'tool-call',id}))}});
  outcome('a');
  event('tool/result',{message:{toolCallId:'a'}});
  // SDK recovery can synthesize the missing durable sibling after a thrown batch.
  event('tool/result',{message:{toolCallId:'b',isError:true}});
  await Promise.resolve();assert.equal(sends,0);
  outcome('b');event('tool/result',{message:{toolCallId:'b'}});
  abort.abort();await Promise.resolve();assert.equal(sends,0);
  assert.equal((await readdir(directory)).some(f=>f.endsWith('.result')),false);
});
