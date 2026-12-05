import { spawnSync } from 'node:child_process';
import { readFile, writeFile, mkdir, readdir, symlink, lstat, unlink, cp, realpath } from 'node:fs/promises';
import { resolve, join, dirname } from 'node:path';

// Overlay only the Host entry at build time. The installed renderer, preload and Electron remain version matched.
const hostOnly=process.argv[2]==='--installed-host';
const [checkout, location, overlayDestination] = process.argv.slice(hostOnly ? 3 : 2).map(v=>resolve(v));
const destination=hostOnly ? location : overlayDestination;
const installedApp=hostOnly ? undefined : location;
const installedPin=process.env.SONETTO_INSTALLED_GATEWAY_SHA256;
if (installedPin!==undefined && !/^[a-f0-9]{64}$/.test(installedPin)) throw Error('Invalid installed gateway build pin');
if (hostOnly !== (installedPin!==undefined)) throw Error('Use --installed-host with the staged gateway digest; engineering builds use their portable layout');
const desktop=join(checkout,'packages/desktop'), app=hostOnly ? destination : join(destination,'source/packages/desktop');
// 工作区软链若不是指向本检出，渲染器会把 @zcode/ui 和 @/ui 打成两份模块，
// 运行期表现为 useZCodeIntl 拿不到 Provider 上下文。必须在构建前拦住。
try {
  const linked=await realpath(join(desktop,'node_modules/@zcode/ui'));
  const expected=await realpath(join(checkout,'packages/ui'));
  if (linked!==expected) throw Error('Workspace @zcode/ui points to another checkout: '+linked);
} catch (linkError) {
  if (linkError && typeof linkError==='object' && 'code' in linkError && linkError.code==='ENOENT')
    throw Error('Workspace link is missing: '+join(desktop,'node_modules/@zcode/ui'));
  throw linkError;
}
if(!hostOnly && (destination===installedApp || installedApp.startsWith(destination+'\\') || destination.startsWith(installedApp+'\\')))
  throw Error('Choose a separate output directory for the project workbench.');
async function siblings(from,to,except=[]) {
  await mkdir(to,{recursive:true});
  for(const item of await readdir(from,{withFileTypes:true})) {
    if(except.includes(item.name)) continue;
    const target=join(to,item.name);
    if(await lstat(target).catch(()=>null)) continue;
    if(item.isDirectory() || item.isSymbolicLink()) await symlink(join(from,item.name),target,'junction');
    else await writeFile(target,await readFile(join(from,item.name)),{flag:'wx'});
  }
}
if (hostOnly) {
  // Keep release-only config and outputs separate from the pinned checkout.
  await mkdir(destination);
} else {
  await siblings(resolve(installedApp,'../..'),join(destination,'source'),['packages']);
  await siblings(dirname(installedApp),dirname(app),['desktop']);
  await siblings(installedApp,app,['out']);
  await siblings(join(installedApp,'out'),join(app,'out'),['host','main','renderer']);
  if(!await lstat(join(app,'out/main')).catch(()=>null))
    await cp(join(installedApp,'out/main'),join(app,'out/main'),{recursive:true,errorOnExist:true,force:false});
}
let source=(await readFile(join(desktop,'src/host/index.ts'),'utf8')).replaceAll('\r\n','\n');
function replace(from,to) {
  // 检出在 Windows 上可能是 CRLF；Host 源码显式归一为 LF，锚点和产物也统一按 LF 比较。
  from=from.replaceAll('\r\n','\n');
  if(source.split(from).length!==2) throw Error('Unsupported ZCode Host at '+from);
  source=source.replace(from,()=>to.replaceAll('\r\n','\n'));
}
source='import {existsSync} from "node:fs";\nimport {openProjectHost,createFusedChildSubscriptions} from "fused-project-host";\n'+source;
// 原生审查面板的 conversationFileChangesV4 依赖只读 CLI；绑定会话没有 CLI，会撞 read_only。
// 这里直接按工作区 git 状态生成同一 schema 的文件变更与 diff，供原生面板展示。
source=`import {execFile as __sonettoExecFile} from "node:child_process";
import {promisify as __sonettoPromisify} from "node:util";
import {readFile as __sonettoReadFile} from "node:fs/promises";
const __sonettoExec=__sonettoPromisify(__sonettoExecFile);
async function sonettoFileChanges(root) {
  const git=args=>__sonettoExec('git',['-C',root,...args],{maxBuffer:16*1024*1024,windowsHide:true});
  const status=(await git(['status','--porcelain','-z'])).stdout;
  const entries=[]; const parts=status.split('\\0');
  for(let i=0;i<parts.length;i++){
    const line=parts[i]; if(!line) continue;
    const x=line[0],y=line[1],rest=line.slice(3);
    if(x==='R'||x==='C'){i++; entries.push({x,y,path:parts[i]??rest}); continue;}
    entries.push({x,y,path:rest});
  }
  const items=[]; let additions=0,deletions=0;
  const hunkRe=/^@@ -(\\d+)(?:,(\\d+))? \\+(\\d+)(?:,(\\d+))? @@/;
  for(const entry of entries){
    if(entry.x==='?'&&entry.y==='?'){
      let content='';
      try{content=await __sonettoReadFile(root.replace(/\\\\/g,'/')+'/'+entry.path,'utf8');}catch{continue;}
      const lines=content.split(/\\r?\\n/); if(lines[lines.length-1]==='') lines.pop();
      additions+=lines.length;
      items.push({path:entry.path,additions:lines.length,deletions:0,writeCount:1,toolNames:['Write'],
        patches:[{oldStart:0,oldLines:0,newStart:1,newLines:lines.length,lines:lines.map(line=>'+'+line)}]});
      continue;
    }
    const diff=(await git(['diff','HEAD','--unified=3','--',entry.path])).stdout;
    const hunks=[]; let current=null;
    for(const line of diff.split('\\n')){
      const match=hunkRe.exec(line);
      if(match){
        if(current) hunks.push(current);
        current={oldStart:+match[1],oldLines:+(match[2]??1),newStart:+match[3],newLines:+(match[4]??1),lines:[]};
        continue;
      }
      if(!current) continue;
      if(line.startsWith('+++')||line.startsWith('---')||line.startsWith('\\\\ No newline')) continue;
      if(line[0]==='+'||line[0]==='-'||line[0]===' '){
        current.lines.push(line);
        if(line[0]==='+') additions++; else if(line[0]==='-') deletions++;
      }
    }
    if(current) hunks.push(current);
    const fileAdds=hunks.reduce((sum,hunk)=>sum+hunk.lines.filter(line=>line[0]==='+').length,0);
    const fileDels=hunks.reduce((sum,hunk)=>sum+hunk.lines.filter(line=>line[0]==='-').length,0);
    items.push({path:entry.path,additions:fileAdds,deletions:fileDels,writeCount:1,toolNames:[],
      patches:hunks.map(hunk=>({oldStart:hunk.oldStart,oldLines:hunk.oldLines,newStart:hunk.newStart,
        newLines:hunk.newLines,lines:hunk.lines}))});
  }
  return {files:items.length,additions,deletions,items};
}
`+source;
replace('type SonettoWorkbench = z.infer<typeof sonettoBindingSchema> & {',
  'type SonettoWorkbench = Omit<z.infer<typeof sonettoBindingSchema>,"key"|"recipePath"> & { key?: z.infer<typeof sonettoKey>; projectHost?: Awaited<ReturnType<typeof openProjectHost>>;');
