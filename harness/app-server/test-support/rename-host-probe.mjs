import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {existsSync,writeFileSync} from 'node:fs';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createInterface} from 'node:readline';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as delay} from 'node:timers/promises';

const lostTitle='Title with lost stdio ACK', unknownTitle='Title without a submitted request';
if (process.argv[2]==='--stdio-loss') {
  const [server,marks]=process.argv.slice(3);
  const child=spawn(process.execPath,[server],{stdio:['pipe','pipe','inherit']});
  let omitReply;
  const close=()=>{child.stdin.end();child.kill();};
  createInterface({input:process.stdin}).on('line',line=>{
    const request=JSON.parse(line), title=request.params?.payload?.title;
    if (request.method==='v4/command' && [lostTitle,unknownTitle].includes(title) && !existsSync(join(marks,title))) {
      writeFileSync(join(marks,title),'one transport loss');
      if (title===unknownTitle) {close();return;}
      omitReply=request.id;
    }
    child.stdin.write(line+'\n');
  }).on('close',()=>child.stdin.end());
  createInterface({input:child.stdout}).on('line',line=>{
    if (omitReply!==undefined && JSON.parse(line).id===omitReply) {close();return;}
    process.stdout.write(line+'\n');
  });
  child.once('exit',()=>process.exit(0));
  await new Promise(()=>{});
}

