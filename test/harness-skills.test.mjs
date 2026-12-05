import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { ConversationService } from '../dist/conversation.js';
import { createLogger } from '../dist/logger.js';
import { ProjectHarnessChat } from '../dist/project-harness-chat.js';
import { SyncService } from '../dist/sync.js';
import { fixture } from './helpers.mjs';

const draft = { name:'review-checklist', description:'Reproduce an accepted result',
  content:'A_ONLY_APPROVED_BODY', evidence:'The tool verified the selected file.' };

function context(store) {
  const project='Skill project', env={
    MUSE_HARNESS_PROJECT:project,MUSE_HARNESS_SECRETARIES:'1',
    MUSE_HARNESS_SONETTO_TOKEN:randomUUID(),MUSE_HARNESS_VERTIN_TOKEN:randomUUID(),
  };
  const open=()=>ProjectHarnessChat.configured(store,env);
  const chat=open();
  const assistant=chat.ensureProject('@secretaries').sessions;
  const work=chat.ensureProject(project).sessions;
  function prove(coordinator, role, lane, task) {
    const worker=randomUUID();
    assert.equal(coordinator.claim(role,lane,worker).job.id,task.id);
    coordinator.update(role,task.id,{worker,seq:1,kind:'activity',activity:{kind:'toolStart',id:'read-1',name:'read_project_lines',text:'Check a real source'}});
    coordinator.update(role,task.id,{worker,seq:2,kind:'activity',activity:{kind:'toolEnd',id:'read-1',text:'Confirmed',failed:false}});
    const action=(operation,payload,id=randomUUID())=>coordinator.projectAction(role,task.id,{worker,id,operation,payload});
    return { worker, action, finish:()=>coordinator.update(role,task.id,{worker,seq:3,kind:'completed',text:'Actual result'}) };
  }
  return { open, chat, assistant, work, project, prove };
}

test('assistant Skill review is nonblocking, role-scoped, versioned and reversible', async t=>{
  const {store}=await fixture(t);
  const {chat,open,assistant,prove}=context(store);
  const first=chat.send(assistant.Sonetto,'Verify a workflow and submit a Skill');
  let worker=prove(chat,'Sonetto','@secretaries',first);
  const request=randomUUID();
  assert.throws(()=>worker.action('proposeHarnessSkill',{...draft,scope:['shared']}),/invalid_skill_candidate/);
  const review=worker.action('proposeHarnessSkill',draft,request);
  assert.deepEqual(worker.action('proposeHarnessSkill',draft,request),review);
  assert.equal(chat.skillApproval(review.id,assistant.Sonetto,first.id).presentation,'nonblocking');
  assert.equal(chat.pendingSkillApprovals()[0].evidence.activityId,'read-1');
  const conversations=new ConversationService(store,{close:async()=>{}},createLogger([],()=>{}));
  const sync=new SyncService(store,conversations);
  assert.deepEqual(sync.read(assistant.Sonetto,null,10,chat).pendingApprovals.map(x=>x.id),[review.id]);
  assert.deepEqual(sync.read(assistant.Vertin,null,10,chat).pendingApprovals,[]);
  assert.deepEqual(chat.claim('Sonetto','@secretaries',worker.worker).job.skillCatalog,[]);
  const decide=(coordinator,target,decision,extras={})=>coordinator.decideSkill(target.id,
    {sessionId:assistant.Sonetto,version:target.version,decision,...extras});
  assert.throws(()=>chat.decideSkill(review.id,{sessionId:assistant.Vertin,version:review.version,decision:'approve'}),/approval_not_found/);
  assert.equal(decide(chat,review,'hold').status,'held');
  worker.finish();
  let recovered=open();
  const second=recovered.send(assistant.Sonetto,'Continue ordinary chat while approval is outstanding');
  worker=prove(recovered,'Sonetto','@secretaries',second);
  assert.equal(recovered.pendingSkillApprovals().map(x=>x.id).join(),review.id);
  assert.equal(decide(recovered,review,'approve').status,'approved');
  assert.equal(worker.action('readHarnessSkill',{name:draft.name,version:review.version}).content,draft.content);
  worker.finish();

  const revise=recovered.send(assistant.Sonetto,'Check this improved procedure in practice');
  worker=prove(recovered,'Sonetto','@secretaries',revise);
  const versionTwo={...draft,content:'B_NEW_CANDIDATE_NOT_YET_APPROVED'};
  const replacement=worker.action('proposeHarnessSkill',versionTwo);
  assert.equal(decide(recovered,replacement,'revise',{feedback:'Include the rollback step'}).status,'changes_requested');
  assert.equal(recovered.claim('Sonetto','@secretaries',worker.worker).job.skillReviews[0].feedback,'Include the rollback step');
  assert.equal(worker.action('readHarnessSkill',{name:draft.name,version:review.version}).content,draft.content);
  const amended=worker.action('proposeHarnessSkill',{...draft,content:'C_WITH_ROLLBACK'});
  assert.equal(amended.id,replacement.id);
  assert.notEqual(amended.version,replacement.version);
  assert.throws(()=>decide(recovered,replacement,'approve'),/approval_stale/);
  assert.equal(decide(recovered,amended,'approve').status,'approved');
  assert.throws(()=>worker.action('readHarnessSkill',{name:draft.name,version:review.version}),/skill_unavailable/);
  assert.equal(decide(recovered,review,'restore',{activeVersion:amended.version}).status,'approved');
  assert.equal(worker.action('readHarnessSkill',{name:draft.name,version:review.version}).content,draft.content);
  worker.finish();

  const other=recovered.send(assistant.Vertin,'Open the other assistant’s catalog');
  const peer=prove(recovered,'Vertin','@secretaries',other);
  assert.deepEqual(recovered.claim('Vertin','@secretaries',peer.worker).job.skillCatalog,[]);
  assert.throws(()=>peer.action('readHarnessSkill',{name:draft.name,version:review.version}),/skill_unavailable/);
});

test('development Skill approvals wait for actual project delivery',async t=>{
  const {store}=await fixture(t);
  const {chat,open,work,project,prove}=context(store);
  const main=chat.send(work.Sonetto,'Project with real dependency');
  const worker=prove(chat,'Sonetto',project,main);
  const peer=worker.action('delegatePeer',{instruction:'Test the change on the other executor'});
  worker.action('registerDelivery',{jobs:[peer.turnId],summary:'Verified change'});
  const candidate=worker.action('proposeHarnessSkill',{...draft,scope:'project'});
  assert.equal(chat.skillApproval(candidate.id),undefined);
  worker.finish();
  let recovered=open();
  assert.equal(recovered.skillApproval(candidate.id),undefined);
  const workerPeer=randomUUID();
  const assigned=recovered.claim('Vertin',project,workerPeer).job;
  assert.equal(assigned.id,peer.turnId);
  recovered.update('Vertin',assigned.id,{worker:workerPeer,seq:1,kind:'completed',text:'Actual check passed'});
  const approval=recovered.skillApproval(candidate.id,work.Sonetto,main.id);
  assert.equal(approval.status,'pending');
  assert.equal(approval.project,project);
  assert.equal(approval.author,'gura');
});