replace('    return sonettoWorkbench = file === undefined',`    if (file && process.env.SONETTO_FUSED_PROJECT === file) {
      const projectHost = await openProjectHost(file);
      const {workspacePath,id,sessionId,nonce,project} = projectHost;
      const now=Date.now(), opening={nonce,taskTitle:'Vertin · '+project,createdAt:now,updatedAt:now,inputBroker:true as const,approvalBroker:true as const,liveObservation:true as const};
      const binding:SonettoWorkbench={schemaVersion:1,runId:id,zcodeSessionId:sessionId,workspacePath,workspaceKey:sonettoPathKey(workspacePath),
        opening,pipe:'',bindingFile:file,projectHost};
      binding.launch=createSonettoOpening(binding,opening,(await projectHost.snapshot()).snapshot);
      return sonettoWorkbench=binding;
    }
    return sonettoWorkbench = file === undefined`);
replace('  const request = { key: binding.key, action: "workbench-snapshot"', '  if(binding.projectHost) return binding.projectHost.snapshot();\n  const request = { key: binding.key, action: "workbench-snapshot"');
replace('  const observerId = binding.opening!.nonce;', '  if(binding.projectHost) return binding.projectHost.observe(release);\n  const observerId = binding.opening!.nonce;');
replace('  const frames = new Emitter<ConversationTopicWireCandidate>();',
  '  const frames = new Emitter<ConversationTopicWireCandidate>();\n  const fusedChildren=binding.projectHost && createFusedChildSubscriptions(binding.projectHost,frame=>frames.fire(frame),signal);');
replace('      assertSession(params.sessionId);\n      // 会话生命周期',
  '      if(!fusedChildren) assertSession(params.sessionId);\n      // 会话生命周期');
replace('      assertSession(params.sessionId);\n      const data = await readValidatedSonettoSnapshot(binding);',
  '      if(fusedChildren && params.sessionId!==binding.zcodeSessionId) return fusedChildren.subscribe(params.sessionId);\n      assertSession(params.sessionId);\n      const data = await readValidatedSonettoSnapshot(binding);');
replace('      if (observation?.subscriptionId === params.subscriptionId) endObservation();',
  '      if(fusedChildren?.unsubscribe(params.subscriptionId)) return;\n      if (observation?.subscriptionId === params.subscriptionId) endObservation();');
replace('  const nonce = binding.opening!.nonce;\n  const request = {\n    action: submission', '  if(binding.projectHost) return binding.projectHost.command(commandId,submission);\n  const nonce = binding.opening!.nonce;\n  const request = {\n    action: submission');
replace('config: fixtureInput ?','config: (fixtureInput || binding.projectHost) ?');
replace('        const { inputCommandId }',`        if(binding.projectHost) return {results:await Promise.all(commands.map(async key=>({key,result:key.sessionId===binding.zcodeSessionId ?
          (await binding.projectHost!.command(key.commandId) ?? 'unknown' as const) : 'unknown' as const})))};
        const { inputCommandId }`);
