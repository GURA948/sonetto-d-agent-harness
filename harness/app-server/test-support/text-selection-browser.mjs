import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { join } from 'node:path';

export async function openTextSelectionBrowser(t, checkout, workspace, send, query) {
  const {build}=createRequire(join(checkout,'package.json'))('esbuild');
  const {chromium}=createRequire(join(checkout,'packages/desktop/package.json'))('playwright-core');
  const bundle=await build({stdin:{contents:`import React,{useRef} from 'react';import {createRoot} from 'react-dom/client';import {flushSync} from 'react-dom';
    import {ConversationComposer} from '@/v4/ConversationComposer';
    import {ConversationRowView} from '@/v4/ConversationRowView';
    import {ConversationSelectionTooltip} from '@/v4/ConversationSelectionTooltip';
    import {dispatchConversationSelectionAdd,getConversationSelectionReferenceScope} from '@/lib/conversationSelectionReference';
    import {pendingCommandRegistry} from '@/v4/pendingCommandRegistry';
    import {createCommandEnvelope} from '@/v4/commandFactory';
    import {useDraftConfigControl} from '@/v4/composer/useDraftConfigControl';
    import {readV4ComposerDraft} from '@/v4/composer/composerDraftStore';
    import {ZCodeIntlProvider} from '@/i18n/IntlProvider';
    import {TooltipProvider} from '@/components/ui/tooltip';
    import {ServiceProvider} from '@/hooks/useServices';
    import {PlatformProvider} from '@/hooks/usePlatform';
    import {TabStoreProvider} from '@/store/TabStoreProvider';
    import {StoreProvider} from '@/store/StoreProvider';

    const subscription=()=>({dispose(){}});
    const services={broadcastService:{onMessage:subscription,send:()=>{}},zcodeSessionService:{},
      pluginManagementService:{getPluginReferenceCatalog:async()=>({entries:[],authority:'session'})},clientConfigService:{getSnapshot:async()=>({pluginStoreOrder:null})},subagentsService:{list:async()=>({agents:[],capability:null})},
      zcodeAgentService:{onDynamicPluginStartupDegraded:()=>subscription,onAgentRuntimeRestarted:subscription,
        getSkillReferenceCatalog:async()=>({skills:[],authority:'session'})},settingService:{get:async()=>({})}};
    function Fixture({snapshot,workspace}) {
      const id=snapshot.sessionId;
      const timeline=useRef(null);
      const state=useDraftConfigControl({workspacePath:workspace,sessionId:id,sessionConfig:snapshot.config,modelSelectionService:null,agentStartupAllowed:false});
      window.references=()=>getConversationSelectionReferenceScope(id,workspace);
      window.draft=()=>readV4ComposerDraft(workspace,undefined,id);
      window.reconcile=()=>pendingCommandRegistry.reconcileSession(id,window.readCommand,workspace);
      window.project=next=>pendingCommandRegistry.reconcileSnapshot(next,workspace);
      const onSendText=async(text,options)=>{
        const envelope=createCommandEnvelope({type:'sendText',sessionId:id,payload:{
          text, mode:'build',planEnabled:false,conversationQuotes:options.conversationQuotes,requestedDelivery:options.requestedDelivery,
        }});
        pendingCommandRegistry.record(envelope,{workspace:{workspacePath:workspace}});
        try{options.onCommandCreated(envelope.commandId);}
        catch(error){pendingCommandRegistry.rejectCommand(id,envelope.commandId);throw error;}
        const ack=await window.deliver(envelope);
        pendingCommandRegistry.applyAck(envelope,ack);
        return ack.status==='accepted'||ack.status==='duplicate'?'sent':'blocked';
      };
      const rows=snapshot.rows.window;
      const context={workspacePath:workspace,sessionId:id,theme:'light',codePreviewSettings:{}};
      return <><div id="selection-history" ref={timeline}>
        {rows.map(row=><ConversationRowView key={row.rowId} row={row} context={context}/>)}
        <ConversationSelectionTooltip rootRef={timeline} rows={rows} sourceSessionId={id} enabled
          managedProjectSelection annotationWorkspaceKey={workspace}
          onAddToCurrentTask={reference=>dispatchConversationSelectionAdd({targetSessionId:id,workspaceKey:workspace,reference})}/></div>
      <section id="selection-composer"><ConversationComposer {...state} snapshot={snapshot} sessionId={id} workspacePath={workspace}
        onSendText={onSendText} attachmentPut={async()=>{throw Error('unexpected fixture attachment')}}
        selectionCommentEnabled onStop={()=>{}} onSelectModel={()=>{}} onSelectThought={()=>{}} onSwitchMode={()=>{}}/></section></>;
    }
    const root=createRoot(document.querySelector('main'));
    window.show=(snapshot,workspace)=>flushSync(()=>root.render(<ZCodeIntlProvider initialLocale="en-US">
      <TooltipProvider><ServiceProvider services={services}><PlatformProvider platform={{}}>
      <StoreProvider broadcastService={services.broadcastService}><TabStoreProvider>
      <Fixture snapshot={snapshot} workspace={workspace}/></TabStoreProvider></StoreProvider>
      </PlatformProvider></ServiceProvider></TooltipProvider></ZCodeIntlProvider>));`,
    loader:'tsx',resolveDir:checkout},absWorkingDir:checkout,tsconfig:join(checkout,'packages/ui/tsconfig.json'),
    jsx:'automatic',bundle:true,write:false,minify:true,keepNames:true,platform:'browser',format:'iife',alias:{'@':join(checkout,'packages/ui/src')},
    define:{'process.env.NODE_ENV':'"production"','import.meta.env':'{}'},loader:{'.css':'empty','.svg':'dataurl','.png':'dataurl','.ttf':'empty','.woff2':'empty'},
    plugins:[{name:'vite-url',setup(build){build.onResolve({filter:/\?url$/},args=>({path:args.path,namespace:'asset-url'}));
      build.onLoad({filter:/.*/,namespace:'asset-url'},()=>({contents:'export default "data:application/octet-stream,";'}));}}],logLevel:'silent'});
  const browser=await chromium.launch({executablePath:process.env.SONETTO_TEST_CHROMIUM,
    headless:true,args:['--no-sandbox','--disable-background-networking']});
  t.after(()=>browser.close());
  const server=createServer((req,res)=>{
    if(req.url==='/native.js'){
      res.writeHead(200,{'content-type':'application/javascript; charset=utf-8'}).end(bundle.outputFiles[0].contents);
    }else if(req.url==='/'){
      res.writeHead(200,{'content-type':'text/html; charset=utf-8'}).end(
        '<style>body{font:16px sans-serif;margin:40px}#selection-history{height:450px;overflow:auto}#selection-composer{margin-top:30px}button{cursor:pointer}main{max-width:980px}[contenteditable]{min-height:28px}</style><main></main><script defer src="/native.js"></script>');
    }else res.writeHead(404).end();
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();}));
  const origin='http://127.0.0.1:'+server.address().port;
  const context=await browser.newContext({viewport:{width:1100,height:960}});
  await context.route('**/*',route=>new URL(route.request().url()).origin===origin?route.continue():route.abort());
  await context.exposeFunction('deliver',send);
  await context.exposeFunction('readCommand',query);
  let page, pageError;
  const watch=promise=>Promise.race([promise,pageError.promise.then(error=>{throw error;})]);
  const editor=()=>page.locator('#selection-composer [contenteditable="true"]').first();
  const update=snapshot=>watch(page.evaluate(([snapshot,workspace])=>window.show(snapshot,workspace),[snapshot,workspace]));
  return {
    update,
    async open(snapshot) {
      await page?.close();
      page=await context.newPage();
      pageError=Promise.withResolvers();
      page.on('pageerror',error=>pageError.resolve(error));
      await watch(page.goto(origin,{waitUntil:'domcontentloaded'}));
      await update(snapshot);
      await watch(editor().waitFor());
    },
    async select(rowId,text,comment) {
      await watch(page.locator(`[data-row-id="${rowId}"] [data-conversation-selectable]`).first().waitFor());
      const coordinates=await page.evaluate(({rowId,text})=>{
        const row=document.querySelector(`[data-row-id="${rowId}"]`);
        const walker=document.createTreeWalker(row,NodeFilter.SHOW_TEXT);
        for(let node=walker.nextNode();node;node=walker.nextNode()){
          const start=node.data.indexOf(text);
          if(start<0 || !node.parentElement.closest('[data-conversation-selectable]'))continue;
          const range=document.createRange();
          range.setStart(node,start);range.setEnd(node,start+1);
          const first=range.getBoundingClientRect();
          range.setStart(node,start+text.length-1);range.setEnd(node,start+text.length);
          const last=range.getBoundingClientRect();
          return [first.left+1,first.top+first.height/2,last.right-1,last.top+last.height/2];
        }
        throw Error('Selectable DOM is missing '+text);
      },{rowId,text});
      const [x,y,endX,endY]=coordinates;
      await page.mouse.move(x,y);await page.mouse.down();await page.mouse.move(endX,endY,{steps:15});await page.mouse.up();
      assert.equal(await page.evaluate(()=>window.getSelection().toString()),text);
      await watch(page.locator('[data-conversation-selection-action=comment]').click({timeout:5000}));
      if(comment) await watch(page.locator('[data-conversation-selection-comment-input]').fill(comment));
      await watch(page.locator('[data-conversation-selection-comment-save]').click());
      await watch(page.waitForFunction(({text,comment})=>window.references().some(ref=>
        ref.text===text && (comment===undefined || ref.comment===comment)),{text,comment},{timeout:5000}));
    },
    type:text=>watch(editor().fill(text)),
    waitText:text=>watch(page.waitForFunction(text=>
      document.querySelector('#selection-composer [contenteditable="true"]')?.textContent===text,text,{timeout:5000})),
    observer:()=>page.evaluate(()=>({draft:window.draft(),references:window.references()})),
    waitDraft:text=>watch(page.waitForFunction(text=>(window.draft()?.text??'')===text,text,{timeout:5000})),
    click:()=>watch(page.getByTestId('v4-composer-send').click({timeout:10000})),
    reconcile:()=>watch(page.evaluate(()=>window.reconcile())),
    project:snapshot=>watch(page.evaluate(snapshot=>window.project(snapshot),snapshot)),
  };
}
