import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {writeFileSync} from 'node:fs';
import {createServer} from 'node:http';
import {join} from 'node:path';
import {promisify} from 'node:util';
import {setTimeout as delay} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
import {openCompactBrowser,openCompactHost} from './compact-browser.mjs';

async function wait(label,read,predicate=Boolean) {
  for(let attempt=0;attempt<120;attempt++){
    const value=await read();
    if(predicate(value))return value;
    await delay(100);
  }
  throw Error('Timed out waiting for '+label);
}

export async function nativeQueueEdit(t,{hRoot,checkout,workspace,profile,appServer,fixture,commandEnvelope,closeStub}) {
  const {api,request,store,sessions,project,workerToken,pairingToken,auth,handler,config}=await fixture(t);
  const started=performance.now();
  const mark=stage=>process.stderr.write('[native queue Edit '+Math.round(performance.now()-started)+'ms] '+stage+'\n');
  const owner={authorization:'Bearer '+pairingToken}, edits=[], reads=[], admissions=[], ordinary=[], wires=[];
  let serve=api, hiddenReceipt, loseSave=false;
  const gateway=createServer(async(req,res)=>{
    const edit=req.url.includes('/workbench/queue-edit-commands/');
    const admission=req.url.includes('/workbench/queue-commands/');
    if(edit && req.method==='GET'){
      reads.push(req.url);
      if(req.url===hiddenReceipt){res.writeHead(503).end();return;}
    }
    if((edit||admission)&&req.method==='POST'){
      const body=JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString());
      const result=await request(serve,'POST',req.url,body,{authorization:req.headers.authorization});
      (edit?edits:admissions).push({path:req.url,body,result});
      if(edit && loseSave && body.op==='save' && result.status===200){
        hiddenReceipt=req.url;res.destroy();return;
      }
      res.writeHead(result.status,{'content-type':'application/json'}).end(JSON.stringify(result.body));return;
    }
    if(req.method==='POST' && req.url.endsWith('/messages'))ordinary.push(req.url);
    return serve(req,res);
  });
  await new Promise(resolve=>gateway.listen(0,'127.0.0.1',resolve));t.after(()=>closeStub({server:gateway}));
  const origin='http://127.0.0.1:'+gateway.address().port;
  const created=await request(api,'POST','/v1/sessions/'+sessions.Vertin+'/workbench/tasks?project='+encodeURIComponent(project),
    {requestId:randomUUID(),fingerprint:'b'.repeat(64),modelVersion:'1',planEnabled:false},owner);
  assert.equal(created.status,200,JSON.stringify(created));
  const task=created.body.session,sessionId='sess_'+task,root='/v1/sessions/'+task;
  const catalog=await request(api,'GET','/v1/models',undefined,owner);
  const model=catalog.body.data.find(item=>item.default&&item.reasoning_levels.includes('high'));
  assert.ok(model);
  assert.equal((await request(api,'POST',root+'/workbench/model',{expectedVersion:'1',
    choice:{provider:model.provider,model:model.id,level:'high'}},owner)).status,200);
  const release=Promise.withResolvers();
  const relay=createServer(async(req,res)=>{
    if(req.url!=='/v1/chat/completions'){res.writeHead(404).end();return;}
    wires.push(JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString()));
    if(wires.length===1)await release.promise;
    res.writeHead(200,{'content-type':'text/event-stream'});
    const emit=(delta,finish_reason=null)=>res.write('data: '+JSON.stringify({id:'queue-edit-fixture',
      object:'chat.completion.chunk',created:1,model:model.id,choices:[{index:0,delta,finish_reason}]})+'\n\n');
    emit({role:'assistant',content:'Original worker output'});emit({},'stop');res.end('data: [DONE]\n\n');
  });
  await new Promise(resolve=>relay.listen(0,'127.0.0.1',resolve));
  t.after(()=>{release.resolve();relay.closeAllConnections();relay.close();});
  const base=Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^MUSE_/i.test(key)));
  const run=()=>promisify(execFile)(process.execPath,['harness/chat-worker.mjs','Vertin',workspace,'--once'],{
    cwd:hRoot,timeout:60000,env:{...base,MUSE_HARNESS_PROJECT:project,MUSE_HARNESS_CHAT_URL:origin,
      MUSE_HARNESS_WORKER_TOKEN:workerToken,MUSE_HARNESS_SESSION_ROOT:join(store.dataDir,'edit-sdk'),
      MUSE_HARNESS_PROFILE:'product',MUSE_LLM_API_KEY:'fixture',MUSE_LLM_MODEL:model.id,
      MUSE_LLM_BASE_URL:'http://127.0.0.1:'+relay.address().port,TMPDIR:store.dataDir},
  });
  const completed=async worker=>{
    const {stdout,stderr}=await worker;
    assert.match(stdout,/"status":"completed"/,stderr);
  };
  const binding=join(profile,'native-edit.json');
  writeFileSync(binding,JSON.stringify({origin,project,session:sessions.Vertin,workspace,model:model.id,pairingToken}));
  const makeHost=await openCompactHost(t,checkout,workspace,binding,appServer);
  let native=makeHost();
  const subscriptions=[], commands=[], outcomes=[], queries=[];
  const viewFrame=(subscriptionId,predicate)=>
    native.frames.findLast(frame=>frame.subscriptionId===subscriptionId&&frame.frame.payload?.snapshot&&
      predicate(frame.frame.payload.snapshot,frame));
  const open=await openCompactBrowser(t,checkout,workspace,{
    Attachment:()=>({state:'saved',workspace}),
    Subscribe:async target=>{
      const result=await native.subscribe(target);
      const id=result.ack.subscriptionId;
      subscriptions.push(id);
      const frame=await wait('initial native frame',()=>viewFrame(id,(_,frame)=>frame.deliveryKind==='initial'));
      return {result,frame};
    },
    Unsubscribe:id=>native.unsubscribe(id),
    Query:items=>{queries.push(...items);return native.query(items);},
    Send:async command=>{
      commands.push(command);
      try {
        const ack=await native.send(command);
        outcomes.push({type:command.type,status:ack.status,reasonCode:ack.reasonCode});
        return ack;
      } catch(error) {
        outcomes.push({type:command.type,code:error.code,error:error.message});
        throw error;
      }
    },
  },{modelId:model.id,levels:['high']});
  const left=await open(sessionId), right=await open(sessionId,{isolated:true});
  const [leftTopic,rightTopic]=await wait('two original panes',()=>subscriptions.slice(),list=>list.length===2);
  const push=async(pane,topic,label,predicate)=>{
    const frame=await wait(label,()=>viewFrame(topic,predicate));
    await pane.pushFrame(frame);
    return frame.frame.payload.snapshot;
  };
  const text=async(pane,value)=>{
    await pane.watch(pane.editor.click());
    await pane.watch(pane.editor.press('ControlOrMeta+a'));
    await pane.watch(pane.editor.pressSequentially(value));
  };
  async function expectEditor(pane,value){
    try {
      return await pane.watch(wait('composer text '+value,async()=>await pane.editor.count()?pane.editor.textContent():null,
        current=>current===value));
    } catch(error) {
      mark(JSON.stringify({stage:'composer text',expected:value,diagnostics:await pane.diagnostics(),
        browserWarnings:pane.consoleErrors.slice(-6),commands:commands.map(command=>command.type)}));
      throw error;
    }
  }
  const pencil=(pane,id)=>pane.page.getByTestId('v4-queue-item-edit-'+id);
  const bar=pane=>pane.page.getByTestId('v4-composer-edit-bar');
  const cancel=pane=>pane.page.getByTestId('v4-composer-edit-cancel');
  const queueRow=(snapshot,id)=>snapshot.control.queueEdit?.items.find(item=>item.queueItemId===id);
  const savedEditEntry=commandId=>left.page.evaluate(id=>JSON.parse(
    localStorage.getItem('zcode-v4-pending-commands:v1')??'[]').find(entry=>entry.commandId===id),commandId);
  const stash='Original unsent draft';
  await text(left,stash);
  mark('two real panes ready and original draft staged');
  const presence=await request(api,'POST','/v1/harness/Vertin/claim',{project,worker:randomUUID()},auth);
  assert.equal(presence.status,200,JSON.stringify(presence));assert.equal(presence.body.job,null);
  const first=await request(api,'POST',root+'/messages',{requestId:randomUUID(),message:'The current worker turn'},owner);
  assert.equal(first.status,202,JSON.stringify(first));
  const worker=run();
  void worker.catch(()=>{});
  try {
    await wait('first SDK call',()=>wires.length,n=>n===1);
    const active=await push(left,leftTopic,'queue foreground',s=>s.control.queueExecutionId===first.body.id);
    const firstId=randomUUID(),secondId=randomUUID(),original='Original queued text',following='Following queue text';
    for(const [commandId,message] of [[firstId,original],[secondId,following]]){
      const {workspace:_stubWorkspace,...envelope}=commandEnvelope(commandId,'sendText',{
        text:message,requestedDelivery:'queue',managedQueueCommandVersion:1,expectedForegroundExecutionId:first.body.id,
      });
      const ack=await native.send({...envelope,sessionId,baseRevision:active.revision,baseLogEpoch:active.logEpoch});
      assert.equal(ack.result?.state,'queued',JSON.stringify(ack));
    }
    let minVersion=active.revision;
    async function takeLock() {
      const before=await push(left,leftTopic,'unlocked row offer',s=>s.revision>minVersion &&
        queueRow(s,firstId)?.observation && !queueRow(s,firstId)?.lock && s.queue.items.length===2);
      const offset=edits.length, sentBefore=commands.length;
      await left.watch(pencil(left,firstId).click());
      let mutation;
      try {mutation=await left.watch(wait('actual pencil POST',()=>edits[offset]));}
      catch(error){
        mark(JSON.stringify({stage:'after pencil click',newCommands:commands.slice(sentBefore).map(command=>command.type),
          outcomes:outcomes.slice(-5),httpEditReads:reads.length,httpEditPosts:edits.length,
          proposalRow:queueRow(before,firstId)?.itemVersion,diagnostics:await left.diagnostics(),
          browserWarnings:left.consoleErrors.slice(-6)}));
        throw error;
      }
      assert.equal(mutation.body.op,'lock');assert.equal(mutation.result.status,200,JSON.stringify(mutation.result));
      const lockId=mutation.result.body.lockId;
      const locked=await push(left,leftTopic,'exact granted lock projection',s=>queueRow(s,firstId)?.lock?.lockId===lockId);
      await expectEditor(left,original);
      assert.equal(await bar(left).count(),1);
      minVersion=Math.max(before.revision,locked.revision);
      return lockId;
    }
    const sameWindow=await takeLock();
    mark('first actual pencil loaded the exact lock in bottom composer');
    const releaseStart=edits.length;
    await left.watch(cancel(left).click());
    const ownRelease=await wait('same-window Cancel',()=>edits[releaseStart]);
    assert.equal(ownRelease.body.op,'release');
    assert.equal(ownRelease.body.lockId,sameWindow);
    assert.equal(ownRelease.body.observation,undefined);
    assert.equal(ownRelease.result.status,200,JSON.stringify(ownRelease.result));
    await expectEditor(left,stash);
    mark('same-window exact Cancel restored the original draft before the post-release frame');

    const otherWindow=await takeLock();
    await push(right,rightTopic,'other editor lock',s=>queueRow(s,firstId)?.lock?.lockId===otherWindow);
    await right.watch(right.page.getByTestId('v4-queue-item-release-edit-'+firstId).click());
    const foreignRelease=await wait('explicit other-window release',()=>edits.find(entry=>
      entry.body.op==='release'&&entry.body.lockId===otherWindow));
    assert.equal(foreignRelease.result.status,200,JSON.stringify(foreignRelease.result));
    assert.ok(foreignRelease.body.observation);
    assert.notEqual(foreignRelease.body.editorId,ownRelease.body.editorId);
    await push(left,leftTopic,'lock revoked by other window',s=>s.revision>minVersion&&!queueRow(s,firstId)?.lock);
    await left.watch(bar(left).getByText('Editing this queued message ended. You can copy your text before closing.').waitFor());
    const unsubmitted='Draft from a revoked edit';
    await text(left,unsubmitted);
    const submittedBeforeInvalid=commands.length;
    const formsBeforeInvalid=(await left.diagnostics()).events.length;
    await left.watch(left.send.click());
    await wait('original editor submit with invalid lock',async()=> (await left.diagnostics()).events.length>formsBeforeInvalid);
    await expectEditor(left,unsubmitted);
    assert.equal(commands.length,submittedBeforeInvalid,'invalid managed edit cannot become a new send');
    assert.ok(commands.every(command=>command.type!=='stop'),'the worker must keep running through both locks');
    await left.watch(cancel(left).click());
    await expectEditor(left,stash);
    await left.watch(bar(left).waitFor({state:'hidden'}));
    await wait('original composer is selectable after the blocked submit',()=>left.send.isEnabled());
    mark('other-window release, invalid submit with zero commands, and ready original draft are verified');
    const finalLock=await takeLock();

    const changed='Saved replacement text',tail='Ordinary idle queue tail';
    await text(left,changed);
    release.resolve();await completed(worker);
    const idle=await push(right,rightTopic,'real frozen queue head after normal SDK completion',s=>
      s.control.queueEdit?.idleAppend && queueRow(s,firstId)?.lock?.lockId===finalLock);
    await push(left,leftTopic,'idle original edit frame',s=>s.control.queueEdit?.idleAppend &&
      queueRow(s,firstId)?.lock?.lockId===finalLock);
    assert.equal(idle.inputRouting.mode,'enqueue');
    await text(right,tail);await right.watch(right.send.click());
    const tailRequest=await wait('ordinary second-window input appended via original FIFO',()=>admissions.find(x=>x.body.message===tail));
    assert.equal(tailRequest.result.status,200,JSON.stringify(tailRequest.result));
    assert.equal(tailRequest.body.idleEditObservation,idle.control.queueEdit.idleAppend.observation);
    assert.equal(store.turns(task).length,1);
    mark('original pencil, same-window cancel, explicit other-window release, and real idle append are verified');

    loseSave=true;
    await left.watch(left.send.click());
    const saved=await wait('actual original composer save',()=>edits.find(entry=>entry.body.op==='save'));
    assert.equal(saved.result.status,200,JSON.stringify(saved.result));
    assert.equal(saved.body.lockId,finalLock);assert.equal(saved.body.newText,changed);
    const saveCommand=commands.find(command=>command.type==='editQueueItem');
    assert.equal(saved.result.body.commandId,saveCommand.commandId);
    await wait('immediate receipt also concealed',()=>reads.filter(path=>path===saved.path).length,n=>n>=2);
    await expectEditor(left,changed);
    const pendingSave=await savedEditEntry(saveCommand.commandId);
    assert.equal(pendingSave.replay.kind,'queueEditReceipt');
    assert.equal(pendingSave.replay.receipt,undefined);
    assert.deepEqual({version:1,...pendingSave.replay.target},saved.body);
    const {StateStore}=await import(pathToFileURL(join(hRoot,'dist/state.js')));
    const fresh=new StateStore(config.dataDir);serve=handler(fresh);t.after(()=>fresh.close());
    await right.page.close();await native.close();native=makeHost();
    hiddenReceipt=undefined;loseSave=false;
    await left.reload();
    const originalKey=await wait('exact cooled original edit receipt key',()=>queries.find(item=>item.commandId===saveCommand.commandId));
    assert.deepEqual({version:1,...originalKey.managedQueueEdit},saved.body);
    const settled=await wait('authenticated original save receipt in the durable renderer ledger',
      ()=>savedEditEntry(saveCommand.commandId),entry=>entry?.replay.receipt?.disposition==='edited');
    assert.equal(settled.replay.receipt.intent,saved.result.body.intent);
    assert.equal(settled.replay.receipt.lockId,finalLock);
    assert.equal(settled.replay.receipt.itemVersion,saved.result.body.itemVersion);
    await expectEditor(left,stash);
    assert.equal(await bar(left).count(),0);
    const freshTopic=subscriptions.at(-1);
    const proof=await push(left,freshTopic,'new authoritative text with original admission',s=>queueRow(s,firstId)?.text===changed);
    assert.equal(proof.control.queueCommands.find(item=>item.commandId===firstId).message,original);
    assert.equal(proof.queue.items.find(item=>item.queueItemId===firstId).text,changed);
    assert.equal(commands.filter(command=>command.type==='editQueueItem').length,1);
    assert.ok(commands.every(command=>command.type!=='stop'));
    assert.equal(edits.filter(entry=>entry.body.op==='save').length,1);
    assert.deepEqual(ordinary,[]);
    mark('same-tab renderer, real native Host and H SQLite reopened and used only the original exact save readback');
    const tailId=tailRequest.result.body.commandId;
    for(const [id,expected] of [[firstId,changed],[secondId,following],[tailId,tail]]){
      await completed(run());
      const turn=fresh.messageRequest(task,id).turn;
      assert.equal(turn.message,expected);assert.equal(turn.status,'completed');
    }
    assert.equal(wires.length,4);
    assert.ok(wires[1].messages.some(m=>m.role==='user'&&JSON.stringify(m.content).includes(changed)));
    assert.ok(wires.every(call=>call.messages.every(m=>m.role!=='user'||!JSON.stringify(m.content).includes(original))));
    assert.equal(fresh.turns(task).length,4);
    mark('the original SDK saw exactly one saved replacement before the original following and appended rows');
  } finally {release.resolve();await worker.catch(()=>{});}
}