// 本地闭环 40ms 接近原生观感；经回环隧道访问远端后端时必须放宽，否则几路轮询会把隧道打满。
replace('    }, 750);', '    }, binding.projectHost ? Number(process.env.SONETTO_PROJECT_TICK ?? 300) : 750);');
// 调试：确认在线帧确实从 Host 发出（subscriptionId / toSeq / deliveryKind）。
replace('    const ordinal = ++current.ordinal;',
  '    const ordinal = ++current.ordinal;\n    if (process.env.SONETTO_PROJECT_DEBUG === "1") console.log(JSON.stringify({event:"publish.fire",subscriptionId:current.subscriptionId,ordinal,toSeq:frame.toSeq,kind:frame.payload.kind,deliveryKind:ordinal===1?"initial":"online"}));');
// 调试：刷新循环看到的 head 与本地水位。
replace('          const { head } = await sonettoObserve(binding);',
  '          const { head } = await sonettoObserve(binding);\n          if (process.env.SONETTO_PROJECT_DEBUG === "1") console.log(JSON.stringify({event:"refresh.head",ordinal:head?.ordinal,headSeq:head?.seq,currentSeq:current.seq,marker:current.marker,logEpochMatch:head?.logEpoch===current.logEpoch}));');
replace('control: { ...snapshot.control, canStop: false },','control: { ...snapshot.control, canStop: Boolean(binding.projectHost && snapshot.control.canStop) },');
replace('    async queryConversationCommandsV4(params) {',`    async conversationFileChangesV4(params) {
      // 绑定会话与分叉会话都在 projectHost 里，没有原生 CLI 的会话状态；按回合工具回执产出
      // 「本轮改了哪些文件」。没有编辑活动的回合返回空表，不拿整个工作区的 git 状态冒充。
      if (binding.projectHost?.ownsSession(params.sessionId))
        return binding.projectHost.conversationFileChanges(params);
      if (ownsWorkspace(params)) return sonettoFileChanges(binding.workspacePath);
      return base.conversationFileChangesV4(params);
    },
    async queryConversationCommandsV4(params) {`);

// 源码对象里 query 之后紧随附件四方法；同名方法以后定义者为准，所以必须替换原位置，
// 不能在前面另插一组，否则被旧实现的 read_only 覆盖。
const oldAttachments = `    async attachmentBeginV4(params) {
      if (ownsWorkspace(params)) throw new Error("sonetto.workbench.read_only");
      return base.attachmentBeginV4(params);
    },
    async attachmentChunkV4(params) {
      if (ownsWorkspace(params)) throw new Error("sonetto.workbench.read_only");
      return base.attachmentChunkV4(params);
    },
    async attachmentCommitV4(params) {
      if (ownsWorkspace(params)) throw new Error("sonetto.workbench.read_only");
      return base.attachmentCommitV4(params);
    },
    async attachmentAbortV4(params) {
      if (ownsWorkspace(params)) return;
      return base.attachmentAbortV4(params);
    },`;
const newAttachments = `    async attachmentReadV4(params) {
      if (binding.projectHost?.ownsSession(params.sessionId)) return binding.projectHost.attachmentRead(params);
      return base.attachmentReadV4(params);
    },
    async conversationAttachmentReadV4(params) {
      if (binding.projectHost?.ownsSession(params.sessionId)) return binding.projectHost.attachmentRead(params);
      return base.conversationAttachmentReadV4(params);
    },
    async conversationAttachmentStatV4(params) {
      if (binding.projectHost?.ownsSession(params.sessionId)) return binding.projectHost.attachmentStat(params);
      return base.conversationAttachmentStatV4(params);
    },
    async attachmentBeginV4(params) {
      if (binding.projectHost?.ownsSession(params.sessionId)) return binding.projectHost.attachmentBegin(params);
      if (ownsWorkspace(params)) throw new Error("sonetto.workbench.read_only");
      return base.attachmentBeginV4(params);
    },
    async attachmentChunkV4(params) {
      if (binding.projectHost?.ownsSession(params.sessionId)) return binding.projectHost.attachmentChunk(params);
      if (ownsWorkspace(params)) throw new Error("sonetto.workbench.read_only");
      return base.attachmentChunkV4(params);
    },
    async attachmentCommitV4(params) {
      if (binding.projectHost?.ownsSession(params.sessionId)) return binding.projectHost.attachmentCommit(params);
      if (ownsWorkspace(params)) throw new Error("sonetto.workbench.read_only");
      return base.attachmentCommitV4(params);
    },
    async attachmentAbortV4(params) {
      if (binding.projectHost?.ownsSession(params.sessionId)) return binding.projectHost.attachmentAbort(params);
      if (ownsWorkspace(params)) return;
      return base.attachmentAbortV4(params);
    },`;
replace(oldAttachments,newAttachments);

replace('availability: { fork: disabled, compact: disabled, switchModelConfig: disabled, setFollowupMode: disabled,\n              queueEdit: disabled, sendQueuedNow: disabled, pauseGoal: disabled, resumeGoal: disabled, rewindFiles: disabled },',
  'availability: binding.projectHost ? snapshot.availability : { fork: disabled, compact: disabled, switchModelConfig: disabled, setFollowupMode: disabled,\n              queueEdit: disabled, sendQueuedNow: disabled, pauseGoal: disabled, resumeGoal: disabled, rewindFiles: disabled },');