const [checkout, appServer, binding, target]=process.argv.slice(2);
const source=name=>import(pathToFileURL(join(checkout,name)).href);
const {createZCodeAgentService}=await source('packages/services/src/zcode-agent/zcodeAgentService.ts');
const {createZCodeTaskIndexSyncer}=await source('packages/services/src/zcode-agent/zcodeTaskIndexSyncer.ts');
const {createZCodeTaskServiceAdapter}=await source('packages/services/src/zcode-agent/zcodeTaskServiceAdapter.ts');
const {TaskIndexRepo}=await source('packages/services/src/session/taskIndexRepo.ts');
const {createWindowHostControllerRuntime}=await source('packages/desktop/src/host/windowHostControllerService.ts');
const {workspace,origin,project,session,pairingToken}=JSON.parse(await readFile(binding,'utf8'));
const data=await mkdtemp(join(tmpdir(),'rename-host-'));
const {build}=createRequire(join(checkout,'package.json'))('esbuild');
const {chromium}=createRequire(join(checkout,'packages/desktop/package.json'))('playwright-core');
const bundle=await build({stdin:{contents:`
  import React from 'react';
  import {createRoot} from 'react-dom/client';
  import {ZCodeIntlProvider} from '@/i18n/IntlProvider';
  import {TooltipProvider} from '@/components/ui/tooltip';
  import {ServiceProvider} from '@/hooks/useServices';
  import {PlatformProvider} from '@/hooks/usePlatform';
  import {TabStoreProvider} from '@/store/TabStoreProvider';
  import {ProjectTaskRow} from '@/project-sidebar/ProjectTaskRows';
  import {TaskGroupedView} from '@/project-sidebar/TaskGroupedView';
  import {ProjectDirectoryProvider} from '@/project-sidebar/ProjectDirectoryProvider';
  import {WorkspaceHeaderTitleSection} from '@/WorkspaceHeaderSections';
  const listener=()=>()=>({ dispose(){} });
  const bridge=async (fn,arg)=>{
    const result=await fn(arg);
    if(result.error) throw Object.assign(new Error('Rename refused'),{code:result.error});
    return result.value;
  };
  const fallback=new Proxy({}, {get(_target,key){
    if(typeof key==='string' && key.startsWith('onDynamic')) return listener;
    return typeof key==='string' && key.startsWith('on') ? listener() : async()=>null;
  }});
  const services=new Proxy({
    zcodeTaskService:new Proxy({renameTask:arg=>bridge(window.renameTask,arg),getTaskMeta:async()=>window.task,
      listTaskList:async()=>({items:[]}),onDynamicWorkspaceTaskListChanged:listener},
      {get(target,key){return target[key]??fallback[key];}}),
    windowControllerService:new Proxy({mutateTask:arg=>bridge(window.mutateTask,arg),listTasks:async()=>({items:[]}),
      onDynamicControllerFrame:listener,subscribeControllerV4:async()=>({ack:{subscriptionId:'test-rows'}}),
      unsubscribeControllerV4:async()=>{},resyncControllerV4:async()=>{}},
      {get(target,key){return target[key]??fallback[key];}}),
    settingService:{get:async()=>({}),onChanged:listener()},
    windowProjectDirectory:null,remoteProjectService:null,taskGroupService:null,
    projectService:{readTree:async()=>({projects:[],tasks:[]})},
    broadcastService:{onMessage:listener()},
  }, {get(target,key){return key in target?target[key]:fallback;}});
  const platform={syncWindowUnreadCount(){}};
  const scrollRef={current:null};
  const root=createRoot(document.getElementById('root'));
  window.show=(task,entry)=>{
    window.task=task;
    root.render(<PlatformProvider platform={platform}><ServiceProvider services={services}><TabStoreProvider>
      <ZCodeIntlProvider initialLocale="zh-CN"><TooltipProvider>
        {entry==='sidebar'?<ProjectTaskRow task={{...task,pinned:false,archived:false}} onSelect={()=>{}}
          refresh={async()=>{}} variant="default" showFiles={false}/>:
         entry==='grouped'?<ProjectDirectoryProvider><TaskGroupedView tasks={[{...task,hostId:'local',pinned:false,archived:false}]}
          workspacePath={task.workspacePath} onSelect={()=>{}} onCreate={()=>{}} refresh={async()=>{}}
          scrollRef={scrollRef} toolbarTarget={null} stickyTarget={null}/></ProjectDirectoryProvider>:
          <WorkspaceHeaderTitleSection workspaceAbsPath={task.workspacePath} projectName="Paired project"
            activeTaskTitle={task.title} activeTaskId={task.taskId} activeSessionId={task.taskId}
            activeTaskProvider={task.provider} resolvedActiveTaskMeta={task} gitSummary={{isRepository:false}}
            workspaceHeaderState={{selectedProvider:task.provider}} onRefreshGit={()=>{}} selectedEditor={null}/>}
      </TooltipProvider></ZCodeIntlProvider>
    </TabStoreProvider></ServiceProvider></PlatformProvider>);
  };
  `,resolveDir:checkout,loader:'tsx'},absWorkingDir:checkout,tsconfig:join(checkout,'packages/ui/tsconfig.json'),
  jsx:'automatic',bundle:true,write:false,format:'iife',platform:'browser',alias:{'@':join(checkout,'packages/ui/src')},
  define:{'process.env.NODE_ENV':'"production"','import.meta.env':'{}'},
  loader:{'.css':'empty','.svg':'dataurl','.png':'dataurl','.ttf':'empty','.woff2':'empty'},
  plugins:[{name:'vite-url',setup(builder){builder.onResolve({filter:/\?url$/},args=>({path:args.path,namespace:'asset-url'}));
    builder.onLoad({filter:/.*/,namespace:'asset-url'},()=>({contents:'export default "data:application/octet-stream,";'}));}}],
  logLevel:'silent'});
let archivePort;
const agent=createZCodeAgentService({
  externalManagedWorkspace:path=>path===workspace,
  registerManagedArchivePort:port=>{archivePort=port;},
  commandResolver:()=>({command:process.execPath,args:[process.argv[1],'--stdio-loss',appServer,data],
    env:{SONETTO_FUSED_STDIO:'1',SONETTO_FUSED_PROJECT:binding}}),
});
const repo=new TaskIndexRepo(undefined,'local',join(data,'tasks.sqlite'));
const syncer=createZCodeTaskIndexSyncer({agentService:agent,taskIndexRepo:repo,ownsManagedTitles:target=>target.workspacePath===workspace});
const service=createZCodeTaskServiceAdapter({zcodeAgentService:agent,taskIndexSyncer:syncer,taskIndexRepo:repo,managedArchive:archivePort});
const controller=createWindowHostControllerRuntime({createId:randomUUID,readHostTaskList:args=>service.listTaskList(args),
  resolveSource:scope=>scope.workspacePath===workspace?{taskService:service,scope:{kind:'local',workspacePath:workspace},sourceAvailability:'online'}:null});
