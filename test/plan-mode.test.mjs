import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { apply as applyTools } from '../harness/tools.mjs';
import { ConversationService } from '../dist/conversation.js';
import { createLogger } from '../dist/logger.js';
import { ProjectHarnessChat } from '../dist/project-harness-chat.js';
import { startServer } from '../dist/server.js';
import { startService } from '../dist/service-lifecycle.js';
import { fixture } from './helpers.mjs';

const project = 'Plan mode fixture';
const env = {
  MUSE_HARNESS_PROJECT: project,
  MUSE_HARNESS_SONETTO_TOKEN: randomUUID(),
  MUSE_HARNESS_VERTIN_TOKEN: randomUUID(),
};

test('the harness registers ExitPlanMode only for a plan job and records the submitted plan', async () => {
  const registered = [];
  const allowed = [];
  const hooks = new Map();
  const ctx = { tools: { register: (tool) => registered.push(tool), restrict: ({allow}) => allowed.push(allow) },
    on: (event, callback) => hooks.set(event, callback), agents: {}, systemPrompt: { section() {} } };
  applyTools(ctx, { trace: '/tmp/unused-plan-trace', filePath: '/tmp/unused-plan-file', workspace: undefined,
    editable: false, feedback: false, secretary: false, plan: true, maxDepth: 0, role: 'Sonetto' });
  const tool = registered.find(item => item.name === 'ExitPlanMode');
  assert.ok(tool, 'ExitPlanMode must be registered for a planning-only job');
  assert.deepEqual(await tool.execute({ plan: '# Focus Summary\n\n1. Inspect the fixture.\n2. Verify the result.' }),
    { status: 'pending_review', plan: '# Focus Summary\n\n1. Inspect the fixture.\n2. Verify the result.' });
  assert.throws(() => tool.execute({ plan: 'missing heading' }), /markdown plan starting with a # heading/);
  hooks.get('agent/created')({agent:{session:{header:{}},options:{},ctx}});
  assert.deepEqual(allowed,[['read_project_lines','ExitPlanMode']]);

  const other = [];
  applyTools({ tools: { register: (item) => other.push(item), restrict() {} }, on() {}, agents: {}, systemPrompt: { section() {} } },
    { trace: '/tmp/unused-plan-trace', filePath: '/tmp/unused-plan-file', plan: false, maxDepth: 0, role: 'Sonetto' });
  assert.equal(other.some(item => item.name === 'ExitPlanMode'), false);
});

test('a /plan turn keeps the plan tool row and the submitted markdown readable from the same turn', async t => {
  const { store } = await fixture(t);
  const chat = ProjectHarnessChat.configured(store, env);
  const { sessions } = chat.ensureProject(project);
  const turn = chat.send(sessions.Sonetto, '/plan 为 Focus Summary 制定计划', 'plan-request');
  assert.equal(turn.status, 'queued');
  const worker = randomUUID();
  const claimed = chat.claim('Sonetto', project, worker).job;
  assert.equal(claimed.id, turn.id);
  assert.equal(claimed.plan, true);
  assert.equal(claimed.instruction, '为 Focus Summary 制定计划');

  const plan = '# Focus Summary plan\n\n' + '1. Read the fixture and check the delivered bytes.\n'.repeat(60);
  const planId = randomUUID() + '/call-1';
  chat.update('Sonetto', turn.id, { worker, seq: 1, kind: 'activity',
    activity: { kind: 'toolStart', id: planId, name: 'exit_plan_mode', text: JSON.stringify({ plan }) } });
  chat.update('Sonetto', turn.id, { worker, seq: 2, kind: 'activity',
    activity: { kind: 'toolEnd', id: planId, text: JSON.stringify({ status: 'pending_review', plan }) } });

  const detail = chat.chatTurn(store.turn(turn.id));
  assert.equal(detail.plan.plan, plan);
  assert.equal(detail.plan.status, 'planning');
  assert.equal(detail.plan.name, 'ExitPlanMode');
  assert.equal(detail.plan.turnId, turn.id);
  const workbench = chat.workbench(sessions.Sonetto);
  assert.equal(workbench.plans.length, 1);
  assert.equal(workbench.plans[0].plan, plan);
  assert.ok(plan.length > 2400, 'the plan payload crosses the generic activity text bound');
  const row = workbench.turns.find(item => item.id === turn.id).activity.find(item => item.kind === 'tool');
  assert.equal(row.name, 'ExitPlanMode', 'the SDK spelling is presented as the V-facing ExitPlanMode row');
  assert.deepEqual(JSON.parse(row.input), { plan });
  chat.update('Sonetto',turn.id,{worker,seq:3,kind:'completed',text:'计划已出来。'});
  assert.equal(chat.chatTurn(store.turn(turn.id)).plan.status,'pending_review');
});

test('the owner decides a plan once across sessions, and the server queues the approved markdown for implementation', {timeout:60000}, async t => {
  const {config,store,cleanup} = await fixture(t);
  const saved = Object.fromEntries(Object.keys(env).map(key=>[key,process.env[key]]));
  Object.assign(process.env,env);
  cleanup(()=>{
    for (const [key,value] of Object.entries(saved))
      if (value === undefined) delete process.env[key]; else process.env[key]=value;
  });
  const chat = ProjectHarnessChat.configured(store,env);
  const {sessions} = chat.ensureProject(project);
  const conversation = new ConversationService(store,{close:async()=>{},run:()=>{throw Error('unused');}},createLogger());
  const owner = 'o'.repeat(43), worker = randomUUID();
  const service = await startService(async()=>()=>startServer({...config,port:0,pairingToken:owner},conversation));
  cleanup(()=>service.stop());
  async function call(path, data, token=owner) {
    const response=await fetch('http://127.0.0.1:'+service.server.address().port+path,{
      method:data ? 'POST':'GET',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
      ...(data ? {body:JSON.stringify(data)} : {}),
    });
    return {status:response.status,body:await response.json()};
  }
  const workbench = session => '/v1/sessions/'+session+'/workbench';
  const decide = turn => '/v1/turns/'+turn+'/plan/decision';
  const claim = async () => (await call('/v1/harness/Sonetto/claim',{project,worker},env.MUSE_HARNESS_SONETTO_TOKEN)).body.job;
  const plan = '# 实施计划\n\n'+'- 核对说明与回执。\n'.repeat(1850);
  assert.ok(Buffer.byteLength(plan)>32768);
  async function sendPlan(instruction) {
    const turn = chat.send(sessions.Sonetto,'/plan '+instruction);
    assert.equal((await claim()).id,turn.id);
    const path = '/v1/harness/Sonetto/'+turn.id;
    const post = async data => assert.equal((await call(path,{worker,...data},env.MUSE_HARNESS_SONETTO_TOKEN)).status,200);
    const activity = {id:randomUUID()+'/call-1',name:'exit_plan_mode'};
    await post({seq:1,kind:'activity',activity:{...activity,kind:'toolStart',text:JSON.stringify({plan})}});
    await post({seq:2,kind:'activity',activity:{...activity,kind:'toolEnd',text:JSON.stringify({plan,status:'pending_review'})}});
    const complete=()=>post({seq:3,kind:'completed',text:'计划已提交。'});
    return {id:turn.id,complete};
  }

  const original = await sendPlan('核对 Focus Summary');
  const approve = {requestId:randomUUID(),decision:'approve',expectedStatus:'pending_review'};
  assert.deepEqual(await call(decide(original.id),approve,env.MUSE_HARNESS_SONETTO_TOKEN),{status:401,body:{error:'pairing_required'}});
  assert.deepEqual(await call(decide(original.id),approve),{status:409,body:{error:'plan_not_pending'}});
  await original.complete();
  const mirror = (await call(workbench(sessions.Vertin))).body.turns.find(turn=>turn.plan?.turnId===original.id);
  assert.equal(mirror.plan.status,'pending_review');

  const active=chat.send(sessions.Sonetto,'并行的当前回合');
  assert.equal((await claim()).id,active.id);
  const competing={...approve,requestId:randomUUID()};
  const [first,second]=await Promise.all([call(decide(original.id),approve),call(decide(mirror.id),competing)]);
  const accepted=first.status===200 ? first : second;
  const denied=first.status===409 ? first : second;
  assert.deepEqual(denied,{status:409,body:{error:'plan_not_pending'}});
  const key=first.status===200 ? approve.requestId : competing.requestId;
  assert.deepEqual(await call(decide(mirror.id),{...approve,requestId:key}),accepted);
  assert.deepEqual(await call(decide(original.id),{...approve,requestId:key,feedback:'changed'}),
    {status:409,body:{error:'plan_decision_conflict'}});
  assert.equal(accepted.body.plan.status,'approved');
  assert.equal(accepted.body.plan.plan,plan);
  assert.equal((await call('/v1/turns/'+mirror.id)).body.plan.decidedAt,accepted.body.plan.decidedAt);
  for (const session of Object.values(sessions)) {
    const bench=(await call(workbench(session))).body;
    assert.deepEqual(bench.plans,[accepted.body.plan]);
    assert.deepEqual(bench.turns.find(turn=>turn.plan).plan,accepted.body.plan);
  }
  assert.equal((await claim()).id,active.id);
  chat.update('Sonetto',active.id,{worker,seq:1,kind:'completed',text:'做完了。'});
  const followUp=await claim();
  assert.equal(followUp.id,accepted.body.followUpTurnId);
  assert.equal(followUp.plan,undefined);
  assert.deepEqual(followUp.approvedPlan,{plan,instruction:'核对 Focus Summary',feedback:null});
  chat.update('Sonetto',followUp.id,{worker,seq:1,kind:'completed',text:'按计划实施完毕。'});
  assert.equal(await claim(),null);

  store.db.prepare('INSERT INTO turn_annotations(turnId,version,editedAt) VALUES(?,?,?)').run(
    original.id,randomUUID(),Date.now());
  const replay=await call(decide(mirror.id),{...approve,requestId:key});
  assert.equal(replay.status,200);
  assert.equal(replay.body.followUpTurnId,accepted.body.followUpTurnId);
  assert.equal(replay.body.plan.plan,'');
  assert.equal((await call(decide(original.id),{...approve,requestId:randomUUID()})).status,404);

  const rejected=await sendPlan('检查另一个需求');
  await rejected.complete();
  const reject={...approve,requestId:randomUUID(),decision:'reject'};
  assert.deepEqual(await call(decide(rejected.id),reject),{status:400,body:{error:'invalid_plan_decision'}});
  const result=await call(decide(rejected.id),{...reject,feedback:'请补跨端验证。'});
  assert.equal(result.status,200);
  assert.equal(result.body.plan.status,'rejected');
  assert.equal(result.body.plan.feedback,'请补跨端验证。');
  assert.equal(result.body.plan.plan,plan);
  assert.equal(result.body.followUpTurnId,null);
  assert.equal(await claim(),null);

  const damaged=await sendPlan('核对不可读的计划');
  await damaged.complete();
  const damagedApproval=await call(decide(damaged.id),{...approve,requestId:randomUUID()});
  assert.equal(damagedApproval.status,200);
  store.db.prepare("UPDATE harness_activity SET input='[' WHERE job=? AND name='ExitPlanMode'").run(damaged.id);
  assert.equal(await claim(),null);
  assert.equal(store.turn(damagedApproval.body.followUpTurnId).status,'failed');

  const third=await sendPlan('请保留原始需求和完整计划最后一行？');
  await third.complete();
  const approval=await call(decide(third.id),{...approve,requestId:randomUUID(),feedback:'先验证再汇报。'});
  assert.equal(approval.status,200);
  let received;
  const gateway=createServer(async (request,response)=>{
    received=JSON.parse(Buffer.concat(await Array.fromAsync(request)));
    const frame=(delta,finish_reason)=>'data: '+JSON.stringify({id:'approved-plan',object:'chat.completion.chunk',
      created:1,model:'fixture',choices:[{index:0,delta,finish_reason}]})+'\n\n';
    response.writeHead(200,{'content-type':'text/event-stream'});
    response.end(frame({role:'assistant',content:'已按完整计划实施。'},null)+frame({},'stop')+'data: [DONE]\n\n');
  });
  await new Promise(resolve=>gateway.listen(0,'127.0.0.1',resolve));
  cleanup(()=>new Promise(resolve=>gateway.close(resolve)));
  const source=join(config.dataDir,'project.txt');
  await writeFile(source,'Synthetic project');
  const {stdout}=await promisify(execFile)(process.execPath,['harness/chat-worker.mjs','Sonetto',source,'--once'],{
    timeout:45000,env:{...process.env,...env,MUSE_HARNESS_CHAT_URL:'http://127.0.0.1:'+service.server.address().port,
      MUSE_HARNESS_WORKER_TOKEN:env.MUSE_HARNESS_SONETTO_TOKEN,
      MUSE_HARNESS_SESSION_ROOT:join(config.dataDir,'worker-state'),MUSE_HARNESS_PROFILE:'product',
      MUSE_LLM_API_KEY:'fixture',MUSE_LLM_MODEL:'fixture',MUSE_LLM_BASE_URL:'http://127.0.0.1:'+gateway.address().port,
      TMPDIR:config.dataDir,TMP:config.dataDir,TEMP:config.dataDir,
    },
  });
  const outcome=stdout.trim().split('\n').map(line=>JSON.parse(line)).find(line=>line.id===approval.body.followUpTurnId);
  assert.equal(outcome?.status,'completed');
  const instruction=received?.messages.filter(message=>message.role==='user').map(message=>message.content).join('\n');
  assert.ok(instruction?.includes(plan));
  assert.ok(instruction.includes('请保留原始需求和完整计划最后一行？'));
  assert.ok(instruction.includes('先验证再汇报。'));
  assert.ok(!received.tools?.some(tool=>tool.function.name==='exit_plan_mode'));
});

test('independent task plan retains draft intent, original worker and exactly one implementation', async t => {
  const {store}=await fixture(t);
  const chat=ProjectHarnessChat.configured(store,env);
  const root=chat.ensureProject(project).sessions.Vertin;
  const create=randomUUID(), fingerprint='a'.repeat(64);
  const task=chat.createTask(root,create,fingerprint,'1',undefined,true).session;
  assert.equal(chat.workbench(task).draftPlanEnabled,true);
  assert.throws(()=>chat.createTask(root,create,fingerprint),{code:'message_request_conflict'});
  assert.throws(()=>chat.send(task,'/plan'),{code:'invalid_plan_request'});
  assert.throws(()=>chat.send(task,'/dispatch unexpected'),{code:'project_branch_message_unsupported'});
  const request=randomUUID(), turn=chat.send(task,'/plan Check scope!',request);
  assert.equal(chat.send(task,'/plan Check scope!',request).id,turn.id);
  assert.throws(()=>chat.send(task,'Check scope!',request),{code:'message_request_conflict'});
  const worker=randomUUID(),job=chat.claim('Vertin',project,worker).job;
  assert.equal(job.id,turn.id);
  assert.equal(job.plan,true);
  assert.equal(job.instruction,'Check scope!');
  const activity=randomUUID(),plan='# Only this workspace';
  chat.update('Vertin',turn.id,{worker,seq:1,kind:'activity',activity:{kind:'toolStart',id:activity,name:'ExitPlanMode',text:JSON.stringify({plan})}});
  chat.update('Vertin',turn.id,{worker,seq:2,kind:'activity',activity:{kind:'toolEnd',id:activity,text:'ok'}});
  chat.update('Vertin',turn.id,{worker,seq:3,kind:'completed',text:'plan ready'});
  assert.equal(chat.plans(root).length,0);
  const decision={requestId:randomUUID(),expectedStatus:'pending_review',decision:'approve'};
  const busy=chat.send(task,'Other work');
  assert.throws(()=>chat.decidePlan(turn.id,decision),{code:'session_busy'});
  assert.equal(chat.plans(task)[0].status,'pending_review');
  assert.equal(chat.claim('Vertin',project,worker).job.id,busy.id);
  chat.update('Vertin',busy.id,{worker,seq:1,kind:'completed',text:'done'});
  const {followUpTurnId}=chat.decidePlan(turn.id,decision);
  assert.equal(chat.decidePlan(turn.id,decision).followUpTurnId,followUpTurnId);
  assert.throws(()=>chat.decidePlan(turn.id,{...decision,decision:'reject',feedback:'changed'}),{code:'plan_decision_conflict'});
  assert.equal(store.turn(followUpTurnId).sessionId,task);
  assert.equal(chat.claim('Vertin',project,worker).job.approvedPlan.plan,plan);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM harness_jobs WHERE mirror IS NOT NULL').get().n,0);
});