replace('      if (inputEnabled && envelope.type === "sendText") {',`      if (binding.projectHost && binding.projectHost.ownsSession(envelope.sessionId) &&
          (["stop","forkAssistant","retryTurn","setAssistantFeedback","resolveInteraction","switchModelConfig","compact","sendQueuedNow","lockQueueItemEdit","releaseQueueItemEdit","editQueueItem","deleteQueueItem","reorderQueueItem","setAutoDrain","setFollowupMode","sendGoalCommand","pauseGoal","resumeGoal","applyFileRewind","cancelBackgroundWork"].includes(envelope.type) ||
           (inputEnabled && envelope.type==="sendText" && envelope.sessionId!==binding.zcodeSessionId))) {
        try { const outcome = await binding.projectHost.action(envelope);
          // 分支任务写进 readTree 之后必须主动广播一次项目变更；否则侧栏只在窗口重新聚焦时才重新读取。
          if (envelope.type === "forkAssistant" || envelope.type === "retryTurn") notifyProjectChange();
          return outcome; }
        catch { return respond("rejected", "sonetto.workbench.command_failed"); }
      }
      if (inputEnabled && envelope.type === "sendText") {`);
replace('        const payload = sonettoTextPayload.safeParse(envelope.payload);',`        const selected = binding.projectHost && (await binding.projectHost.snapshot()).snapshot.config.modelSelection;
        const model = selected && z.strictObject({providerId:z.literal(selected.providerId),modelId:z.literal(selected.modelId),
          options:z.strictObject({reasoningLevel:z.literal(selected.options?.reasoningLevel ?? "high").optional()}).optional()});
        const attachments=z.array(z.object({ref:z.string().min(1),fileName:z.string().min(1),mime:z.string().min(1),
          bytes:z.number().nonnegative(),sourceKind:z.string().optional(),messageCount:z.number().optional(),
          previewRef:z.string().optional()})).max(20).optional();
        const text=z.string().trim().refine(t=>!t.includes("\\0")&&Buffer.byteLength(t)<=16384&&
          (t.length>0||(((envelope.payload as {attachments?:unknown[]}|undefined)?.attachments?.length)??0)>0));
        const base=sonettoTextPayload.extend({text,attachments});
        const schema=model?base.extend({modelSelection:model.optional(),modelSelectionBasis:model.optional()}):base;
        const payload = schema.safeParse(envelope.payload);`);
// 绑定会话的发送把附件引用一起交给 projectHost：桌面选图/粘贴截图不再在 Host 的附件口被拒绝。
replace('  submission?: { text: string; clientId: string },',
  '  submission?: { text: string; clientId: string; attachments?: {ref:string;fileName:string;mime:string;bytes:number}[] },');
replace('            ack = await readSonettoCommand(binding, commandId, { text: payload.data.text, clientId });',
  '            ack = await readSonettoCommand(binding, commandId, { text: payload.data.text, clientId, attachments: payload.data.attachments });');
replace('    const { task, family, modelView } = workbench.launch;',`    const { task, family, modelView } = workbench.launch;
    const projectModels = workbench.projectHost?.modelChoices;
    if (projectModels?.length) {
      const provider = modelView.providers[0]!;
      const source = provider.models[0]!;
      const available = projectModels.map(({modelId,levels})=>({modelId,config:{...source.config,
        optionSpecs:{...source.config.optionSpecs,reasoningLevel:{values:levels,map:"{}"}}}}));
      provider.models = [...available,...(available.some(item=>item.modelId===source.modelId)?[]:[source])];
    }`);
replace('  boundTask?: ProjectTree["tasks"][number],','  boundTask?: ProjectTree["tasks"][number],\n  projectHost?: Awaited<ReturnType<typeof openProjectHost>>,');
replace('params.taskId === boundTask.taskId &&','(params.taskId === boundTask.taskId || projectHost?.ownsSession(params.taskId)) &&');
replace('? Promise.resolve(boundTask)', '? Promise.resolve({...boundTask,taskId:params.taskId})');
replace('createControllerRoutedTaskService(taskService, attachmentScope, workbench?.launch?.task)',
  'createControllerRoutedTaskService(taskService, attachmentScope, workbench?.launch?.task, workbench?.projectHost)');
replace('        return { ...tree, tasks: [...tree.tasks.filter(row =>\n          row.taskId !== task.taskId || row.workspaceIdentity || row.workspacePath !== task.workspacePath), task] };',
  `        const branches = (process.env.SONETTO_FUSED_STDIO === "1" ? [] : await workbench.projectHost?.loadBranches()) ?? [];
        const boundTasks = [task,...branches.map(branch=>({...task,taskId:branch.id,traceId:generateTraceId(branch.id),
          title:task.title+' · 分支',createdAt:branch.createdAt,updatedAt:branch.createdAt}))];
        const ids = new Set(boundTasks.map(row=>row.taskId));
        return { ...tree, tasks: [...tree.tasks.filter(row =>
          !ids.has(row.taskId) || row.workspaceIdentity || row.workspacePath !== task.workspacePath), ...boundTasks] };`);
