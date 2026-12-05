import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { ProjectHarnessChat } from '../dist/project-harness-chat.js';
import { ConversationService } from '../dist/conversation.js';
import { createLogger } from '../dist/logger.js';
import { apiHandler } from '../dist/server.js';
import { fixture, request } from './helpers.mjs';

test('assistant main and manual sides persist separately, exchange scoped messages and can run side by side', async t => {
  const { config, store, cleanup } = await fixture(t);
  const env = { MUSE_HARNESS_PROJECT:'Assigned project', MUSE_HARNESS_SECRETARIES:'1',
    MUSE_HARNESS_SONETTO_TOKEN:randomUUID(), MUSE_HARNESS_VERTIN_TOKEN:randomUUID() };
  const conversation = new ConversationService(store, { close:async () => {} }, createLogger([],()=>{}));
  cleanup(() => conversation.close());
  function server() {
    const before = Object.fromEntries(Object.keys(env).map(key=>[key,process.env[key]]));
    Object.assign(process.env,env);
    try { return apiHandler(config,conversation); }
    finally {
      for (const [key,value] of Object.entries(before)) {
        if (value===undefined) delete process.env[key];
        else process.env[key]=value;
      }
    }
  }
  let api = server();
  const call = (method,path,data,headers)=>request(api,method,path,data,headers);
  const root = (await call('GET','/v1/sessions')).body.sessions.find(row=>row.roleChat?.role==='Sonetto').id;
  const vertin = (await call('GET','/v1/sessions')).body.sessions.find(row=>row.roleChat?.role==='Vertin').id;
  const requestId = randomUUID();
  const createSide = (role,title,id=randomUUID())=>call('POST','/v1/harness/assistant-sessions',{role,title,requestId:id});
  const created = await createSide('Sonetto','Independent side',requestId);
  assert.equal(created.status,201);
  const side = created.body.id;
  assert.deepEqual(created.body.roleChat,{role:'Sonetto',kind:'side',mainSessionId:root});
  assert.equal((await createSide('Sonetto','Independent side',requestId)).body.id,side);
  assert.equal((await createSide('Sonetto','A different side',requestId)).status,409);
  const other = (await createSide('Vertin','Other assistant')).body.id;
  assert.notEqual(other,side);

  const auth = {authorization:'Bearer '+env.MUSE_HARNESS_SONETTO_TOKEN};
  const send = (session,message)=>call('POST','/v1/sessions/'+session+'/messages',{message,requestId:randomUUID()});
  const claim = worker => call('POST','/v1/harness/Sonetto/claim',{project:'@secretaries',worker},auth).then(result=>result.body.job);
  const callAction = (worker,turn,operation,payload,id=randomUUID())=>call('POST','/v1/harness/Sonetto/'+turn+'/action',
    {worker,id,operation,payload},auth);
  const primary = (await send(root,'Original user chat')).body;
  const detail = (await send(side,'Private side chat marker')).body;
  const workerA = randomUUID(), workerB = randomUUID(), workerC = randomUUID();
  assert.equal((await claim(workerA)).context.session,root);
  assert.equal((await claim(workerB)).context.session,side);
  assert.equal((await claim(workerC)),null);

  const list = await callAction(workerA,primary.id,'listAssistantChats',{});
  assert.deepEqual(list.body.sessions.map(row=>row.id),[side]);
  const read = await callAction(workerA,primary.id,'readAssistantChat',{sessionId:side});
  assert.equal(read.body.turns[0].message,'Private side chat marker');
  assert.equal((await callAction(workerA,primary.id,'readAssistantChat',{sessionId:other})).status,404);
  assert.equal((await callAction(workerB,detail.id,'readAssistantChat',{sessionId:root})).body.turns[0].message,'Original user chat');
  const messageId = randomUUID();
  const deliver = () => callAction(workerB,detail.id,'messageAssistantChat',{sessionId:root,message:'Side result for the main assistant'},messageId);
  const notice = await deliver();
  assert.equal(notice.body.accepted,true);
  assert.equal((await deliver()).body.turnId,notice.body.turnId);
  await callAction(workerA,primary.id,'messageAssistantChat',{sessionId:side,message:'Reply in the source side'});
  assert.equal((await claim(workerC)),null,'A second worker cannot open the same native chat while the first holds it');
  await call('POST','/v1/harness/Sonetto/'+primary.id,{worker:workerA,seq:1,kind:'completed',text:'Original chat reply'},auth);

  // Reconstruct the HTTP coordinator against the same persistent tables.
  api = server();
  const restored = (await call('GET','/v1/sync?sessionId='+side+'&limit=10')).body;
  assert.equal(restored.session.roleChat.mainSessionId,root);
  const next = await claim(workerC);
  assert.equal(next.id,notice.body.turnId);
  assert.deepEqual(next.assistantNote,{sourceTurn:detail.id,sourceSession:side});
  assert.equal(next.context.previousJob,primary.id);
  assert.equal((await callAction(workerC,next.id,'messageAssistantChat',{sessionId:side,message:'Automatic echo'})).status,409);
  assert.equal((await call('GET','/v1/turns/'+next.id)).body.assistantMessage.sourceSession,side);
  assert.notEqual(vertin,root);
});

test('both assistant views retain the same gura session when project work is forwarded', async t => {
  const {store}=await fixture(t);
  const project='Assigned project';
  const env={MUSE_HARNESS_PROJECT:project,MUSE_HARNESS_SECRETARIES:'1',MUSE_HARNESS_SONETTO_TOKEN:randomUUID(),
    MUSE_HARNESS_VERTIN_TOKEN:randomUUID()};
  const chat=ProjectHarnessChat.configured(store,env);
  const {sessions}=chat.ensureProject(project);
  const original=chat.send(sessions.Sonetto,'First assignment');
  const worker=randomUUID();
  assert.equal(chat.claim('Sonetto',project,worker).job.id,original.id);
  const owner=chat.projectControl(sessions.Sonetto).gura;
  assert.deepEqual(owner,{role:'gura',sessionId:sessions.Sonetto});
  const second=chat.send(sessions.Vertin,'A follow-up from the other assistant');
  const restarted=ProjectHarnessChat.configured(store,env);
  assert.deepEqual(restarted.projectControl(sessions.Vertin).gura,owner);
  restarted.update('Sonetto',original.id,{worker,seq:1,kind:'completed',text:'First assignment completed'});
  const job=restarted.claim('Sonetto',project,worker).job;
  assert.equal(job.context.session,owner.sessionId);
  assert.equal(job.context.previousJob,original.id);
  assert.equal(job.instruction,second.message);
});
