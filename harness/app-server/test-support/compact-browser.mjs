import { createRequire } from 'node:module';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export async function openCompactHost(t,checkout,workspace,binding,appServer,hostEnv={}) {
  const require=createRequire(join(checkout,'package.json'));
  const {register}=await import(pathToFileURL(require.resolve('tsx/esm/api')).href);
  const managedCopy=Boolean(hostEnv.SONETTO_WORKBENCH_BINDING);
  let tsconfig;
  if(managedCopy) {
    const dir=await mkdtemp(join(tmpdir(),'native-copy-imports-'));
    t.after(()=>rm(dir,{recursive:true,force:true}));
    tsconfig=join(dir,'tsconfig.json');
    await writeFile(tsconfig,JSON.stringify({compilerOptions:{baseUrl:checkout,paths:{
      '@zcode/shared/zcode-protocol-v4':['packages/shared/src/zcode-protocol-v4/index.ts'],
    }}}));
  }
  const unregister=register(tsconfig?{tsconfig}:undefined);
  const source=name=>import(pathToFileURL(join(checkout,'packages/services/src/zcode-agent',name+'.ts')).href);
  const [{createZCodeAgentService},{withTrustedZCodeAgentV4Connection,createZCodeAgentConnectionScope}]=await Promise.all([
    source('zcodeAgentService'),source('zcodeAgentConnectionScope'),
  ]);
  function open() {
    const agent=createZCodeAgentService({externalManagedWorkspace:path=>path===workspace,
      commandResolver:()=>({command:process.execPath,args:[appServer],
        env:{SONETTO_FUSED_STDIO:'1',SONETTO_FUSED_PROJECT:binding,...hostEnv}})});
    const context={connectionId:'native-compaction-host',clientMode:'desktop-continuous'};
    const scope=managedCopy?createZCodeAgentConnectionScope(agent,context):null;
    const service=scope?.service??agent;
    const params=value=>scope ? {workspacePath:workspace,...value} :
      withTrustedZCodeAgentV4Connection({workspacePath:workspace,...value},context);
    const ready=scope?service.helloConversationV4().then(hello=>service.initializeConversationV4({kind:'clientHello',
      protocolVersion:hello.protocolVersion,clientId:context.connectionId,clientKind:'desktop',appVersion:'fixture'})):Promise.resolve();
    const frames=[];
    const listener=service.onDynamicConversationFrame({workspacePath:workspace})(frame=>frames.push(frame));
    let closing;
    const close=()=>closing??=(async()=>{listener.dispose();await scope?.dispose();await agent.disposeAllAndWait();})();
    t.after(close);
    return {frames,close,subscribe:async sessionId=>{await ready;return service.subscribeConversationV4(params({sessionId}));},
      readProjectArtifact:request=>service.conversationProjectArtifactReadV4(params(request)),
      unsubscribe:subscriptionId=>service.unsubscribeConversationV4(params({subscriptionId})),
      query:commands=>agent.queryConversationCommandsV4(params({commands})),
      send:(envelope,scope={})=>agent.sendConversationCommandV4(params({envelope,...scope})),
    };
  }
  t.after(()=>unregister());
  return open;
}