replace('if (!input || (workbench.opening?.inputBroker && input.selection === null)) return modelView;',`if (workbench.projectHost) {
          const snapshot=(await workbench.projectHost.snapshot()).snapshot;
          const selection=input?.selection ?? snapshot.config.modelSelection;
          return {...modelView,revision:snapshot.seq,preferredSelection:snapshot.config.modelSelection,effectiveSelection:selection};
        }
        if (!input || (workbench.opening?.inputBroker && input.selection === null)) return modelView;`);
// 受管窗口（部署侧显式 SONETTO_FUSED_STDIO=1）只走原生 agentService → 已安装隔离包的 stdio
// 通道，不再套 scopeSonettoWorkbenchAgent 旧壳；受管 H 失败只回报，不回落旧路径。
// ready 回执仍按 navigation+frame 双条件：frame 侧改为观察 connection scope 过滤边界上
// 本绑定会话的真实 initial 帧；同一消费者注册/注销，不二次投影、不写其他会话/remote。
replace(`  const workbench = attachmentScope.kind === "local" && clientMode === "desktop-continuous"
    ? sonettoWorkbench : undefined;
  const observationLifetime = workbench && new AbortController();
  const observationAgent = agentService && workbench && observationLifetime
    ? scopeSonettoWorkbenchAgent(agentService, workbench, observationLifetime.signal) : agentService;
  const connectionScope = observationAgent
    ? createZCodeAgentConnectionScope(observationAgent, connectionContext)
    : undefined;`,
`  const workbench = attachmentScope.kind === "local" && clientMode === "desktop-continuous"
    ? sonettoWorkbench : undefined;
  const observationLifetime = workbench && new AbortController();
  const managedStdio = process.env.SONETTO_FUSED_STDIO === "1";
  const observationAgent = agentService && workbench && observationLifetime && !managedStdio
    ? scopeSonettoWorkbenchAgent(agentService, workbench, observationLifetime.signal) : agentService;
  const connectionScope = observationAgent
    ? createZCodeAgentConnectionScope(observationAgent, connectionContext)
    : undefined;
  if (managedStdio && workbench?.launch && observationLifetime && connectionScope) {
    const topic = "conversation/" + workbench.launch.task.taskId;
    const wired = connectionScope.service.onDynamicConversationFrame({ workspacePath: workbench.workspacePath })((wire) => {
      if (wire.deliveryKind === "initial" && wire.topic === topic) workbench.launch?.note("frame");
    });
    observationLifetime.signal.addEventListener("abort", () => wired.dispose(), { once: true });
  }`);
// 外部受管工作区：只有显式 SONETTO_FUSED_STDIO=1 且本窗口有绑定文件时才形成唯一可信 predicate；
// 精确相等单一 canonical workspaceKey（不扩子目录），resolver 与 createLocalServices 复用同一 predicate。
// flag 缺失/0 时 predicate 不存在，仍由原 read_only 保护与原 scope 路径处理。
// 先把旧检出的两个 Host 调用归一到当前接口，后续装配对同一锚点严格核验。
if (source.includes('      sessionStorageExternallyOwned:')) {
  replace('      sessionStorageExternallyOwned: async (cwd) => {\n        const binding = await loadSonettoWorkbench();\n        return binding ? belongsToSonettoWorkspace(binding, cwd) : false;',
    '      sessionStoragePolicy: async (cwd) => {\n        const binding = await loadSonettoWorkbench();\n        return binding && (await belongsToSonettoWorkspace(binding, cwd)) ? "external" : undefined;');
}
if (source.includes('                    requestedCwd: command.cwd,')) {
  replace('                    requestedCwd: command.cwd,', '                    requestedCwd: command.cwd ?? target.workspacePath,');
}
replace('function loadSonettoWorkbench()', `const sonettoStdioRequested = process.env.SONETTO_FUSED_STDIO === "1";
function sonettoManagedPredicate(sonettoBinding: SonettoWorkbench | undefined) {
  return sonettoBinding && sonettoStdioRequested
    ? (workspacePath: string) => sonettoPathKey(workspacePath) === sonettoBinding.workspaceKey : undefined;
}
function sonettoLocalEnv(env: NodeJS.ProcessEnv) {
  return Object.fromEntries(Object.entries(env).filter(([key]) =>
    !/^(SONETTO_FUSED_.*|SONETTO_WORKBENCH_(BINDING|PAIRING_TOKEN)|SONETTO_INSTALLED_WORKER_COPY|SONETTO_BACKEND_ENV|MUSE_PAIRING_TOKEN|MUSE_HARNESS_WORKER_TOKEN)$/i.test(key)));
}
function sonettoExternalEnv(binding: SonettoWorkbench): NodeJS.ProcessEnv {
  if (!binding.projectHost || !binding.bindingFile) throw new Error("sonetto.workbench.app_server_unconfigured");
  // Node propagates coverage unless the key is own; libuv otherwise fills these from the parent on Windows.
  return { NODE_V8_COVERAGE: undefined, PATH: "", HOMEDRIVE: "", HOMEPATH: "", LOGONSERVER: "",
    USERDOMAIN: "", USERNAME: "", USERPROFILE: "", SYSTEMDRIVE: process.env.SYSTEMDRIVE,
    SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, TEMP: process.env.TEMP, TMP: process.env.TMP,
    ELECTRON_RUN_AS_NODE: "1", SONETTO_FUSED_STDIO: "1", SONETTO_FUSED_PROJECT: binding.bindingFile,
    SONETTO_FUSED_WORKTREE_FORK_VERSION: process.env.SONETTO_FUSED_WORKTREE_FORK_VERSION === "1" ? "1" : undefined,
    SONETTO_WORKBENCH_PAIRING_TOKEN: process.env.SONETTO_WORKBENCH_PAIRING_TOKEN };
}
function loadSonettoWorkbench()`);
replace(`      sessionStoragePolicy: async (cwd) => {
        const binding = await loadSonettoWorkbench();
        return binding && (await belongsToSonettoWorkspace(binding, cwd)) ? "external" : undefined;
      },`, `      sessionStoragePolicy: async (cwd) => {
        if (!sonettoStdioRequested) return undefined;
        return sonettoManagedPredicate(await loadSonettoWorkbench())?.(cwd) ? "external" : sonettoLocalEnv;
      },`);
