import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { openCompactBrowser, openCompactHost } from './compact-browser.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');

async function until(read) {
  for(let attempt=0;attempt<160;attempt++) {
    const value=await read();
    if(value) return value;
    await delay(100);
  }
  assert.fail('Expected original artifact state did not arrive');
}

async function localServer(t, handle) {
  const server=createServer((req,res)=>void handle(req,res).catch(error=>{
    process.stderr.write('C4 fixture request: '+error.message+'\n');
    if(!res.headersSent) res.writeHead(500);
    res.end('{}');
  }));
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>{server.closeAllConnections();server.close();});
  return `http://127.0.0.1:${server.address().port}`;
}

export async function nativeProjectArtifact(t,{hRoot,checkout,profile,appServer,fixture}) {
  const started=performance.now();
  const mark=stage=>process.stderr.write('[native C4 '+Math.round(performance.now()-started)+'ms] '+stage+'\n');
  const {api,request,store,sessions,project,workerToken,pairingToken}=await fixture(t);
  const owner={authorization:'Bearer '+pairingToken};
  const copyWorkspace=await realpath(await mkdir(join(store.dataDir,'original-workspace'),{recursive:true}));
  const otherWorkspace=await realpath(await mkdir(join(store.dataDir,'other-workspace'),{recursive:true}));
  const actualWorkerRoot=await realpath(await mkdir(join(store.dataDir,'worker-runtime'),{recursive:true}));
  const descriptorPath=join(profile,'c4-work-copy.json');
  const machine='3abc1111-2222-4333-8444-555566667777';
  const affinity=hash(JSON.stringify([hostname(),actualWorkerRoot,copyWorkspace]));
  const {createCopyPublisher}=await import(pathToFileURL(join(hRoot,'harness/runtime/windows-worker-copy.mjs')));
  const publisher=await createCopyPublisher(descriptorPath,{workspace:copyWorkspace,project,affinity},machine);
  const writes=[],claims=[];
  const origin=await localServer(t,async(req,res)=>{
    if(req.method==='POST') writes.push(req.url);
    if(req.method==='POST' && req.url==='/v1/harness/Vertin/claim') {
      const body=JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString());
      assert.equal(req.headers.authorization,'Bearer '+workerToken);
      assert.equal(body.affinity,affinity);
      const proof=publisher.request(); // Windows launcher sidecar seam for this actual Linux worker claim.
      const reply=await request(api,'POST',req.url,{...body,workerCopy:proof},{authorization:req.headers.authorization});
      assert.equal(reply.status,200,JSON.stringify(reply.body));
      claims.push({worker:body.worker,scope:reply.body.workerCopyDescriptor});
      await publisher.observe(reply.body);
      res.writeHead(reply.status,{'content-type':'application/json'}).end(JSON.stringify(reply.body));
      return;
    }
    await api(req,res);
  });
  const call=(method,path,body,headers=owner)=>request(api,method,path,body,headers);
  const created=await call('POST',`/v1/sessions/${sessions.Vertin}/workbench/tasks?project=${encodeURIComponent(project)}`,
    {requestId:randomUUID(),fingerprint:'f'.repeat(64),modelVersion:'1',planEnabled:false});
  assert.equal(created.status,200,JSON.stringify(created));
  const task=created.body.session,sessionId='sess_'+task;
  const modelId='deepseek-v4.1-flash';
  const path='generated/真实成果.txt',text='真实成果 First line\nVerified second line\n';
  const messages=[];
  const model=await localServer(t,async(req,res)=>{
    assert.equal(req.url,'/v1/chat/completions');
    const wire=JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString());
    messages.push(wire);
    res.writeHead(200,{'content-type':'text/event-stream'});
    const emit=(delta,finish_reason=null)=>res.write('data: '+JSON.stringify({id:'original-c4-artifact',
      object:'chat.completion.chunk',created:1,model:wire.model,choices:[{index:0,delta,finish_reason}]})+'\n\n');
    if(wire.messages.some(message=>message.role==='tool')) {
      emit({role:'assistant',content:'Project file ready.'});
      emit({},'stop');
    } else {
      emit({role:'assistant',tool_calls:[{index:0,id:'real-project-artifact',type:'function',
        function:{name:'create_project_file',arguments:JSON.stringify({path,text})}}]});
      emit({},'tool_calls');
    }
    res.end('data: [DONE]\n\n');
  });
  await mkdir(join(copyWorkspace,'generated'));
  const base=Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^MUSE_|^DEEPSEEK_API_KEY$/i.test(key)));
  const worker=promisify(execFile)(process.execPath,['harness/chat-worker.mjs','Vertin',copyWorkspace,'--once','--edit'],{
    cwd:hRoot,timeout:35_000,env:{...base,MUSE_HARNESS_PROJECT:project,MUSE_HARNESS_CHAT_URL:origin,
      MUSE_HARNESS_WORKER_TOKEN:workerToken,MUSE_HARNESS_SESSION_ROOT:actualWorkerRoot,MUSE_HARNESS_PROFILE:'product',
      MUSE_LLM_API_KEY:'fixture',MUSE_LLM_MODEL:modelId,MUSE_LLM_BASE_URL:model,TMPDIR:store.dataDir},
  });
  void worker.catch(()=>{});
  t.after(()=>{if(worker.child.exitCode===null) worker.child.kill();});
  const descriptor=await Promise.race([until(()=>claims.find(item=>item.scope)?.scope),
    worker.then(({stdout,stderr})=>assert.fail(stdout+stderr))]);
  await until(()=>readFile(descriptorPath).catch(()=>undefined));
  const submitted=await call('POST',`/v1/sessions/${task}/messages`,{requestId:randomUUID(),message:'Create the project report.'});
  assert.equal(submitted.status,202,JSON.stringify(submitted));
  assert.match((await worker).stdout,/"status":"completed"/);
  assert.equal(messages.length,2);
  assert.ok(messages[0].tools.some(tool=>tool.function.name==='create_project_file'));
  assert.equal(await readFile(join(copyWorkspace,path),'utf8'),text);
  const turn=(await call('GET',`/v1/sessions/${task}/workbench?history=1`)).body.turns.find(turn=>turn.id===submitted.body.id);
  const [artifact]=turn.projectFileArtifacts;
  assert.equal(artifact.source.workspaceAffinity,descriptor.workspaceAffinity);
  assert.equal(artifact.sourceTurnId,submitted.body.id);
  assert.equal(artifact.sha,hash(text));
  assert.equal(artifact.relativePath,path);
  mark('actual SDK file and exact original H activity');

  const {SonettoAttachment}=await import(pathToFileURL(join(checkout,'packages/desktop/src/main/windows-project-attachment/adapters/sonettoAttachment.ts')));
  const protectedRecords=new Map();
  const cipher={isEncryptionAvailable:()=>true,encryptString(value){const id=randomUUID();protectedRecords.set(id,value);return Buffer.from(id);},
    decryptString(bytes){return protectedRecords.get(bytes.toString());}};
  const installation=(dir,device=machine)=>new SonettoAttachment(join(profile,dir),cipher,async()=>device);
  const attach={origin,project,model:modelId,token:pairingToken};
  const installed=installation('artifact-owner');
  await installed.attach(attach,copyWorkspace);
  assert.equal(await installed.prepareWorkerCopy(descriptorPath),true);
  const protectedEnv=installed.hostEnv(copyWorkspace);
  assert.deepEqual(JSON.parse(protectedEnv.SONETTO_INSTALLED_WORKER_COPY),descriptor);
  mark('protected Main verified worker enrollment');

  function makeHost(at,env) { return openCompactHost(t,checkout,at,env.SONETTO_FUSED_PROJECT,appServer,env); }
  let client=(await makeHost(copyWorkspace,protectedEnv))();
  const requests=[];
  const browser=await openCompactBrowser(t,checkout,copyWorkspace,{
    Attachment:()=>({state:'saved',workspace:copyWorkspace}),
    Subscribe:async target=>{
      const result=await client.subscribe(target);
      const frame=await until(()=>client.frames.find(item=>item.subscriptionId===result.ack.subscriptionId && item.deliveryKind==='initial'));
      return {result,frame};
    },
    Unsubscribe:id=>client.unsubscribe(id),
    ProjectArtifactRead:params=>{requests.push(params);return client.readProjectArtifact(params);},
  },{modelId,artifactViewer:true});
  const open=await browser(sessionId);
  const card=open.page.getByRole('button',{name:/真实成果\.txt/});
  await card.waitFor();
  const writeCount=writes.length;
  await open.watch(card.click());
  await open.watch(open.page.getByTestId('preview-pane').getByText('Verified second line',{exact:true}).waitFor());
  assert.equal(requests.length,1);
  const {target}=requests[0];
  assert.deepEqual(target,{rowId:target.rowId,artifactVersionId:artifact.id,sourceTurnId:turn.id,activityId:artifact.activityId,ref:artifact.ref});
  assert.deepEqual(await client.readProjectArtifact({sessionId,target}),{ref:artifact.ref,text});
  mark('original native card displayed verified bytes');
  await assert.rejects(client.readProjectArtifact({sessionId,target:{...target,activityId:'old-activity'}}));
  await assert.rejects(client.readProjectArtifact({sessionId:'sess_'+randomUUID(),target}));
  await assert.rejects(client.readProjectArtifact({sessionId,target,remoteSessionId:'different-host'}));
  await open.page.close();
  await client.close();

  const cold=installation('artifact-owner');
  assert.equal(cold.hostEnv(copyWorkspace).SONETTO_INSTALLED_WORKER_COPY,undefined);
  assert.equal(await cold.prepareWorkerCopy(),true);
  client=(await makeHost(copyWorkspace,cold.hostEnv(copyWorkspace)))();
  const reopened=await browser(sessionId,{isolated:true});
  await reopened.watch(reopened.page.getByRole('button',{name:/真实成果\.txt/}).click());
  await reopened.watch(reopened.page.getByTestId('preview-pane').getByText('Verified second line',{exact:true}).waitFor());
  await reopened.page.close();
  mark('cold protected Main and fresh G opened the same file');

  const original=join(copyWorkspace,path);
  await writeFile(original,text.replace('Verified','Modified'));
  const altered=await browser(sessionId,{isolated:true});
  await altered.watch(altered.page.getByRole('button',{name:/真实成果\.txt/}).click());
  await altered.watch(altered.page.getByText('Could not open this file',{exact:true}).waitFor());
  assert.equal(await altered.page.getByTestId('preview-pane').count(),0);
  await assert.rejects(client.readProjectArtifact({sessionId,target}));
  assert.equal(await altered.page.getByText('Modified second line',{exact:true}).count(),0);
  await altered.page.close();
  await writeFile(original,text);
  await mkdir(join(otherWorkspace,'generated'));
  await writeFile(join(otherWorkspace,path),text);
  await rename(original,join(copyWorkspace,'original-moved.txt'));
  await symlink(join(otherWorkspace,path),original,'file');
  await assert.rejects(client.readProjectArtifact({sessionId,target}));
  await rm(original);
  await rename(join(copyWorkspace,'original-moved.txt'),original);
  mark('modified content and changed path refused');

  const mismatched=installation('artifact-other');
  await mismatched.attach(attach,otherWorkspace);
  await assert.rejects(mismatched.prepareWorkerCopy(descriptorPath),/worker_copy_scope_changed/);
  const wrongEnv=mismatched.hostEnv(otherWorkspace);
  assert.equal(wrongEnv.SONETTO_INSTALLED_WORKER_COPY,undefined);
  const wrongClient=(await makeHost(otherWorkspace,wrongEnv))();
  const wrong=await wrongClient.subscribe(sessionId);
  await until(()=>wrongClient.frames.find(item=>item.subscriptionId===wrong.ack.subscriptionId &&
    item.frame.payload.snapshot?.rows.window.some(row=>row.ref===artifact.ref && !row.managedProjectFile)));
  await assert.rejects(wrongClient.readProjectArtifact({sessionId,target}));

  const activeBinding=cold.hostEnv(copyWorkspace).SONETTO_FUSED_PROJECT;
  await rename(activeBinding,activeBinding+'.unavailable');
  try { await assert.rejects(client.readProjectArtifact({sessionId,target})); }
  finally { await rename(activeBinding+'.unavailable',activeBinding); }

  // The authenticated worker registers a new copy on the same installation. Live G still holds its old launch marker.
  const nextAffinity=hash(JSON.stringify([hostname(),actualWorkerRoot,otherWorkspace]));
  const next=await createCopyPublisher(descriptorPath,{workspace:otherWorkspace,project,affinity:nextAffinity},machine);
  const nextWorker=randomUUID();
  const claim=()=>call('POST','/v1/harness/Vertin/claim',{project,worker:nextWorker,affinity:nextAffinity,workerCopy:next.request()},
    {authorization:'Bearer '+workerToken});
  const offered=await claim();
  assert.equal(offered.status,200,JSON.stringify(offered));
  await next.observe(offered.body);
  const confirmed=await claim();
  assert.notEqual(confirmed.body.workerCopyDescriptor.enrollmentId,descriptor.enrollmentId);
  await assert.rejects(client.readProjectArtifact({sessionId,target}));
  await assert.rejects(cold.prepareWorkerCopy(),/worker_copy_unconfirmed/);
  assert.equal(cold.hostEnv(copyWorkspace).SONETTO_INSTALLED_WORKER_COPY,undefined);
  assert.equal(writes.length,writeCount,'artifact projection and reads result in no H writes');
  assert.equal(await readFile(original,'utf8'),text);
  mark('wrong copy, missing binding and replaced enrollment refused');
}
