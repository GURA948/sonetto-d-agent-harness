// Runs in a temporary checkout-backed Host process for project-bound-stdio.test.mjs.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const [checkout, appServer, binding, forkParent, existingFork] = process.argv.slice(2);
const source = path => pathToFileURL(join(checkout,path)).href;
const { createCommandEnvelope } = await import(source('packages/ui/src/v4/commandFactory.ts'));
const { createZCodeAgentService } = await import(source('packages/services/src/zcode-agent/zcodeAgentService.ts'));
const { TaskIndexRepo } = await import(source('packages/services/src/session/taskIndexRepo.ts'));
const { createZCodeTaskIndexSyncer } = await import(source('packages/services/src/zcode-agent/zcodeTaskIndexSyncer.ts'));
const { workspace,session } = JSON.parse(await readFile(binding,'utf8'));
const openService = () => createZCodeAgentService({
  externalManagedWorkspace: path => path === workspace,
  prepareSessionCreation: async () => { throw Error('unexpected local reservation'); },
  commandResolver: () => ({
    command: process.execPath, args: [appServer],
    env: { SONETTO_FUSED_STDIO: '1', SONETTO_FUSED_PROJECT: binding },
  }),
});
const directory = await mkdtemp(join(tmpdir(),'sonetto-real-sidebar-'));
const root = 'sess_' + session;
let service, repo, syncer, projectRepo;
async function start(name) {
  service = openService();
  repo = new TaskIndexRepo(undefined, 'local', join(directory,name+'.sqlite'));
  projectRepo = await repo.getProjectRepository();
  // Subscribe before runtime startup, as the desktop Host does, so the syncer observes its generation.
  syncer = createZCodeTaskIndexSyncer({agentService:service,taskIndexRepo:repo});
  syncer.ensureWorkspaceSubscription({workspacePath:workspace});
  await service.listSessions({workspacePath:workspace});
}
async function stop() {
  syncer?.disposeAll();
  await service?.disposeAllAndWait();
  repo?.close();
}
async function waitForTask(id) {
  const deadline=Date.now()+8000;
  let tasks;
  do {
    tasks=projectRepo.readTree({includeDeleted:true,includeDeletedTasks:true}).tasks;
    const task=tasks.find(row=>row.taskId===id && row.workspacePath===workspace);
    if(task) return task;
    await delay(60);
  } while(Date.now()<deadline);
  throw Error('Sidebar did not ingest H task '+id+'; actual IDs '+JSON.stringify(tasks.map(row=>row.taskId)));
}
await start('first');
try {
  await waitForTask(root);
  if(existingFork) {
    assert.equal((await waitForTask(existingFork)).forkedFromTaskId,forkParent);
    const frame=Promise.withResolvers();
    const listener=service.onDynamicConversationFrame({workspacePath:workspace})(wire=>{
      if(wire.topic==='conversation/'+forkParent && wire.frame?.payload.kind==='snapshot') frame.resolve(wire.frame.payload.snapshot);
    });
    const subscription=await service.subscribeConversationV4({workspacePath:workspace,sessionId:forkParent});
    const view=await Promise.race([frame.promise,delay(5000).then(()=>{throw Error('fork source snapshot unavailable');})]);
    listener.dispose();
    await service.unsubscribeConversationV4({workspacePath:workspace,subscriptionId:subscription.ack.subscriptionId});
    const row=view.rows.window.find(item=>item.kind==='assistantText' && item.actions?.canFork);
    assert.ok(row);
    const envelope=createCommandEnvelope({type:'forkAssistant',sessionId:forkParent,
      baseRevision:view.revision,baseLogEpoch:view.logEpoch,payload:{target:{rowId:row.rowId,entityId:row.entityId}}});
    const ack=await service.sendConversationCommandV4({workspacePath:workspace,envelope});
    assert.equal(ack.status,'accepted');
    assert.equal(ack.result.type,'forkAssistant');
    assert.equal((await waitForTask(ack.result.sessionId)).forkedFromTaskId,forkParent);
  }
  const envelope = createCommandEnvelope({ type: 'createSession', sessionId: null,
    payload: { workspaceId: workspace, config: { mode: 'build', planEnabled: false, followupMode: 'queue' } } });
  const target = envelope.payload.sessionId;
  const send = envelope => service.sendConversationCommandV4({ workspacePath: workspace, envelope });
  const created = await send(envelope);
  assert.equal(created.result?.sessionId,target);
  assert.equal(projectRepo.readTree().tasks.some(row=>row.taskId===target),false);
  const sent = await send(createCommandEnvelope({ type:'sendText', sessionId:target,
    payload:{text:'From the native Host',mode:'build',planEnabled:false} }));
  assert.equal(sent.status,'accepted');
  const rows = await service.listSessions({ workspacePath:workspace, sessionIds:[target] });
  assert.deepEqual(rows.map(row=>row.sessionId),[target]);
  assert.equal((await waitForTask(target)).title,'From the native Host');
  await stop();
  await start('cold');
  const rootRow=await waitForTask(root);
  const selected=await waitForTask(target);
  assert.equal(selected.title,'From the native Host');
  if(existingFork) assert.equal((await waitForTask(existingFork)).forkedFromTaskId,forkParent);
  for (const row of [rootRow,selected]) {
    const result=await service.subscribeConversationV4({workspacePath:row.workspacePath,sessionId:row.taskId});
    assert.ok(result.ack.subscriptionId);
    await service.unsubscribeConversationV4({workspacePath:row.workspacePath,subscriptionId:result.ack.subscriptionId});
  }
} finally {
  await stop();
  await rm(directory,{recursive:true,force:true});
}