replace('        const sonettoBinding = await loadSonettoWorkbench();',
  '        const sonettoBinding = await loadSonettoWorkbench();\n        const sonettoExternalManaged = sonettoManagedPredicate(sonettoBinding);');
replace('              serviceAuthorityMode: "desktop-local",',
  '              serviceAuthorityMode: "desktop-local",\n              externalManagedWorkspace: sonettoExternalManaged,\n              externalManagedWorkspacePath: sonettoExternalManaged ? sonettoBinding?.workspacePath : undefined,');
replace(`              ...(sonettoBinding ? { zcodeAgentCommandResolver: async (target) => {
                if (await belongsToSonettoWorkspace(sonettoBinding, target.workspacePath)) {
                  throw new Error("sonetto.workbench.read_only");
                }`,
`              ...(sonettoBinding || sonettoStdioRequested ? { zcodeAgentCommandResolver: async (target) => {
                // 受管绑定窗口：仅此单一 exact canonical 工作区选择固定安装产物 app-server/server.mjs；
                // 不从 env/args/profile/PATH 或 resolveDefault fallback 取托管命令，缺失即明确失败。
                if (!target.workspaceIdentity?.trim() && target.workspaceKey === target.workspacePath && sonettoExternalManaged?.(target.workspacePath)) {
                  const resourcesPath = (process as unknown as { resourcesPath?: string }).resourcesPath;
                  const server = resourcesPath ? resolve(resourcesPath, "..", "..", "app-server", "server.mjs") : "";
                  if (!sonettoBinding || !server || !existsSync(server)) throw new Error("sonetto.workbench.app_server_missing");
                  const env = sonettoExternalEnv(sonettoBinding);
                  return {
                    command: process.execPath,
                    args: [server, "app-server", "--stdio"],
                    storagePreparationEntry: server,
                    supportsStorageStartup: true,
                    cwd: sonettoBinding.workspacePath,
                    externalSpawnEnv: () => {
                      // Check after async admission, immediately before the existing Windows Job launcher runs.
                      const helper = resolve(resourcesPath!, "tools", "runtime-host", "zcode-runtime-host.exe");
                      if (process.platform === "win32" && (!existsSync(helper) || (process.env.ZCODE_RUNTIME_HOST_PATH &&
                          join(process.env.ZCODE_RUNTIME_HOST_PATH).toUpperCase() !== helper.toUpperCase())))
                        throw new Error("sonetto.workbench.runtime_host_unavailable");
                      return env;
                    },
                  };
                }
                if (sonettoBinding && await belongsToSonettoWorkspace(sonettoBinding, target.workspacePath)) {
                  throw new Error("sonetto.workbench.read_only");
                }`);
replace('                  if (await belongsToSonettoWorkspace(sonettoBinding, cwd)) {',
  '                  if (sonettoBinding && await belongsToSonettoWorkspace(sonettoBinding, cwd)) {');
replace('                return command;\n              } } : {}),',
  '                return command && sonettoStdioRequested ? { ...command, filterLocalEnv: sonettoLocalEnv } : command;\n              } } : {}),');