export async function openCompactBrowser(t, checkout, workspace, bridge, {
  modelId='fixture-model',initialLevel='high',levels=[initialLevel],pageStyle='',artifactViewer=false,
}={}) {
  const {build}=createRequire(join(checkout,'package.json'))('esbuild');
  const {chromium}=createRequire(join(checkout,'packages/desktop/package.json'))('playwright-core');
  const bundle=await build({stdin:{contents:`
    import React from 'react';
    import {createRoot} from 'react-dom/client';
    import {SessionPane} from '@/v4/SessionPane';
    import {V4ConversationProvider} from '@/v4/V4ConversationContext';
    import {V4_WIRE_PROTOCOL_VERSION} from '@zcode/shared/zcode-protocol-v4';
    import {ZCodeIntlProvider} from '@/i18n/IntlProvider';
    import {TooltipProvider} from '@/components/ui/tooltip';
    import {ServiceProvider} from '@/hooks/useServices';
    import {PlatformProvider} from '@/hooks/usePlatform';
    import {TabStoreProvider} from '@/store/TabStoreProvider';
    import {StoreProvider} from '@/store/StoreProvider';
    import {readV4ComposerDraft} from '@/v4/composer/composerDraftStore';
    ${artifactViewer ? "import {PreviewPane} from '@/PreviewPane';" : ''}

    const subscription=()=>({dispose(){}});
    const listeners=new Set();
    const modelSelection={providerId:'project-gateway',modelId:${JSON.stringify(modelId)},options:{reasoningLevel:${JSON.stringify(initialLevel)}}};
    const levels=${JSON.stringify(levels)};
    const models={revision:1,preferredSelection:modelSelection,effectiveSelection:modelSelection,providers:[{
      providerId:modelSelection.providerId,providerName:'Project gateway',config:{},
      models:[{modelId:modelSelection.modelId,config:{name:'Fixture model',
        optionSpecs:{reasoningLevel:{values:levels,default:modelSelection.options.reasoningLevel}}}}],
    }]};
    const platform={sonettoAttachment:()=>window.fixtureAttachment(),reportArmsCustomEvent:()=>{}};
    const services={broadcastService:{onMessage:subscription,send:()=>{}},
      zcodeSessionService:{readWorkspacePresentation:async()=>({mode:'build',slashCommands:[]})},
      zcodeTaskService:{getTaskMeta:async()=>null,onDynamicWorkspaceEvent:()=>subscription},
      projectService:{resolveSessionDirectories:async()=>({projectId:null,additionalDirectories:[]})},
      settingService:{get:async()=>({}),onDidChange:subscription},
      modelSelectionService:{getView:async({selection}={})=>({ ...models,
        effectiveSelection:selection?.modelId===modelSelection.modelId && levels.includes(selection.options?.reasoningLevel)
          ? selection : modelSelection }),onDidChange:subscription},
      oauthService:{onDidChangeSession:subscription},
      botsService:{getBotStates:async()=>[]},
      highspeedCardService:{getCurrentOwnerKey:async()=>null,getSnapshot:async()=>({card:null})},
      pluginManagementService:{getPluginReferenceCatalog:async()=>({entries:[],authority:'session'})},
      clientScenesService:{list:async()=>({code:0,msg:'',data:[]})},
      clientConfigService:{getSnapshot:async()=>({pluginStoreOrder:null})},
      subagentsService:{list:async()=>({agents:[],capability:null})},
      zcodeAgentService:{onDynamicPluginStartupDegraded:()=>subscription,onAgentRuntimeRestarted:subscription,
        getSkillReferenceCatalog:async()=>({skills:[],authority:'session'}),
        helloConversationV4:async()=>({kind:'hello',protocolVersion:V4_WIRE_PROTOCOL_VERSION,
          connectionId:'fixture-ui',clientMode:'desktop-continuous',deliveryProfile:'continuous',
          serverTime:Date.now(),capabilities:{nativeDialogs:false,localTerminal:false,
            binaryFrames:false,compression:'none',independentPlanState:true},auth:{}}),
        initializeConversationV4:async()=>{},
        onDynamicConversationFrame:()=>listener=>{listeners.add(listener);return {dispose:()=>listeners.delete(listener)};},
        onDynamicSessionLifecycle:()=>subscription,
        getSessionLifecycle:async()=>null,
        subscribeConversationV4:async ({sessionId})=>{
          const {result,frame}=await window.fixtureSubscribe(sessionId);
          for(const listener of listeners) listener(frame);
          return result;
        },
        unsubscribeConversationV4:async ({subscriptionId})=>window.fixtureUnsubscribe(subscriptionId),
        queryConversationCommandsV4:params=>window.fixtureQuery(params.commands),
        sendConversationCommandV4:({envelope})=>window.fixtureSend(envelope),
        ${artifactViewer ? 'conversationProjectArtifactReadV4:params=>window.fixtureProjectArtifactRead(params),' : ''}
      }};
    ${artifactViewer ? `const NativeArtifactPane=({workspace,sessionId})=>{
      const [source,setSource]=React.useState(null);
      return <><SessionPane sessionId={sessionId} workspacePath={workspace} paneId="compact-probe"
        onOpenCodeViewer={setSource}/>{source&&<PreviewPane source={source} workspacePath={workspace} onClose={()=>setSource(null)}/>}</>;
    };` : ''}
    const root=createRoot(document.querySelector('main'));
    window.fixtureFrame=frame=>{for(const listener of listeners) listener(frame);};
    window.formEvents=[];
    document.addEventListener('submit',event=>window.formEvents.push({
      editor:event.target.querySelector('[contenteditable=true]')?.textContent,
      submitter:event.submitter?.dataset.testid,
    }),true);
    window.storedDraft=(workspace,sessionId)=>readV4ComposerDraft(workspace,undefined,sessionId);
    window.show=(workspace,sessionId)=>root.render(<ZCodeIntlProvider initialLocale="en-US"><TooltipProvider>
      <ServiceProvider services={services}><PlatformProvider platform={platform}>
        <StoreProvider broadcastService={services.broadcastService}><TabStoreProvider>
          <V4ConversationProvider workspacePath={workspace} sessionId={sessionId}>
            ${artifactViewer ? '<NativeArtifactPane sessionId={sessionId} workspace={workspace}/>' : '<SessionPane sessionId={sessionId} workspacePath={workspace} paneId="compact-probe"/>'}
          </V4ConversationProvider>
        </TabStoreProvider></StoreProvider>
      </PlatformProvider></ServiceProvider></TooltipProvider></ZCodeIntlProvider>);`,
    loader:'tsx',resolveDir:checkout},absWorkingDir:checkout,tsconfig:join(checkout,'packages/ui/tsconfig.json'),
    jsx:'automatic',bundle:true,write:false,minify:true,keepNames:true,platform:'browser',format:'iife',alias:{'@':join(checkout,'packages/ui/src'),
      ...(artifactViewer?{'@zcode/shared/zcode-protocol-v4':join(checkout,'packages/shared/src/zcode-protocol-v4/index.ts')}:{}),
    },
    define:{'process.env.NODE_ENV':'"production"','import.meta.env':'{}'},loader:{'.css':'empty','.svg':'dataurl','.png':'dataurl','.ttf':'empty','.woff2':'empty'},
    plugins:[{name:'vite-url',setup(build){build.onResolve({filter:/\?url$/},args=>({path:args.path,namespace:'asset-url'}));
      build.onLoad({filter:/.*/,namespace:'asset-url'},()=>({contents:'export default "data:application/octet-stream,";'}));}}]});
  const browser=await chromium.launch({executablePath:process.env.SONETTO_TEST_CHROMIUM,
    headless:true,args:['--no-sandbox','--disable-background-networking']});
  t.after(()=>browser.close());
  const openContext=async()=> {
    const context=await browser.newContext({offline:true,viewport:{width:1100,height:960}});
    await context.route('http://127.0.0.1/',r=>r.fulfill({contentType:'text/html',body:
      `<!doctype html><style>body{margin:40px}main{min-width:650px;height:740px;display:flex}[contenteditable]{min-height:28px}${pageStyle}</style><main></main>`}));
    for (const [name,fn] of Object.entries(bridge)) await context.exposeFunction('fixture'+name,fn);
    return context;
  };
  const context=await openContext();
  return async (sessionId,{isolated=false}={})=>{
    const current=isolated?await openContext():context;
    const page=await current.newPage();
    page.setDefaultTimeout(8000);
    const pageError=Promise.withResolvers();
    page.on('pageerror',error=>pageError.resolve(error));
    const consoleErrors=[];
    page.on('console',message=>{
      if(message.type()==='error' || message.type()==='warning') consoleErrors.push(message.text());
    });
    const watch=promise=>Promise.race([promise,pageError.promise.then(error=>{throw error;})]);
    const mount=async()=> {
      await watch(page.addScriptTag({content:bundle.outputFiles[0].text}));
      await watch(page.evaluate(([workspace,sessionId])=>window.show(workspace,sessionId),[workspace,sessionId]));
    };
    await watch(page.goto('http://127.0.0.1/'));
    await mount();
    const editor=page.locator('[data-testid=v4-composer-input][contenteditable=true],[data-testid=v4-composer-input] [contenteditable=true]').first();
    const send=page.getByTestId('v4-composer-send');
    const unavailable=page.getByText('Context compaction is unavailable here. Your draft was kept.');
    await watch(editor.waitFor());
    const diagnostics=()=>page.evaluate(([workspace,sessionId])=>({events:window.formEvents,
      draft:sessionId && window.storedDraft(workspace,sessionId)?.text,
      body:document.body.innerText.slice(-1600),secureContext:window.isSecureContext,
    }),[workspace,sessionId]);
    const reload=async()=> {
      await watch(page.reload());
      await mount();
      await watch(editor.waitFor());
    };
    return {page,editor,send,unavailable,watch,consoleErrors,diagnostics,reload,
      pushFrame:frame=>watch(page.evaluate(frame=>window.fixtureFrame(frame),frame))};
  };
}
