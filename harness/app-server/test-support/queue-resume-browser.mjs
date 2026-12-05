import {createRequire} from 'node:module';
import {join} from 'node:path';

export async function openQueueResumeBrowser(t,checkout,workspace,send,query,includeDelete=false) {
  const {build}=createRequire(join(checkout,'package.json'))('esbuild');
  const {chromium}=createRequire(join(checkout,'packages/desktop/package.json'))('playwright-core');
  const bundle=await build({stdin:{contents:`import React from 'react';
    import {createRoot} from 'react-dom/client';
    import {flushSync} from 'react-dom';
    import {ConversationQueuePanel} from '@/v4/ConversationQueuePanel';
    import {captureManagedQueueResume,managedQueueResumePolicy} from '@/v4/composer/followupModeSettings';
    import {pendingCommandRegistry} from '@/v4/pendingCommandRegistry';
    import {managedQueueResumeEntry} from '@/v4/pendingCommandReplay';
    ${includeDelete?`import {captureManagedQueueDelete} from '@/v4/composer/followupModeSettings';
    import {managedQueueDeleteEntry,managedQueueDeletedItems} from '@/v4/pendingCommandReplay';
    import {persistV4ComposerDraft,readV4ComposerDraft} from '@/v4/composer/composerDraftStore';
    window.recordAdmission=(command,workspace)=>pendingCommandRegistry.record(command,{workspace:{workspacePath:workspace}});
    window.writeDraft=(session,workspace,config)=>persistV4ComposerDraft(workspace,undefined,session,config);
    window.readDraft=(session,workspace)=>readV4ComposerDraft(workspace,undefined,session);`:''}
    import {createCommandEnvelope} from '@/v4/commandFactory';
    import {usePendingCommandRecovery} from '@/v4/usePendingCommandRecovery';
    import {ZCodeIntlProvider} from '@/i18n/IntlProvider';
    import {TooltipProvider} from '@/components/ui/tooltip';

    const layer={queryCommands:params=>window.readCommands(params)};
    function Fixture({snapshot,workspace,owner,live}){
      const sessionId=snapshot.sessionId;
      usePendingCommandRecovery({layer,sessionId,snapshot,status:live?'live':'connecting',
        subscriptionId:live?snapshot.logEpoch:null,workspacePath:owner});
      const policy=managedQueueResumePolicy(snapshot,sessionId);
      const entry=policy&&managedQueueResumeEntry(pendingCommandRegistry.list(sessionId),owner,policy.queueVersion);
      const armed=entry?.replay.kind==='queueResumeReceipt'&&entry.replay.armedVersion;
      window.entries=()=>pendingCommandRegistry.list(sessionId).map(({commandId,replay})=>({commandId,...replay}));
      window.reconcile=()=>pendingCommandRegistry.reconcileSession(sessionId,layer.queryCommands,owner);
      const resume=async()=>{
        const captured=captureManagedQueueResume(snapshot,sessionId);
        if(!captured||!live)return;
        const command=createCommandEnvelope({type:'setAutoDrain',sessionId,...captured});
        pendingCommandRegistry.record(command,{workspace:{workspacePath:owner}});
        const ack=await window.deliver(command,owner);
        pendingCommandRegistry.applyAck(command,ack);
        if(ack.status!=='accepted'||ack.result?.type!=='managedQueueResume')throw Error(ack.reasonCode);
      };
      ${includeDelete?`const entries=pendingCommandRegistry.list(sessionId);
      const deleted=managedQueueDeletedItems(entries,owner);
      const queue={...snapshot.queue,items:snapshot.queue.items.filter(item=>!deleted.has(item.queueItemId))};
      const targets=new Map();
      if(live&&owner===workspace)for(const item of queue.items)if(captureManagedQueueDelete(snapshot,sessionId,item.queueItemId))
        targets.set(item.queueItemId,!!managedQueueDeleteEntry(entries,owner,item.queueItemId));
      const remove=async(id)=>{
        const captured=captureManagedQueueDelete(snapshot,sessionId,id);
        if(!captured||!live||managedQueueDeleteEntry(pendingCommandRegistry.list(sessionId),owner,id))return;
        const command=createCommandEnvelope({type:'deleteQueueItem',sessionId,...captured});
        pendingCommandRegistry.record(command,{workspace:{workspacePath:owner}});
        try { pendingCommandRegistry.applyAck(command,await window.deliver(command,owner)); }
        catch { /* The original managed command remains pending for a read. */ }
      };`:`const queue=snapshot.queue;`}
      return <ConversationQueuePanel queue={queue} managedReceipts={snapshot.control.queueCommands}
        managedReceiptsTruncated={snapshot.control.queueCommandsTruncated}
        ${includeDelete?'managedDelete={{targets,onDelete:remove}}':''}
        managedResume={policy?{pending:!!entry&&!armed}:undefined}
        onResume={policy?.canResume&&!armed&&live?resume:undefined}/>;
    }
    const root=createRoot(document.querySelector('main'));
    window.show=(snapshot,workspace,owner,live)=>flushSync(()=>root.render(
      <ZCodeIntlProvider initialLocale="en-US"><TooltipProvider>
        <Fixture snapshot={snapshot} workspace={workspace} owner={owner} live={live}/>
      </TooltipProvider></ZCodeIntlProvider>));`,loader:'tsx',resolveDir:join(checkout,'packages/ui')},
    absWorkingDir:checkout,tsconfig:join(checkout,'packages/ui/tsconfig.json'),jsx:'automatic',
    bundle:true,write:false,minify:true,platform:'browser',format:'iife',
    alias:{'@':join(checkout,'packages/ui/src')},
    define:{'process.env.NODE_ENV':'"production"','import.meta.env':'{}'},
    loader:{'.css':'empty','.svg':'dataurl','.png':'dataurl'},logLevel:'silent'});
  const browser=await chromium.launch({executablePath:process.env.SONETTO_TEST_CHROMIUM,headless:true,
    args:['--no-sandbox','--disable-background-networking']});
  t.after(()=>browser.close());
  const context=await browser.newContext({offline:true});
  await context.exposeFunction('deliver',send);
  await context.exposeFunction('readCommands',query);
  await context.route('http://queue-resume.local/**',route=>route.fulfill({contentType:'text/html',body:'<main></main>'}));
  let page, pageError;
  const watch=promise=>Promise.race([promise,pageError.promise.then(error=>{throw error;})]);
  const update=(snapshot,{owner=workspace,live=true}={})=>watch(page.evaluate(
    ([snapshot,workspace,owner,live])=>window.show(snapshot,workspace,owner,live),[snapshot,workspace,owner,live]));
  const button=()=>page.getByTestId('v4-queue-resume');
  const trash=id=>page.getByTestId('v4-queue-item-delete-'+id);
  return {
    async open(snapshot,options) {
      await page?.close();
      page=await context.newPage();
      pageError=Promise.withResolvers();
      page.on('pageerror',error=>pageError.resolve(error));
      await page.goto('http://queue-resume.local/');
      await watch(page.addScriptTag({content:bundle.outputFiles[0].text}));
      await update(snapshot,options);
    },
    update,
    click:()=>watch(button().click({timeout:5000})),
    count:()=>watch(button().count()),
    disabled:()=>watch(button().isDisabled()),
    deleteClick:id=>watch(trash(id).click({timeout:5000})),
    deleteCount:id=>watch(trash(id).count()),
    deleteDisabled:id=>watch(trash(id).isDisabled()),
    itemCount:()=>watch(page.getByTestId('v4-queue').getAttribute('data-queue-count')),
    entries:()=>watch(page.evaluate(()=>window.entries())),
    reconcile:()=>watch(page.evaluate(()=>window.reconcile())),
    recordAdmission:command=>watch(page.evaluate(([command,workspace])=>window.recordAdmission(command,workspace),[command,workspace])),
    writeDraft:(session,config)=>watch(page.evaluate(([session,workspace,config])=>window.writeDraft(session,workspace,config),[session,workspace,config])),
    readDraft:session=>watch(page.evaluate(([session,workspace])=>window.readDraft(session,workspace),[session,workspace])),
  };
}