const overlay=join(destination,'host-entry.ts');
if (installedPin) {
  source='import {resolveInstalledGateway,installedBindingRevision,confirmInstalledPairing} from "sonetto-gateway-layout";\n'+source;
  source=source.replaceAll('process.env.SONETTO_FUSED_STDIO === "1"', 'true');
  // External here means skip stock session preparation, including during first-run setup.
  // Returning it keeps native Settings/Host services available without starting an agent.
  replace('return sonettoManagedPredicate(await loadSonettoWorkbench())?.(cwd) ? "external" : sonettoLocalEnv;',
    'return "external";');
  replace('function loadSonettoWorkbench()', 'let installedRevision: string | undefined;\nfunction loadSonettoWorkbench()');
  replace('    if (file && process.env.SONETTO_FUSED_PROJECT === file) {', `    try {
      const selected = installedBindingRevision(file, process.env);
      await confirmInstalledPairing(selected, process.env.SONETTO_WORKBENCH_PAIRING_TOKEN);
      if (installedBindingRevision(file, process.env).revision !== selected.revision) return undefined;
      installedRevision = selected.revision;`);
  replace('    }\n    return sonettoWorkbench = file === undefined ? undefined : await readSonettoWorkbench(file);',
    '    } catch { installedRevision=undefined; return undefined; }');
  replace('                if (!target.workspaceIdentity?.trim()', `                if (!sonettoBinding?.projectHost || !installedRevision)
                  throw new Error("sonetto.workbench.setup_required");
                const assertRevision = () => {
                  const selected = installedBindingRevision(sonettoBinding.bindingFile, process.env);
                  if (selected.revision !== installedRevision) throw new Error("sonetto.workbench.setup_required");
                  return selected;
                };
                if (!target.workspaceIdentity?.trim()`);
  replace('                  const env = sonettoExternalEnv(sonettoBinding);', `                  await confirmInstalledPairing(assertRevision(), process.env.SONETTO_WORKBENCH_PAIRING_TOKEN);
                  assertRevision();
                  const env = sonettoExternalEnv(sonettoBinding);`);
  replace('                const command = resolveDefaultZCodeAgentCommand(target);',
    '                throw new Error("sonetto.workbench.workspace_unbound");');
  // Remove the now unreachable upstream command resolution tail in this build flavor.
  const tailStart=source.indexOf('                throw new Error("sonetto.workbench.workspace_unbound");');
  const tailEnd=source.indexOf('              } } : {}),',tailStart);
  if(tailEnd<0) throw Error('Unsupported installed command resolver');
  source=source.slice(0,tailStart)+'                throw new Error("sonetto.workbench.workspace_unbound");\n'+source.slice(tailEnd);
  replace('SONETTO_WORKBENCH_PAIRING_TOKEN: process.env.SONETTO_WORKBENCH_PAIRING_TOKEN };',
    `SONETTO_WORKBENCH_PAIRING_TOKEN: process.env.SONETTO_WORKBENCH_PAIRING_TOKEN,
      SONETTO_WORKBENCH_BINDING: binding.bindingFile,
      SONETTO_INSTALLED_BINDING_SHA256: process.env.SONETTO_INSTALLED_BINDING_SHA256,
      SONETTO_INSTALLED_WORKER_COPY: process.env.SONETTO_INSTALLED_WORKER_COPY };`);
  const verify='resolveInstalledGateway(resourcesPath, '+JSON.stringify(installedPin)+')';
  replace('resourcesPath ? resolve(resourcesPath, "..", "..", "app-server", "server.mjs") : ""', verify);
  replace('const helper = resolve(resourcesPath!, "tools", "runtime-host", "zcode-runtime-host.exe");',
    'assertRevision();\n                      '+verify+';\n                      const helper = resolve(resourcesPath!, "tools", "runtime-host", "zcode-runtime-host.exe");');
}
const configDir=hostOnly ? join(destination,'build-config/packages/desktop') : desktop;
if (hostOnly) {
  await mkdir(configDir,{recursive:true});
  await symlink(join(desktop,'scripts'),join(configDir,'scripts'),'junction');
  await symlink(join(checkout,'scripts'),join(destination,'build-config/scripts'),'junction');
  await symlink(join(checkout,'node_modules'),join(destination,'build-config/node_modules'),'junction');
  await symlink(join(desktop,'node_modules'),join(configDir,'node_modules'),'junction');
}
const config=join(configDir,'sonetto-project-host-'+process.pid+'.config.ts');
await writeFile(overlay,source);
const commandSource=join(desktop,'src/main/desktopCommandHandlers.ts');
const commandOverlay=join(destination,'desktop-command-handlers.ts');
const mainOverlay=join(destination,'main-entry.ts');
const mainSource=(await readFile(join(desktop,'src/main/index.ts'),'utf8')).replaceAll('\r\n','\n');
const shortcutAnchor='app.on("browser-window-created", (_event, win) => {';
if(mainSource.split(shortcutAnchor).length!==2) throw Error('Unsupported ZCode browser window startup');
await writeFile(mainOverlay,'import {installFusedWorkspaceShortcut, installAgentPresetChip} from "fused-project-picker";\n'+
  mainSource.replace(shortcutAnchor,'installFusedWorkspaceShortcut();\ninstallAgentPresetChip();\n'+shortcutAnchor));
const commands=(await readFile(commandSource,'utf8')).replaceAll('\r\n','\n');
const openAnchor='    case DesktopCommandIds.OpenWorkspace:\n';
if(commands.split(openAnchor).length!==2) throw Error('Unsupported ZCode desktop Open Workspace command');
await writeFile(commandOverlay,'import {openFusedWorkspace} from "fused-project-picker";\n'+commands.replace(openAnchor,
  openAnchor+'      if(process.env.SONETTO_FUSED_PICKER) return openFusedWorkspace(targetWindow);\n'));