const task={workspacePath:workspace,taskId:target};
const readTask=()=>service.getTaskMeta(task);
const headers={authorization:'Bearer '+pairingToken,'content-type':'application/json'};
const path='/v1/sessions/'+session+'/workbench/tasks';
const view=async()=> {
  const response=await fetch(origin+path+'?project='+encodeURIComponent(project)+'&view=index',{headers});
  return (await response.json()).index.find(row=>'sess_'+row.id===target);
};
const externalRename=async title=>{
  const row=await view();
  const response=await fetch(origin+path+'/rename/'+row.id+'/'+randomUUID()+'?project='+encodeURIComponent(project),
    {method:'POST',headers,body:JSON.stringify({title,version:1,expectedTitleVersion:row.titleVersion})});
  assert.equal(response.status,200,await response.text());
};
async function mirrored(version) {
  for (let i=0;i<70;i++) {
    const row=await readTask();
    if (row?.managedTitleVersion===version) return row;
    await delay(70);
  }
  assert.fail('Current title and version did not arrive on the native task index');
}
async function stockRename() {
  const stockRepo=new TaskIndexRepo(undefined,'local',join(data,'stock.sqlite'));
  let title='Local original';
  const stockAgent={
    async sendConversationCommandV4({envelope}) {
      assert.equal(envelope.type,'renameSession');
      assert.deepEqual(envelope.payload,{title:'Local renamed'});
      title=envelope.payload.title;
      return {commandId:envelope.commandId,status:'accepted',revisionAtDecision:1};
    },
    async reconcileSessionsIndexV4({sessionIds}) {
      return {sessions:sessionIds.map(sessionId=>({sessionId,exists:true,deleted:false,title,
        createdAt:1,updatedAt:1,titleSource:'custom'}))};
    },
  };
  const stockIndex=createZCodeTaskIndexSyncer({agentService:stockAgent,taskIndexRepo:stockRepo});
  const stock=createZCodeTaskServiceAdapter({zcodeAgentService:stockAgent,taskIndexSyncer:stockIndex,taskIndexRepo:stockRepo});
  try {
    const saved=await stock.renameTask({workspacePath:workspace,taskId:target,title:'Local renamed'});
    assert.equal(saved.title,'Local renamed');
    assert.equal(saved.managedTitleVersion,undefined);
    await assert.rejects(stock.renameTask({workspacePath:workspace,taskId:target,title:'Wrong route',expectedTitleVersion:'a'.repeat(64)}),
      {code:'project_session_rename_unavailable'});
  } finally {stockIndex.disposeAll();stockRepo.close();}
  console.log('Verified managed rename preserves the stock title-only Host command and facts');
}
try {
  await stockRename();
  const subscription=await agent.subscribeConversationV4({workspacePath:workspace,sessionId:target});
  syncer.ensureWorkspaceSubscription({workspacePath:workspace});
  const first=await view();
  await mirrored(first.titleVersion);
  const sqlite=new DatabaseSync(join(data,'tasks.sqlite'));
  try {
    sqlite.prepare("UPDATE tasks SET title='False local title',cli_title='False local title',cli_title_source='custom',title_overridden=1,handoff_pending=handoff_pending|2 WHERE task_id=?").run(target);
    await externalRename('Authoritative title after stale local cache');
    const current=await view();
    assert.equal((await mirrored(current.titleVersion)).title,current.title);
    assert.equal(sqlite.prepare('SELECT handoff_pending FROM tasks WHERE task_id=?').get(target).handoff_pending&2,0);
  } finally {sqlite.close();}
  const browser=await chromium.launch({executablePath:process.env.SONETTO_TEST_CHROMIUM,headless:true,args:['--no-sandbox','--disable-background-networking']});
  try {
    const page=await browser.newPage({offline:true});
    page.setDefaultTimeout(6000);
    const calls=[], errors=[];
    page.on('pageerror',error=>errors.push(error.message));
    const run=async (fn,args,version)=>{
      calls.push(version);
      try { return {value:await fn(args)}; }
      catch(error) { return {error:error.code??error.message}; }
    };
    await page.exposeFunction('renameTask',args=>run(value=>service.renameTask(value),args,args.expectedTitleVersion));
    await page.exposeFunction('mutateTask',args=>run(value=>controller.service.mutateTask(value),args,args.mutation.expectedTitleVersion));
    await page.setContent('<main id="root"></main>');
    await page.addScriptTag({content:bundle.outputFiles[0].text});
    const show=(row,entry)=>page.evaluate(({row,entry})=>window.show(row,entry),{row,entry});
    const open=async entry=>{
      if(entry!=='header') {
        await page.getByTestId('task-item-'+target).dblclick();
      } else {
        await page.getByTestId('workspace-more-button').click();
        await page.getByText('重命名任务',{exact:true}).click();
      }
      await page.getByRole('dialog').waitFor();
      return page.getByRole('dialog').getByRole('textbox');
    };
    for(const entry of ['sidebar','header','grouped']){
      const row=await mirrored((await view()).titleVersion);
      await show(row,entry);
      const input=await open(entry).catch(error=>{throw Error(String(error)+' '+errors.join(' | '));});
      assert.equal(await input.inputValue(),row.title);
      const desired='New draft from '+entry;
      await input.fill(desired);
      await externalRename('Temporary title for '+entry);
      await externalRename(row.title);
      const newer=await mirrored((await view()).titleVersion);
      assert.notEqual(newer.managedTitleVersion,row.managedTitleVersion);
      assert.equal(newer.title,row.title);
      await show(newer,entry);
      await input.press('Enter');
      await page.getByText('标题已变化。请重新打开重命名以核对当前标题。',{exact:true}).last().waitFor();
      assert.equal(await input.inputValue(),desired);
      assert.equal(calls.at(-1),row.managedTitleVersion);
      assert.equal((await view()).title,row.title);
      assert.equal(await page.getByRole('dialog').getByRole('button',{name:'确认'}).isDisabled(),true);
      await page.getByRole('dialog').getByRole('button',{name:'取消'}).click();
      const fresh=await open(entry);
      await fresh.fill(desired);
      await fresh.press('Enter');
      await page.getByRole('dialog').waitFor({state:'hidden'});
      assert.equal(calls.at(-1),newer.managedTitleVersion);
      assert.equal((await view()).title,desired);
      console.log('Verified managed rename with stale ABA refusal and fresh write through '+entry);
    }
    assert.equal(calls.length,6);
  } finally { await browser.close(); }
  const shown=await mirrored((await view()).titleVersion);
  const recovered=await service.renameTask({...task,title:lostTitle,expectedTitleVersion:shown.managedTitleVersion});
  assert.equal(recovered.title,lostTitle);
  assert.equal((await view()).title,lostTitle);
  await assert.rejects(service.renameTask({...task,title:unknownTitle,expectedTitleVersion:recovered.managedTitleVersion}),
    {code:'project_session_rename_unconfirmed'});
  assert.equal((await view()).title,lostTitle);
  console.log('Verified managed rename recovery after actual stdio loss and no resend for an unknown receipt');
  await agent.unsubscribeConversationV4({workspacePath:workspace,subscriptionId:subscription.ack.subscriptionId});
} finally {
  controller.dispose();syncer.disposeAll();await service.disposeAllAndWait();repo.close();
  await rm(data,{recursive:true,force:true});
}
