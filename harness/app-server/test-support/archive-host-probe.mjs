// Run inside the isolated Native checkout with its own two SQLite profiles.
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {createRequire} from 'node:module';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';

const [checkout,appServer,binding,target]=process.argv.slice(2);
const source=path=>import(pathToFileURL(join(checkout,path)));
const {createZCodeAgentService}=await source('packages/services/src/zcode-agent/zcodeAgentService.ts');
const {TaskIndexRepo}=await source('packages/services/src/session/taskIndexRepo.ts');
const {createZCodeTaskIndexSyncer}=await source('packages/services/src/zcode-agent/zcodeTaskIndexSyncer.ts');
const {createZCodeTaskServiceAdapter}=await source('packages/services/src/zcode-agent/zcodeTaskServiceAdapter.ts');
const {createWindowHostControllerRuntime}=await source('packages/desktop/src/host/windowHostControllerService.ts');
const {createProjectService}=await source('packages/services/src/project/index.ts');
const {buildArchiveGroups}=await source('packages/ui/src/project-sidebar/archive-view.ts');
const {mutateProjectTask}=await source('packages/ui/src/project-sidebar/task-mutation.ts');
const {workspace}=JSON.parse(await readFile(binding,'utf8'));
const directory=await mkdtemp(join(tmpdir(),'archive-host-'));
async function clickRestore(group,run) {
  const {build}=createRequire(join(checkout,'package.json'))('esbuild');
  const {chromium}=createRequire(join(checkout,'packages/desktop/package.json'))('playwright-core');
  const bundle=await build({stdin:{contents:`import React from "react";
    import {createRoot} from "react-dom/client";import {ArchiveGroupCard} from "@/project-sidebar/ArchiveGroupCard";
    import {ZCodeIntlProvider} from "@/i18n/IntlProvider";
    window.show=group=>createRoot(document.getElementById("root")).render(<ZCodeIntlProvider initialLocale="zh-CN">
    <ArchiveGroupCard group={group} sort="updated" name="Paired workspace" disabled={false} onAction={window.action}/></ZCodeIntlProvider>);`,
    resolveDir:checkout,loader:'tsx'},absWorkingDir:checkout,tsconfig:join(checkout,'packages/ui/tsconfig.json'),
    jsx:'automatic',bundle:true,write:false,format:'iife',platform:'browser',alias:{'@':join(checkout,'packages/ui/src')},
    define:{'process.env.NODE_ENV':'"production"','import.meta.env.DEV':'false'},
    loader:{'.css':'empty','.svg':'dataurl','.png':'dataurl','.ttf':'empty','.woff2':'empty'},logLevel:'silent'});
  const browser=await chromium.launch({executablePath:process.env.SONETTO_TEST_CHROMIUM,headless:true,args:['--no-sandbox','--disable-background-networking']});
  try {
    const page=await browser.newPage({offline:true});page.setDefaultTimeout(5000);
    const done=Promise.withResolvers();
    await page.exposeFunction('action',(rows,operation)=>{
      if(rows.length!==1 || rows[0].taskId!==target || operation!=='unarchive') throw Error('wrong clicked archive target');
      run(rows[0]).then(done.resolve,done.reject);
    });
    await page.setContent('<main id="root"></main>');await page.addScriptTag({content:bundle.outputFiles[0].text});
    await page.evaluate(group=>window.show(group),group);
    await page.getByTestId('archive-group-toggle').click();
    const item=page.getByTestId('archive-task').filter({has:page.getByText(group.tasks[0].title,{exact:true})});
    await item.getByTestId('archive-unarchive').click();await done.promise;
  } finally { await browser.close(); }
}
try {
  for(const cold of [false,true]){
    let port;
    const agent=createZCodeAgentService({
      externalManagedWorkspace:path=>path===workspace,
      registerManagedArchivePort:value=>{port=value;},
      commandResolver:()=>({command:process.execPath,args:[appServer],env:{SONETTO_FUSED_STDIO:'1',SONETTO_FUSED_PROJECT:binding}}),
    });
    const repo=new TaskIndexRepo(undefined,'local',join(directory,String(cold)+'.sqlite'));
    const syncer=createZCodeTaskIndexSyncer({agentService:agent,taskIndexRepo:repo});
    const service=createZCodeTaskServiceAdapter({zcodeAgentService:agent,taskIndexSyncer:syncer,taskIndexRepo:repo,managedArchive:port});
    let archiveReadError;
    const archivePort={
      owns:path=>port.owns(path),
      async list(path) {
        try { return await port.list(path); }
        catch(error) {
          archiveReadError=error;
          throw error;
        }
      },
    };
    const projects=createProjectService({
      repository:()=>repo.getProjectRepository(),
      workspaceDirectory:directory,
      managedArchive:()=>archivePort,
      managedArchiveWorkspace:workspace,
    });
    const controller=createWindowHostControllerRuntime({createId:randomUUID,readHostTaskList:input=>service.listTaskList(input),
      resolveSource:scope=>scope.workspacePath===workspace?{taskService:service,scope:{kind:'local',workspacePath:workspace},sourceAvailability:'online'}:null});
    try {
      if(!cold) await projects.saveProject({name:'Paired workspace',roots:[workspace],primaryRoot:workspace});
      const tree=await projects.readTree();
      if(tree.managedArchiveUnavailable)
        throw new Error('Native project tree could not load archive versions',{cause:archiveReadError});
      const row=cold?buildArchiveGroups(tree).flatMap(group=>group.tasks).find(row=>row.taskId===target):tree.tasks.find(row=>row.taskId===target);
      assert.ok(row?.managedArchiveVersion);assert.equal(row.archived,cold);
      const run=value=>mutateProjectTask({service,controller:controller.service},value,{kind:'archive',archived:!cold});
      if(cold && process.env.SONETTO_TEST_CHROMIUM) await clickRestore(buildArchiveGroups(tree)[0],run);
      else await run(row);
      const after=await projects.readTree();
      assert.equal(after.tasks.find(r=>r.taskId===target)?.archived,!cold);
      if(cold){
        const view=await agent.subscribeConversationV4({workspacePath:workspace,sessionId:target});
        assert.ok(view.ack.subscriptionId);
        await agent.unsubscribeConversationV4({workspacePath:workspace,subscriptionId:view.ack.subscriptionId});
      }
    } finally {
      controller.dispose();syncer.disposeAll();await service.disposeAllAndWait();repo.close();
    }
  }
} finally {await rm(directory,{recursive:true,force:true});}