const quoted=path=>JSON.stringify(path.replaceAll('\\','/'));
await writeFile(config,`import configs from ${quoted(join(desktop,'tsup.config.ts'))};
import {readFileSync} from 'node:fs';
const host=configs.find(c=>c.name==='host');
const main=configs.find(c=>c.name==='main');
const build={clean:false,onSuccess:undefined,outDir:${quoted(join(app,'out'))}};
export default [{...host,...build,esbuildPlugins:[...(host.esbuildPlugins??[]),{name:'project-host',setup(b){
b.onLoad({filter:/[\\\\/]src[\\\\/]host[\\\\/]index\\.ts$/},args=>({contents:readFileSync(${quoted(overlay)},'utf8'),loader:'ts',resolveDir:${quoted(join(desktop,'src/host'))}}));
b.onResolve({filter:/^(sonetto-gateway-layout|[.]\\/installed-gateway[.]mjs)$/},()=>({path:${quoted(join(import.meta.dirname,'../app-server/installed-gateway.mjs'))}}));
b.onResolve({filter:/^fused-project-host$/},()=>({path:'fusion',namespace:'project'}));
b.onResolve({filter:/^fused-project-gateway$/},()=>({path:${quoted(join(import.meta.dirname,'../app-server/project-gateway.ts'))}}));
// Load the gateway helper from this source tree, with package imports resolved from the native checkout.
b.onResolve({filter:/^[.]\\/project-artifact-reader[.]ts$/},args=>args.importer.endsWith('project-gateway.ts')?({path:${quoted(join(import.meta.dirname,'../app-server/project-artifact-reader.ts'))}}):null);
b.onLoad({filter:/project-(gateway|artifact-reader)[.]ts$/},args=>({contents:readFileSync(args.path,'utf8'),loader:'ts',resolveDir:${quoted(desktop)}}));
b.onResolve({filter:/^@zcode\\/shared\\/zcode-protocol-v4$/},args=>(args.importer==='fusion'||args.importer.endsWith('project-gateway.ts'))?({path:${quoted(join(checkout,'packages/shared/src/zcode-protocol-v4/index.ts'))}}):null);
b.onResolve({filter:/^project-projection$/},()=>({path:${quoted(join(import.meta.dirname,'project-projection.mjs'))}}));
b.onResolve({filter:/^project-surface$/},()=>({path:${quoted(join(import.meta.dirname,'project-surface.mjs'))}}));
b.onLoad({filter:/.*/,namespace:'project'},()=>({contents:readFileSync(${quoted(join(import.meta.dirname,'project-host.ts'))},'utf8'),loader:'ts',resolveDir:${quoted(desktop)}}));
b.onResolve({filter:/^fused-upstream-projection$/},()=>({path:${quoted(join(checkout,'apps/zcode-cli/packages/bootstrap/src/zcode-protocol-v4/projection-state.ts'))}}));
}}]}, {...main,...build,esbuildPlugins:[...(main.esbuildPlugins??[]),{name:'project-picker',setup(b){
b.onLoad({filter:/[\\\\/]desktopCommandHandlers\\.ts$/},()=>({contents:readFileSync(${quoted(commandOverlay)},'utf8'),loader:'ts',resolveDir:${quoted(join(desktop,'src/main'))}}));
b.onLoad({filter:/[\\\\/]src[\\\\/]main[\\\\/]index\\.ts$/},()=>({contents:readFileSync(${quoted(mainOverlay)},'utf8'),loader:'ts',resolveDir:${quoted(join(desktop,'src/main'))}}));
b.onResolve({filter:/^fused-project-picker$/},()=>({path:${quoted(join(import.meta.dirname,'project-picker.ts'))}}));
}}]}].filter(config=>!${hostOnly} || config.name==='host');`);
const localTsup=join(desktop,'node_modules/tsup/dist/cli-default.js');
const cli=(await lstat(localTsup).catch(()=>null))?localTsup:join(checkout,'node_modules/tsup/dist/cli-default.js');
const result=spawnSync(process.execPath,[cli,'--config',config],{cwd:desktop,stdio:'inherit',windowsHide:true,
  env:{...process.env,NODE_ENV:'production',ZCODE_ENV:hostOnly?'production':'test',ZCODE_TARGET_OS:'win32',ZCODE_TARGET_ARCH:'x64',GOMAXPROCS:'2'}});
await unlink(config);
if(result.status!==0) throw Error('ZCode Host build failed: '+(result.error??result.status));

if(hostOnly) {
  console.log(join(app,'out/host'));
  process.exit(0);
}

// 原生设置页的 gura 分组由 packages/ui 源码渲染。安装包里的 renderer 不含这些改动，
// 必须用同一 checkout 重新构建并替换产物，窗口才会加载到与本次 Host 对应的界面。
const vite=spawnSync(process.execPath,[join(checkout,'node_modules/vite/bin/vite.js'),'build'],{cwd:desktop,stdio:'inherit',windowsHide:true,
  env:{...process.env,NODE_ENV:'production',ZCODE_ENV:'test',ZCODE_TARGET_OS:'win32',ZCODE_TARGET_ARCH:'x64'}});
if(vite.status!==0) throw Error('ZCode renderer build failed: '+(vite.error??vite.status));
await cp(join(desktop,'out/renderer'),join(app,'out/renderer'),{recursive:true});
if(!await lstat(join(app,'out/renderer/index.html')).catch(()=>null))
  throw Error('Renderer output is missing index.html: '+join(app,'out/renderer'));
console.log(app);
