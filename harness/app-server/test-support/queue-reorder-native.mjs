// The wire proxy can lose acknowledgments. Admission, authoritative order and promotion still run in H.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { openCompactBrowser, openCompactHost } from './compact-browser.mjs';
import { setTimeout as delay } from 'node:timers/promises';

const commandHeader = 'x-sonetto-queue-reorder-intent';
const queueOrder = snapshot => snapshot.queue.items.map(row => row.sourceCommandId);
const rowSelector = 'li[data-queue-item-id]';

async function waitFor(label, read, ready = Boolean) {
  for (let attempt=0;attempt<100;attempt++) {
    const value = await read();
    if (ready(value)) return value;
    await delay(100);
  }
  throw Error('Timed out waiting for '+label);
}

export async function nativeQueueReorder(t, {
  hRoot, checkout, workspace, profile, appServer, fixture, commandEnvelope, closeStub,
}) {
  const {api, request, store, sessions, project, workerToken, pairingToken, auth, handler, config} = await fixture(t);
  const owner = {authorization:'Bearer '+pairingToken};
  const posts = [], reads = [], admissions = [], ordinaryWrites = [], wire = [];
  let serve = api, concealed, losePost = true;
  const server = createServer(async (req, res) => {
    if (req.url.includes('/workbench/queue-reorder-commands/')) {
      if (req.method === 'GET') {
        reads.push({path:req.url, intent:req.headers[commandHeader]});
        if (req.url === concealed) {res.writeHead(503).end();return;}
      } else if (req.method === 'POST') {
        const body = JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString());
        const outcome = await request(serve,'POST',req.url,body,{authorization:req.headers.authorization});
        posts.push({path:req.url,body,outcome});
        if (losePost && outcome.status === 200) {concealed=req.url;res.destroy();return;}
        res.writeHead(outcome.status,{'content-type':'application/json'}).end(JSON.stringify(outcome.body));
        return;
      }
    }
    if (req.method === 'POST' && req.url.includes('/workbench/queue-commands/')) {
      const body = JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString());
      const outcome = await request(serve,'POST',req.url,body,{authorization:req.headers.authorization});
      admissions.push({path:req.url,body,outcome});
      res.writeHead(outcome.status,{'content-type':'application/json'}).end(JSON.stringify(outcome.body));
      return;
    }
    if (req.method === 'POST' && (req.url.endsWith('/messages') || req.url.endsWith('/workbench/queue')))
      ordinaryWrites.push(req.url);
    return serve(req,res);
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>closeStub({server}));
  const origin = 'http://127.0.0.1:'+server.address().port;
  const created = await request(api,'POST','/v1/sessions/'+sessions.Vertin+'/workbench/tasks?project='+encodeURIComponent(project),
    {requestId:randomUUID(),fingerprint:'a'.repeat(64),modelVersion:'1',planEnabled:false},owner);
  assert.equal(created.status,200,JSON.stringify(created));
  const task = created.body.session, sessionId = 'sess_'+task, root = '/v1/sessions/'+task;
  const catalog = await request(api,'GET','/v1/models',undefined,owner);
  const selected = catalog.body.data.find(row=>row.default && row.reasoning_levels.includes('high'));
  assert.ok(selected);
  const model = selected.id;
  assert.equal((await request(api,'POST',root+'/workbench/model',{expectedVersion:'1',
    choice:{provider:selected.provider,model,level:'high'}},owner)).status,200);

  const release = Promise.withResolvers();
  const relay = createServer(async (req,res)=>{
    if (req.url !== '/v1/chat/completions') {res.writeHead(404).end();return;}
    wire.push(JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString()));
    if (wire.length === 1) await release.promise;
    res.writeHead(200,{'content-type':'text/event-stream'});
    const emit = (delta,finish_reason=null)=>res.write('data: '+JSON.stringify({id:'reorder-sdk-fixture',
      object:'chat.completion.chunk',created:1,model,choices:[{index:0,delta,finish_reason}]})+'\n\n');
    emit({role:'assistant',content:'SDK queue order completed'});
    emit({},'stop');res.end('data: [DONE]\n\n');
  });
  await new Promise(resolve=>relay.listen(0,'127.0.0.1',resolve));
  t.after(()=>{release.resolve();relay.closeAllConnections();relay.close();});
  const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^MUSE_/i.test(key)));
  const run = ()=>promisify(execFile)(process.execPath,['harness/chat-worker.mjs','Vertin',workspace,'--once'],{
    cwd:hRoot,timeout:60000,env:{...baseEnv,MUSE_HARNESS_PROJECT:project,MUSE_HARNESS_CHAT_URL:origin,
      MUSE_HARNESS_WORKER_TOKEN:workerToken,MUSE_HARNESS_SESSION_ROOT:join(store.dataDir,'reorder-sdk'),
      MUSE_HARNESS_PROFILE:'product',MUSE_LLM_API_KEY:'fixture',MUSE_LLM_MODEL:model,
      MUSE_LLM_BASE_URL:'http://127.0.0.1:'+relay.address().port,TMPDIR:store.dataDir},
  });
  const complete = async job=>{
    const {stdout,stderr} = await job;
    assert.match(stdout,/"status":"completed"/,stderr);
  };
  const binding = join(profile,'native-reorder.json');
  writeFileSync(binding,JSON.stringify({origin,project,session:sessions.Vertin,workspace,model,pairingToken}));
  const createHost = await openCompactHost(t,checkout,workspace,binding,appServer);
  let native = createHost(), subscriptionId, corruptReceipt = false, corruptReads = 0;
  const queryCalls = [], actions = [], outcomes = [];
  const started = performance.now();
  const logged = stage => process.stderr.write(`[native queue Reorder ${Math.round(performance.now()-started)}ms] ${stage}\n`);
  const findFrame = (predicate, key = subscriptionId) => {
    const matching = native.frames.filter(frame=>frame.subscriptionId===key && frame.frame.payload?.snapshot);
    return matching.findLast(frame=>predicate(frame.frame.payload.snapshot,frame));
  };
  const waitFrame = (label,predicate)=>waitFor(label,()=>findFrame(predicate));
  const openPane = await openCompactBrowser(t,checkout,workspace,{
    Attachment:()=>({state:'saved',workspace}),
    Subscribe:async target=>{
      const result = await native.subscribe(target);
      subscriptionId = result.ack.subscriptionId;
      const frame = await waitFrame('initial native topic frame',(_,item)=>item.deliveryKind==='initial');
      return {result,frame};
    },
    Unsubscribe:key=>native.unsubscribe(key),
    Send:async envelope=>{
      actions.push(envelope);
      try {
        const ack = await native.send(envelope);
        outcomes.push({status:ack.status,reason:ack.reasonCode});
        return ack;
      } catch(error) {
        outcomes.push({error:error.message,code:error.code});
        throw error;
      }
    },
    Query:async commands=>{
      queryCalls.push(...commands);
      const result = await native.query(commands);
      if (!corruptReceipt) return result;
      return {results:result.results.map(item=>{
        if (item.result?.result?.type!=='managedQueueReorder') return item;
        corruptReads++;
        return {...item,result:{...item.result,result:{...item.result.result,beforeQueueItemId:null}}};
      })};
    },
  },{
    modelId:model,levels:['high'],pageStyle:`
      [data-testid=v4-queue] { width:680px; }
      li[data-queue-item-id] { min-height:42px; display:flex; align-items:center; gap:8px; }
      [data-v4-queue-drag-handle] { display:inline-flex; width:28px; height:28px; }`,
  });
  let pane = await openPane(sessionId);
  const handles = ()=>pane.page.locator('[data-v4-queue-drag-handle]');
  const displayedOrder = ()=>pane.page.locator(rowSelector).evaluateAll(rows=>rows.map(row=>row.dataset.queueItemId));
  const pending = commandId=>pane.page.evaluate(id=>JSON.parse(
    localStorage.getItem('zcode-v4-pending-commands:v1') ?? '[]').find(row=>row.commandId===id),commandId);
  const push = async frame=>{
    await pane.pushFrame(frame);
    return frame.frame.payload.snapshot;
  };
  const dragBefore = async (source,before)=>{
    const handle = pane.page.locator('[data-v4-queue-drag-handle][data-queue-item-id="'+source+'"]');
    const beforeRow = pane.page.locator(rowSelector+'[data-queue-item-id="'+before+'"]');
    await handle.scrollIntoViewIfNeeded();
    await pane.page.waitForFunction(()=>[...document.querySelectorAll('li[data-queue-item-id]')]
      .every(row=>getComputedStyle(row).transform==='none'));
    const sourceBox = await handle.boundingBox();
    const beforeBox = await beforeRow.boundingBox();
    assert.ok(sourceBox && beforeBox);
    const x = sourceBox.x + sourceBox.width/2, y = sourceBox.y + sourceBox.height/2;
    const targetX = beforeBox.x + beforeBox.width/2, targetY = beforeBox.y + beforeBox.height/2;
    assert.ok(await pane.page.evaluate(({x,y})=>!!document.elementFromPoint(x,y)?.closest('[data-v4-queue-drag-handle]'),{x,y}),
      'source handle is under the pointer');
    assert.equal(await pane.page.evaluate(({x,y})=>document.elementFromPoint(x,y)?.closest('li[data-queue-item-id]')?.dataset.queueItemId,
      {x:targetX,y:targetY}),before,'target row is under the pointer');
    await pane.page.mouse.move(x,y);
    await pane.page.mouse.down();
    await pane.page.mouse.move(x,y+9,{steps:3});
    await pane.page.mouse.move(targetX,targetY,{steps:10});
    await pane.page.mouse.up();
  };

  // The browser and Host can take longer to prepare than an idle worker presence.
  const presence = await request(api,'POST','/v1/harness/Vertin/claim',{project,worker:randomUUID()},auth);
  assert.equal(presence.status,200,JSON.stringify(presence));
  assert.equal(presence.body.job,null);
  const first = await request(api,'POST',root+'/messages',{requestId:randomUUID(),message:'Original active SDK turn'},owner);
  assert.equal(first.status,202,JSON.stringify(first));
  const execution = first.body.id;
  const firstRun = run();
  void firstRun.catch(()=>{});
  try {
    await waitFor('first real SDK request',()=>wire.length,value=>value===1);
    const active = (await waitFrame('authority foreground queue execution',s=>s.control.queueExecutionId===execution)).frame.payload.snapshot;
    const ids = [randomUUID(),randomUUID(),randomUUID()];
    const texts = ['Queued ordinal one','Queued ordinal two','Queued ordinal three'];
    for (const [index,id] of ids.entries()) {
      const {workspace:_stubWorkspace,...admission} = commandEnvelope(id,'sendText',{
        text:texts[index],managedQueueCommandVersion:1,expectedForegroundExecutionId:execution,requestedDelivery:'queue',
      });
      const admitted = await native.send({...admission,sessionId,baseLogEpoch:active.logEpoch,baseRevision:active.revision});
      assert.equal(admitted.result?.state,'queued',JSON.stringify(admitted));
    }
    assert.deepEqual(admissions.map(({path,body})=>({path,body})),ids.map((id,index)=>({
      path:root+'/workbench/queue-commands/'+id,body:{expectedForegroundExecutionId:execution,message:texts[index]},
    })));
    logged('Original Host admitted all three queue rows with only the existing H intent fields');
    const admittedFrame = await waitFrame('three-row signed H offer',s=>s.control.queueReorder?.segments[0]?.itemIds.join()===ids.join());
    const original = await push(admittedFrame);
    await pane.watch(handles().last().waitFor());
    assert.equal(await handles().count(),3);
    assert.deepEqual(await displayedOrder(),ids);
    const [firstId,secondId,thirdId] = ids, reordered = [thirdId,firstId,secondId];
    await dragBefore(thirdId,firstId);
    try {
      await waitFor('the original UI reorder command and its H POST',()=>posts.length,value=>value===1);
    } catch(error) {
      logged(JSON.stringify({stage:'after physical drag',actions:actions.map(item=>item.type),outcomes,reads:reads.length,
        order:await displayedOrder(),handles:await handles().count(),browserWarnings:pane.consoleErrors.slice(-4)}));
      throw error;
    }
    const command = actions.find(envelope=>envelope.type==='reorderQueueItem');
    assert.ok(command);
    const {commandId,payload} = command;
    const {managedQueueReorderVersion,...intent}=payload;
    assert.equal(managedQueueReorderVersion,1);
    assert.equal(command.baseLogEpoch,original.logEpoch);
    assert.equal(command.baseRevision,original.revision);
    assert.equal(intent.observation,original.control.queueReorder.segments[0].observation);
    assert.deepEqual([intent.queueItemId,intent.beforeQueueItemId],[thirdId,firstId]);
    assert.deepEqual(posts[0].body,{version:1,...intent});
    assert.equal(posts[0].outcome.body.disposition,'reordered');
    const receiptVersion = posts[0].outcome.body.queueVersion;
    assert.notEqual(receiptVersion,intent.expectedQueueVersion);
    const beforeRead = await pending(commandId);
    assert.deepEqual(beforeRead.replay.target,intent);
    assert.deepEqual(beforeRead.clientContext.queueReorderItemIds,ids);
    assert.deepEqual(await displayedOrder(),ids);
    await waitFor('durable pending locks every overlapping handle',()=>handles().count(),value=>value===0);
    const movedFrame = await waitFrame('authoritative H reorder frame',s=>queueOrder(s).join()===reordered.join());
    await push(movedFrame);
    await waitFor('new order from the H snapshot',displayedOrder,rows=>rows.join()===reordered.join());
    assert.equal(await handles().count(),0);
    assert.equal((await pending(commandId)).replay.decidedQueueVersion,undefined);
    assert.deepEqual(ordinaryWrites,[]);
    release.resolve();
    await complete(firstRun);
    logged('Physical drag, one H commit, no speculative order or second drag while receipt is unavailable');

    const {StateStore} = await import(pathToFileURL(join(hRoot,'dist/state.js')).href);
    const fresh = new StateStore(config.dataDir);
    serve = handler(fresh);
    t.after(()=>fresh.close());
    await pane.page.close();
    await native.close();
    native = createHost();
    pane = await openPane(sessionId);
    const cold = (await waitFrame('reopened authoritative H order',s=>queueOrder(s).join()===reordered.join())).frame.payload.snapshot;
    assert.notEqual(cold.logEpoch,original.logEpoch);
    assert.deepEqual(await displayedOrder(),reordered);
    const key = {sessionId,commandId,managedQueueReorder:intent};
    await waitFor('original GET on cold reopen',()=>queryCalls.some(item=>item.commandId===commandId));
    assert.equal((await pending(commandId)).replay.decidedQueueVersion,undefined);
    assert.equal(await handles().count(),0);
    const encoded = Buffer.from(JSON.stringify({version:1,...intent})).toString('base64url');
    assert.ok(reads.some(row=>row.path===concealed && row.intent===encoded));
    concealed = undefined;
    losePost = false;
    corruptReceipt = true;
    await pane.page.close();
    pane = await openPane(sessionId);
    await waitFor('invalid anchor receipt attempted',()=>corruptReads,value=>value>=1);
    assert.equal((await pending(commandId)).replay.decidedQueueVersion,undefined);

    corruptReceipt = false;
    await pane.page.close();
    pane = await openPane(sessionId);
    assert.equal((await waitFor('exact original GET settled in the ledger',()=>pending(commandId),row=>!!row?.replay.decidedQueueVersion))
      .replay.decidedQueueVersion,receiptVersion);
    assert.ok(queryCalls.filter(item=>item.commandId===commandId).every(item=>JSON.stringify(item)===JSON.stringify(key)));
    assert.equal((await native.send(command)).status,'stale');
    const same = await native.query([key]);
    assert.equal(same.results[0].result?.result?.queueVersion,receiptVersion);
    assert.equal(posts.length,1);
    assert.equal(actions.filter(envelope=>envelope.type==='reorderQueueItem').length,1);
    logged('Renderer, native Host and H store reopened. Only the original exact successful GET settled the ledger');

    for (const id of reordered) {
      await complete(run());
      const promoted = fresh.messageRequest(task,id).turn;
      assert.equal(promoted.status,'completed');
      assert.equal(promoted.message,texts[ids.indexOf(id)]);
    }
    const sdkQueueTexts = wire.slice(1).map(call=>{
      const queued = call.messages.findLast(message=>message.role==='user' &&
        texts.some(text=>JSON.stringify(message.content).includes(text)));
      return texts.find(text=>JSON.stringify(queued?.content)?.includes(text));
    });
    assert.deepEqual(sdkQueueTexts,reordered.map(id=>texts[ids.indexOf(id)]));
    assert.equal(fresh.turns(task).length,4);
    assert.equal(new Set(reordered.map(id=>fresh.messageRequest(task,id).turn.id)).size,3);
    assert.equal(posts.length,1);
    assert.deepEqual(ordinaryWrites,[]);
    logged('All three original admission IDs drained through the real worker in authoritative order');
  } finally {
    release.resolve();
    await firstRun.catch(()=>{});
  }
}
