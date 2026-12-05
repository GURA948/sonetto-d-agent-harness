import { windowsWorkerCopy } from './runtime/windows-worker-copy.mjs';
import { matchesGuide } from './runtime/guide-steering.mjs';
import { runIsolatedRole } from './runtime/role-run.mjs';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { runAssistantWorkers } from './runtime/assistant-workers.mjs';
import { exportCheckpoint, importCheckpoint, portableBaseline } from './runtime/portable-checkpoint.mjs';
import { applyWorkspaceFileRewind, hasRecordedEdits, previewWorkspaceFileRewind, recordWorkspaceDelta, rollbackWorkspace } from './runtime/workspace-rollback.mjs';
import { openPhoneText, PHONE_TEXT_ACTION, teamDispatchTimeoutMs } from './runtime/project-action.mjs';
import { receiptModelText } from './workbench/activity.mjs';
import { captureProject } from './workbench/project-sync.mjs';
import { managedWorktreeWorker, verifyManagedWorktree } from './runtime/managed-worktree-worker.mjs';

const { positionals: [role, source, ...extra], values } = parseArgs({
  allowPositionals: true, options: { once: { type:'boolean' }, edit:{ type:'boolean' }, 'node-test':{ type:'string' } },
});
const { MUSE_HARNESS_PROJECT: project, MUSE_HARNESS_CHAT_URL: url, MUSE_HARNESS_WORKER_TOKEN: token } = process.env;
const generation = process.env.MUSE_HARNESS_WORKER_GENERATION;
if (!['Sonetto','Vertin'].includes(role) || !source || extra.length || !project || !token || !url)
  throw Error('Use chat-worker.mjs Sonetto|Vertin source [--once] [--edit] [--node-test file] with project, chat URL and worker token configured.');
if (project==='@secretaries' && !values.once && !process.env.MUSE_HARNESS_ASSISTANT_WORKER && process.env.MUSE_HARNESS_WINDOWS_DESKTOP!=='1')
  process.exit(await runAssistantWorkers(process.argv[1],process.argv.slice(2)));
const desktop = process.env.MUSE_HARNESS_WINDOWS_DESKTOP === '1';
if (desktop) {
  if (process.platform!=='win32' || role!=='Vertin') throw Error('The desktop worker must run on Vertin’s Windows host.');
  const probe=spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',
    `if ([Environment]::UserInteractive) { (Get-Process -Id ${process.pid}).SessionId }`],
    {encoding:'utf8',timeout:5000,windowsHide:true});
  if (probe.status!==0 || !/^[1-9]\d*$/.test(probe.stdout.trim()))
    throw Error('The desktop worker must start from a signed-in Windows desktop.');
}
const origin = new URL(url);
if (origin.protocol !== 'https:' && !(origin.protocol==='http:' && ['localhost','127.0.0.1','[::1]'].includes(origin.hostname))) throw Error('Use HTTPS or a local tunnel.');
const file = await realpath(source);
const root = process.env.MUSE_HARNESS_SESSION_ROOT;
const worktree=managedWorktreeWorker(process.env.SONETTO_WINDOWS_WORKTREE_SCOPE);
if (worktree && (role!=='Vertin' || !root || desktop || !project.startsWith('windows-') ||
    origin.protocol!=='http:' || origin.hostname!=='127.0.0.1' || values['node-test']))
  throw Error('The registered worktree worker environment is invalid.');
const worktreeProof=worktree && {version:1,executionScopeId:worktree.executionScopeId,proof:worktree.proof};
const { SONETTO_WINDOWS_WORKTREE_SCOPE:_worktreeSecret, ...executionEnv }=process.env;
let affinity;
if (root) {
  if (!isAbsolute(root)) throw Error('Use an absolute MUSE_HARNESS_SESSION_ROOT.');
  await mkdir(root,{recursive:true,mode:0o700});
  const statePath = await realpath(root);
  affinity = createHash('sha256').update(JSON.stringify([hostname(),statePath,file])).digest('hex');
}
const managedRoot = project==='@secretaries' && process.env.MUSE_HARNESS_ASSISTANT_WORKER==='1'
  ? process.env.MUSE_HARNESS_MANAGED_WORKSPACES : undefined;
const managesWorkspaces = Boolean(managedRoot && isAbsolute(managedRoot) && affinity && !desktop);
const managedIdleUntil = process.env.MUSE_HARNESS_MANAGED_ONCE==='1' ? Date.now()+15000 : Infinity;
const portable = !worktree && !!affinity && process.env.MUSE_HARNESS_PORTABLE_PROJECT === '1' && (await stat(file)).isDirectory();
const copyPublisher=!worktree && role==='Vertin' && !desktop && project!=='@secretaries'
  ? await windowsWorkerCopy(process.env.MUSE_HARNESS_WORKER_COPY_DESCRIPTOR,{project,workspace:file,affinity,generation}).catch(()=>undefined) : undefined;
const compactionVersion=!worktree && role==='Vertin' && !desktop && !!affinity && project!=='@secretaries' ? 1 : undefined;
const roleRuntimeVersion=compactionVersion && process.platform==='win32' ? 1 : undefined;
const noProjectKey=process.platform==='win32' && role==='Vertin' && project==='@secretaries' && !desktop && affinity &&
  process.env.MUSE_HARNESS_ASSISTANT_WORKER==='1' && ['127.0.0.1','localhost','[::1]'].includes(origin.hostname) &&
  /^[a-f0-9]{64}$/.test(process.env.SONETTO_ROLE_NO_PROJECT_KEY??'') ? process.env.SONETTO_ROLE_NO_PROJECT_KEY : undefined;
let worker = randomUUID();
let stopping = false, activeChild, activeRole;
function stop() {
  stopping = true;
  activeChild?.kill();
  activeRole?.abort();
}
process.once('SIGTERM',stop);
process.once('SIGINT',stop);
if (process.env.MUSE_HARNESS_ASSISTANT_WORKER==='1') process.once('disconnect',stop);
const runOptions = ['--chat-events'];
if (values.edit) runOptions.push('--edit');
if (values['node-test']) runOptions.push('--node-test',await realpath(values['node-test']));
async function post(path, data, signal, noProject=false) {
  const timeout = path.endsWith('/action') && data.operation==='assignTeamTask' ? teamDispatchTimeoutMs : 8000;
  const response = await fetch(new URL('/v1/harness/'+role+'/'+path,origin), { method:'POST', redirect:'error',
    headers:{ 'content-type':'application/json', authorization:'Bearer '+token,
      ...(noProject && noProjectKey ? {'x-sonetto-no-project-worker':noProjectKey} : {}) },
    body:JSON.stringify({ ...data,worker,...(worktreeProof ? {managedWorktree:worktreeProof} : {}) }),
    signal: signal ?? AbortSignal.timeout(timeout) });
  if (!response.ok) {
    const result=await response.json().catch(()=>undefined);
    const reason=typeof result?.error==='string' && /^[a-z][a-z0-9_]{0,63}$/.test(result.error) ? result.error : undefined;
    throw Object.assign(Error('Project chat returned HTTP '+response.status),{ status:response.status,reason });
  }
  return response.json();
}
async function runRole(job) {
  const noProject=job.scopeKind==='role_no_project';
  if (noProject && (!noProjectKey || job.roleNoProjectVersion!==1 || typeof job.roleNoProjectEpoch!=='string'))
    throw Error('Invalid role worker scope.');
  const controller=new AbortController();
  activeRole=controller;
  const event=(kind,data={})=>post(job.jobId+'/role-event/v1',
    {kind,attemptId:job.attemptId,nativeSessionId:job.nativeSessionId,
      ...(noProject ? {roleNoProjectEpoch:job.roleNoProjectEpoch} : {}),...data},undefined,noProject);
  let checking=false;
  const guard=setInterval(async()=>{
    if (checking || controller.signal.aborted) return;
    checking=true;
    try { await event('guard'); }
    catch { controller.abort(); }
    finally { checking=false; }
  },1500);
  guard.unref();
  try {
    let completion;
    try { completion=await runIsolatedRole(job,file,event,controller.signal); }
    catch (error) {
      await event('failed').catch(()=>{});
      throw error;
    }
    for (let attempt=0;;attempt++) {
      try { await event('complete',completion); break; }
      catch (error) {
        if ((error.status && error.status<500) || attempt>=3) throw error;
        await delay(400);
      }
    }
  } finally {
    clearInterval(guard);
    activeRole=undefined;
  }
}
function describe(event) {
  switch (event.event) {
    case 'delegated': return '已派发第 '+event.depth+' 层子代理 '+event.child.slice(0,8);
    case 'peer_delegated': return '已派发给 '+event.assistant+'，任务 '+event.turn.slice(0,8);
    case 'read': return (event.depth?'第 '+event.depth+' 层子代理 '+event.session.slice(0,8):'主助手')+' 已读取 '+(event.file ?? '项目文件')+'（第 '+event.start+' 行起）';
    case 'returned': return '第 '+event.depth+' 层子代理 '+event.child.slice(0,8)+' 回报（'+event.status+'）'+(event.reply?'\n'+event.reply:'');
    case 'edit': return (event.depth?'第 '+event.depth+' 层子代理 '+event.session.slice(0,8):'主助手')+' 已修改 '+event.file+'\n'+JSON.stringify(event.removed)+' → '+JSON.stringify(event.inserted);
    case 'create': return (event.depth?'第 '+event.depth+' 层子代理 '+event.session.slice(0,8):'主助手')+' 已创建 '+event.file+'\n'+event.inserted;
    case 'stale_edit': return '文件在读取后发生变化，本次修改已停止';
    case 'test': return '项目测试 '+event.file+' 已结束，退出码 '+event.exitCode+'\n'+event.output;
    default: return undefined;
  }
}
function marketProfile(value) {
  return process.platform==='win32' && role==='Vertin' && !desktop && project.startsWith('windows-') &&
    origin.protocol==='http:' && origin.hostname==='127.0.0.1' && process.env.SONETTO_DSH_MARKET_CONFIG &&
    typeof value==='string' && /^[0-9a-f]{64}$/.test(value) ? value : '';
}

async function run(job, profileId) {
  if (job.executionScopeId!==worktree?.executionScopeId) throw Error('The claimed job belongs to a different worktree.');
  if (worktree) await verifyManagedWorktree(file,worktree);
  const control = affinity && job.context ? await mkdtemp(join(tmpdir(),'sonetto-control-')) : undefined;
  const request = control ? join(control,'pause') : '';
  const subagentDirectory=control && job.subagentStopNonce ? join(control,'subagent-stop') : undefined;
  if (subagentDirectory) await mkdir(subagentDirectory,{mode:0o700});
  const journal = !worktree && values.edit && affinity && job.placement==='local' ? join(root,'edit-journals',job.id) : '';
  const portableJournal = portable && control && job.placement==='portable' ? join(root,'edit-journals',job.id) : '';
  // One stable receipt directory per worker root: receipt keys already include
  // session/target/input, so create and edit retries stay scoped to their
  // logical operation while ownership markers remain visible across jobs.
  const fileReceipts = values.edit && affinity ? join(root,'file-receipts') : '';
  let segmentStart;
  let seq = job.seq??0;
  let lastPing = 0;
  const inputs = job.attachments?.length || job.approvedPlan ? await mkdtemp(join(tmpdir(),'sonetto-job-inputs-')) : undefined;
  const readImages = (turnId, attachments = []) => Promise.all(attachments.map(({attachmentId}) =>
    post(job.id+'/image',{turnId,attachmentId})));
  async function deliver(data, path = job.id) {
    let failure;
    const attempts = path.endsWith('/action') && data.operation==='assignTeamTask' ? 1 : 8;
    for (let attempt=0; attempt<attempts; attempt++) {
      try { const response=await post(path,data); lastPing=Date.now(); return response; }
      catch(error) {
        if (error.status && error.status<500) throw error;
        failure=error;
        if (attempt+1<attempts) await delay(800);
      }
    }
    throw failure;
  }
  async function workspaceReceipt() {
    if (!segmentStart) return;
    try { return await recordWorkspaceDelta(portableJournal,file,segmentStart,control,job.seq??0); }
    catch (error) { console.error('Unable to save workspace rollback versions:',error.message); }
  }
  try {
    if (job.fileRewind) {
      const {source,phase,targets,fingerprint}=job.fileRewind;
      if (!control || !values.edit || !/^[0-9a-f-]{36}$/.test(source) ||
          !Array.isArray(targets) || !['preview','apply'].includes(phase) ||
          (phase==='apply' && !/^[0-9a-f]{64}$/.test(fingerprint))) throw Error('Invalid file rewind claim.');
      const directory = join(root,'edit-journals',source);
      let result;
      try {
        result = phase==='preview' ? await previewWorkspaceFileRewind(directory,file,targets)
          : await applyWorkspaceFileRewind(directory,file,targets,fingerprint);
      } catch {
        // 异常退出时无法断定所有文件处于预览前状态。保留待核对工单。
        result={preview:{canApply:false,safeFiles:[],unsafeFiles:[],ignoredFiles:[]},
          ...(phase==='apply' ? {applied:false,unresolved:true} : {}),
          response:phase==='apply' ? '应用工单未能确认文件状态，需要人工核对。' : '无法读取原 worker 的撤销日志。'};
      }
      const kind=phase==='preview'||result.applied ? 'completed' : 'failed';
      const response=result.response ?? (result.preview.canApply ? '文件撤销预览已完成。' : '原文件状态不可安全撤销。');
      await deliver({seq:++seq,kind,fileRewind:{...result,response}});
      console.log(JSON.stringify({id:job.id,role,status:kind,fileRewind:phase}));
      if (kind==='failed' && values.once) process.exitCode=1;
      return;
    }
    if (job.rollback) {
      let kind = 'completed', text;
      try {
        if (!control || !values.edit) throw Error('Rollback needs an editable worker with its original state directory.');
        const result = await rollbackWorkspace(join(root,'edit-journals',job.rollback.source),file,control);
        if (result.conflicts.length) kind = 'failed';
        text = '工作区回退 '+job.rollback.source+'。'+
          '已回退 '+result.restored.length+' 个文件，已是回退状态 '+result.unchanged.length+' 个文件。'+
          (result.conflicts.length ? '有重叠或并行改动的文件已保留：'+result.conflicts.join('、') : '其他文件和历史记录保留。');
      } catch (error) {
        kind = 'failed';
        text = '工作区回退未完成 · 无法恢复此任务已记录的改动。';
        console.error(error.message);
      }
      await deliver({seq:++seq,kind,text:text.slice(0,6500),nativeActivity:true});
      console.log(JSON.stringify({id:job.id,role,status:kind,rollback:job.rollback.source}));
      if (kind==='failed' && values.once) process.exitCode=1;
      return;
    }
    if (portableJournal) {
      try { segmentStart=await captureProject(file,join(control,'undo-before')); }
      catch (error) { console.error('Unable to capture workspace rollback base:',error.message); }
    }
    if (job.handoff) {
      if (!portable || !control) throw Error('The worker does not have an enrolled portable workspace.');
      let imported;
      try { imported = await importCheckpoint(file,control,job.handoff.workspace); }
      catch (error) {
        await deliver({seq:++seq,kind:'failed',nativeActivity:true,text:'接续失败 · 无法完整应用检查点的工作区改动'});
        throw error;
      }
      if (!imported) {
        await deliver({seq:++seq,kind:'declineTransfer'});
        return;
      }
      await deliver({seq:++seq,kind:'progress',text:'已核对并同步工作区，从对端检查点继续'});
    }
    await runSession();
  } finally {
    if (control) await rm(control,{recursive:true,force:true});
    if (inputs) await rm(inputs,{recursive:true,force:true});
  }

  async function runSession() {
    const phoneTextKey = job.phoneVirtualControl ? randomBytes(32) : undefined;
    const inputPath = job.attachments?.length ? join(inputs,'images.json') : undefined;
    if (inputPath) {
      try { await writeFile(inputPath,JSON.stringify(await readImages(job.id,job.attachments)),{mode:0o600}); }
      catch {
        await deliver({seq:++seq,kind:'failed',text:'无法核对原任务图片，未向模型提交本轮。'});
        return;
      }
    }
    const approvedPlanPath = job.approvedPlan && join(inputs,'approved-plan.json');
    if (approvedPlanPath) {
      try { await writeFile(approvedPlanPath,JSON.stringify(job.approvedPlan),{mode:0o600}); }
      catch {
        await deliver({seq:++seq,kind:'failed',text:'无法读取已批准的原计划，实施回合已停止。'});
        return;
      }
    }
    const base = portable && role==='Vertin' && job.placement==='portable' && control
      ? await portableBaseline(file,control,join(root,job.id+'-baseline.json')).catch(error=>{
        console.error('Unable to prepare workspace checkpoint:',error.message);
        return undefined;
      }) : undefined;
    const guideIndependentTask=job.guideIndependentTask===true;
    const guideBinding=job.guideVersion===1 && control && role==='Vertin' && !job.plan && !job.approvedPlan && !job.secretary &&
      !job.maintenance && (!job.projectManager || guideIndependentTask) && !job.managedPeer &&
      !job.deliveryFollowup && !job.handoff && !job.context.checkpoint
      ? {task:job.context.session,job:job.id,lease:worker,...(guideIndependentTask?{guideIndependentTask:true}:{})} : undefined;
    const stopProof=job.queueStopProof?.version===1 && job.context?.session &&
      /^[0-9a-f-]{36}$/.test(job.queueStopProof.launchNonce) &&
      (job.queueStopProof.generation===null || typeof job.queueStopProof.generation==='string') ? job.queueStopProof : undefined;
    const child = spawn(process.execPath,[fileURLToPath(new URL('./run.mjs',import.meta.url)),role,file,job.instruction,...runOptions],
      { stdio:['ignore','pipe','inherit','ipc'], windowsHide:true, env: { ...executionEnv,
        SONETTO_HARNESS_BOUNDED_WORKTREE:worktree ? JSON.stringify({directoryKey:worktree.directoryKey,
          worktreeRoot:worktree.worktreeRoot,repositoryDigest:worktree.repositoryDigest}) : '',
        MUSE_HARNESS_RECENT_TURNS: JSON.stringify(job.history ?? []),
        MUSE_HARNESS_SESSION_CLAIM: job.context ? JSON.stringify({...job.context,job:job.id}) : '', MUSE_HARNESS_PAUSE_REQUEST:request,
        MUSE_HARNESS_SUBAGENT_STOP:subagentDirectory ? JSON.stringify({directory:subagentDirectory,nonce:job.subagentStopNonce}) : '',
        MUSE_HARNESS_GUIDE_BINDING:guideBinding ? JSON.stringify(guideBinding) : '',
        MUSE_HARNESS_QUEUE_STOP_NONCE:stopProof?.launchNonce ?? '',
        MUSE_HARNESS_EDIT_JOURNAL:journal,
        MUSE_HARNESS_FILE_RECEIPTS:fileReceipts,
        MUSE_HARNESS_FILE_RECEIPT_OWNERS:fileReceipts,
        MUSE_HARNESS_JOB_IMAGES:inputPath ?? '',
        ...(typeof job.imageInput==='boolean' ? {MUSE_IMAGE_INPUT:job.imageInput?'1':'0',MUSE_IMAGE_TRIAL:'0'} : {}),
        ...(typeof job.imageOffload==='boolean' ? {MUSE_IMAGE_OFFLOAD:job.imageOffload?'1':'0'} : {}),
        MUSE_HARNESS_AGENT_PRESET:job.agentPreset ?? '',
        SONETTO_DSH_MARKET_PROFILE_ID:job.secretary || job.managedPeer || job.paperclipTeam || job.maintenance ? '' : marketProfile(profileId),
        MUSE_LLM_MODEL:job.model ?? process.env.MUSE_LLM_MODEL,
        ...(job.model ? {MUSE_LLM_MODELS:job.model} : {}),
        MUSE_HARNESS_REASONING:job.reasoningLevel ?? process.env.MUSE_HARNESS_REASONING,
        MUSE_HARNESS_FEEDBACK_ENABLED:job.feedback ? '1' : '',
        MUSE_HARNESS_ASSISTANT_CHATS:job.assistantChats ? '1' : '',
        MUSE_HARNESS_CAN_CREATE_PROJECT:job.canCreateProject ? '1' : '',
        MUSE_HARNESS_TEAM_CATALOG_MANAGEMENT:job.manageTeamCatalog ? '1' : '',
        MUSE_HARNESS_TEAM_WORK_TOOLS:job.teamWorkTools==='leader' || job.teamWorkTools==='sonetto' ? job.teamWorkTools : '',
        MUSE_HARNESS_SKILLS:job.skillCatalog ? JSON.stringify({catalog:job.skillCatalog,reviews:job.skillReviews??[]}) : '',
        MUSE_HARNESS_ASSISTANT_NOTE:job.assistantNote ? JSON.stringify(job.assistantNote) : '',
        MUSE_HARNESS_PROJECT_MANAGER:job.projectManager ? '1' : '', MUSE_HARNESS_MANAGED_PEER:job.managedPeer ? '1' : '',
        MUSE_HARNESS_PAPERCLIP_TEAM:job.paperclipTeam ? '1' : '',
        MUSE_HARNESS_PHONE_VIRTUAL_CONTROL:job.phoneVirtualControl ? '1' : '',
        MUSE_HARNESS_PHONE_TEXT_KEY:phoneTextKey?.toString('base64url') ?? '',
        MUSE_HARNESS_SECRETARY:job.secretary ? '1' : '', MUSE_HARNESS_SUBAGENT_DEPTH:job.subagentDepth ?? '',
        MUSE_HARNESS_DELIVERY_FOLLOWUP:job.deliveryFollowup ? '1' : '',
        MUSE_HARNESS_MAINTENANCE_JOB:job.maintenance ? '1' : '',
        MUSE_HARNESS_PLAN:job.plan ? '1' : '',
        MUSE_HARNESS_APPROVED_PLAN:approvedPlanPath ?? '',
        MUSE_HARNESS_HANDOFF: job.handoff ? JSON.stringify(job.handoff.completed.slice(-12).map(({name,input,output,failed})=>({
          name,input:input?.slice(0,450),output:output?.slice(0,1100),failed}))) : '' } });
    activeChild = child;
    if (stopping) child.kill();
    let trace, outcome, nativeSession, nativeSessionId, nativeLineage, stoppedLineage, closed=false, lineIndex=0, actionLines=0, lastPulse=0, pauseRequested=false, toolsStarted=false, changedState=false;
    const activity = [];
    const phoneCalls = new Map();
    const backgroundUpdates = [];
    const inputReplies = [];
    let reportedGuideWindow,guideClosed=false;
    const currentGuideWindow=()=>reportedGuideWindow?.session===nativeSessionId ? reportedGuideWindow : undefined;
    const guideReceipts=[],guidesSent=new Map();
    let subagentLine=0,subagentMailboxActive=Boolean(subagentDirectory);
    async function unreadSubagentEvents() {
      if (!subagentMailboxActive) return [];
      try {
        const journal=await readFile(join(subagentDirectory,'events.jsonl'),'utf8');
        return journal.split('\n').slice(subagentLine,-1).slice(0,128).map(line=>JSON.parse(line));
      } catch (error) {
        if (error.code!=='ENOENT') {
          subagentMailboxActive=false;
          console.error('Unable to read the private subagent stop mailbox.');
        }
        return [];
      }
    }
    let requestedStop=false,cleanRunStop=false,endedByAuthority=false;
    child.on('message',record=>{
      if(requestedStop && record?.queueStopped===stopProof?.launchNonce) {
        cleanRunStop=true;
        stoppedLineage=record.nativeLineage;
      }
      if(!guideBinding || !record) return;
      const w=record.guideWindow;
      if(w && !reportedGuideWindow && !guideClosed && matchesGuide(w,{...w,...guideBinding})) reportedGuideWindow=w;
      if(matchesGuide(record.guideClosed,reportedGuideWindow)) guideClosed=true;
      const guideWindow=currentGuideWindow();
      const r=record.guideReceipt;
      if(matchesGuide(r,guideWindow) && guidesSent.has(r.id) &&
         ['admitted','sent','consumed','rejected','unknown','notDispatched'].includes(r.state) &&
         (r.state!=='consumed' || Number.isSafeInteger(r.seq) && r.seq>=0)) {
        const state=r.state==='notDispatched' && job.guideQueueFallbackVersion!==1 ? 'rejected' : r.state;
        guideReceipts.push({id:r.id,state,...(state==='consumed'?{eventSeq:r.seq}:{})});
      }
    });
    const sentInputs = new Set();
    let liveInput = false, sealInput = false;
    let runExit,runError=false;
    const stopped = new Promise((resolve) => {
      child.once('error',()=>{ runError=true; closed=true; resolve(); });
      child.once('close',(code,signal)=>{ runExit={code,signal}; closed=true; resolve(); });
    });
    createInterface({ input:child.stdout }).on('line',line=>{
      try {
        const record=JSON.parse(line);
        if(record.trace) { trace=record.trace; nativeSessionId=record.sessionId; }
        if(record.nativeSession) { nativeSession=record.nativeSession; nativeLineage=record.nativeLineage; }
        if(record.status) outcome=record;
        if(record.inputReady) liveInput=true;
        if(record.inputIdle) sealInput=true;
        if(record.inputReply) inputReplies.push(record.inputReply);
        if (Number.isInteger(record.backgroundIdle) && record.backgroundIdle>0)
          backgroundUpdates.push('主会话已结束当前回合，后台仍有 '+record.backgroundIdle+' 项子任务运行');
        if (typeof record.backgroundMessage==='string' && /^[0-9a-f-]{36}$/.test(record.backgroundMessage))
          backgroundUpdates.push('主会话收到子代理 '+record.backgroundMessage.slice(0,8)+' 的消息');
        if (record.compaction?.sessionId===nativeSessionId && typeof record.compaction.failed==='boolean')
          backgroundUpdates.push(record.compaction.failed ? '本轮上下文压缩失败，继续使用原上下文' : '已保存上下文摘要，沿原会话继续');
        if (record.activity?.kind==='toolStart') {
          toolsStarted=true;
          if (!['read_project_lines','list_project_files','recall_role_memory','list_assistant_chats','read_assistant_chat','read_harness_skill'].includes(record.activity.name)) changedState=true;
        }
        if(record.activity && job.nativeActivity) activity.push(record.activity);
      } catch { /* CLI diagnostics use stderr. */ }
    });
    try {
      for (;;) {
        if (stopping) break;
        const finished=closed;
        const sealing = sealInput;
        const guideWindow=currentGuideWindow();
        for (const reply of inputReplies.splice(0)) await deliver({seq:++seq,kind:'inputReply',...reply});
        for(const receipt of guideReceipts.splice(0)) await deliver({seq:++seq,kind:'guideReceipt',window:guideWindow,...receipt});
        const subagentEvents=await unreadSubagentEvents();
        if (subagentEvents.length || !finished && (sealing || (liveInput || request ? Date.now()-lastPulse>1500 : Date.now()-lastPing>10000))) {
          const {pause,inputs,sealed,guides,subagentStops} = await deliver({kind:'heartbeat',liveInput,sealInput:sealing || finished,
            ...(subagentMailboxActive ? {subagentControl:{nonce:job.subagentStopNonce,events:subagentEvents}} : {}),
            ...(guideBinding ? {guideWindow:!guideClosed && !sealing && !pauseRequested ? guideWindow??null : null} : {})});
          subagentLine+=subagentEvents.length;
          lastPulse = Date.now();
          if (request && pause && !pauseRequested) {
            await writeFile(request+'.tmp',pause,{mode:0o600});
            await rename(request+'.tmp',request);
            pauseRequested = true;
          }
          if (child.connected) {
            if (subagentMailboxActive && !finished && !pauseRequested && !sealing && !stopping) {
              try {
                for (const item of subagentStops??[]) {
                  if (item.nonce!==job.subagentStopNonce || !/^[0-9a-f-]{36}$/.test(item.commandId) ||
                      !['offer','permit'].includes(item.stage)) continue;
                  const input=join(subagentDirectory,item.commandId+'.'+item.stage);
                  await writeFile(input+'.tmp',JSON.stringify(item),{mode:0o600});
                  await rename(input+'.tmp',input);
                }
              } catch {
                subagentMailboxActive=false;
                console.error('Unable to deliver through the private subagent stop mailbox.');
              }
            }
            for(const item of Array.isArray(guides)?guides.slice(0,8):[]) {
              if(!guideBinding || !matchesGuide(item,guideWindow) || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(item.id)) continue;
              if(guideClosed || sealing || pauseRequested || stopping) {
                guideReceipts.push({id:item.id,state:'rejected'});continue;
              }
              if(guidesSent.has(item.id)) {
                if(guidesSent.get(item.id)!==item.message) guideReceipts.push({id:item.id,state:'rejected'});
                continue;
              }
              guidesSent.set(item.id,item.message);
              await new Promise((resolve,reject)=>child.send({guide:item},error=>error?reject(error):resolve()));
            }
            for (const input of inputs??[]) {
              if (input.delivery!==undefined || input.generation!==undefined || sentInputs.has(input.id)) continue;
              sentInputs.add(input.id);
              let images;
              try { images=await readImages(input.id,input.attachments); }
              catch {
                await deliver({seq:++seq,kind:'inputReply',input:input.id,failed:true,text:'无法核对原消息图片，未向模型提交这条消息。'});
                continue;
              }
              await new Promise((resolve,reject)=>child.send({input:{...input,images}},error=>error?reject(error):resolve()));
            }
            if (sealing) {
              sealInput=false;
              await new Promise((resolve,reject)=>child.send({sealed:sealed!==false},error=>error?reject(error):resolve()));
            }
          }
        }
        for (const {createdFileResult,...item} of activity.splice(0)) {
          await deliver({seq:++seq,kind:'activity',activity:item,
            ...(createdFileResult && affinity ? {fileArtifactAffinity:affinity} : {})});
        }
        for (const text of backgroundUpdates.splice(0)) await deliver({seq:++seq,kind:'progress',text});
        if(trace) {
          let text='';
          try { text=await readFile(trace,'utf8'); } catch(error) { if(error.code!=='ENOENT') throw error; }
          const lines=text.split('\n').slice(0,-1);
          while(lineIndex<lines.length) {
            const event=JSON.parse(lines[lineIndex]);
            if (event.event==='model_phase') {
              // Only the original foreground task owns a mobile preview. Appended inputs and
              // delegated sessions retain their own settled receipts.
              const draft=event.activity?.kind==='assistantDraft';
              const reasoning=event.activity?.kind==='modelReasoning';
              const rootPreview=(draft || reasoning) && !sentInputs.size && typeof nativeSessionId==='string' &&
                typeof event.activity.id==='string' && event.activity.id.startsWith(nativeSessionId+(draft?'/answer/':'/model/'));
              if (job.nativeActivity && (!draft || rootPreview)) {
                await deliver({seq:++seq,kind:'activity',activity:event.activity,
                  ...(rootPreview && job.assistantDraftClaim ? {assistantDraftProof:{
                    claimId:job.assistantDraftClaim, rootSessionId:nativeSessionId,
                  }} : {})});
              }
              lineIndex++;
              continue;
            }
            actionLines++;
            if (event.event!=='read') changedState=true;
            const message=describe(event);
            const feedbackAction=event.operation==='reportFeedback';
            if (job.phoneVirtualControl && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(event.id)) {
              if (event.event==='project_phone_cancel') phoneCalls.get(event.id)?.abort();
              if (event.event==='project_phone' && !finished && !phoneCalls.has(event.id)) {
                const call=new AbortController();
                phoneCalls.set(event.id,call);
                const path=trace+'.'+event.id+'.receipt';
                // Leave the loop free to heartbeat and accept cancellation while awaiting the owner.
                void (async () => {
                  let reply;
                  try {
                    const payload = event.sealedText === undefined ? event.payload : openPhoneText(event.id,event.sealedText,phoneTextKey);
                    if (event.sealedText === undefined && payload?.action === PHONE_TEXT_ACTION)
                      throw Object.assign(Error('invalid_phone_request'),{reason:'invalid_phone_request'});
                    const {action,params,timeoutMs}=payload ?? {};
                    const value=await post(job.id+'/phone',{id:event.id,action,params,timeoutMs},
                      AbortSignal.any([call.signal,AbortSignal.timeout(150000)]));
                    reply={ok:true,value};
                  } catch(error) {
                    reply={ok:false,error:error.reason ?? 'phone_result_unknown: 没有收到可信回执，请先核对状态，勿重试。'};
                  }
                  if (call.signal.aborted) return;
                  await writeFile(path+'.tmp',JSON.stringify(reply),{mode:0o600});
                  await rename(path+'.tmp',path);
                })().catch(()=>{});
              }
            }
            if (event.event==='project_action' && (feedbackAction ? job.feedback : job.projectManager || job.secretary) &&
                /^[0-9a-f-]{36}$/.test(event.id)) {
              const path=trace+'.'+event.id+'.receipt';
              let reply;
              try {
                const value=feedbackAction ? await deliver(event.payload,job.id+'/feedback')
                  : await deliver({id:event.id,operation:event.operation,payload:event.payload,
                    ...(job.teamWorkTools ? {teamWorkVersion:1} : {})},job.id+'/action');
                reply={ok:true,value};
              } catch(error) {
                reply={ok:false,error:error.reason==='team_already_delivered'
                  ? '此项目已交付团队任务。每个项目仅接受一次成功交付。'
                  : error.reason==='team_invalidation_pending' ? '上一条团队任务正在作废，请稍后重新派工。'
                  : error.status && error.status<500
                  ? 'The coordinator rejected the project action (HTTP '+error.status+(error.reason ? ', '+error.reason : '')+').'
                  : 'The coordinator did not confirm the action. Read back the existing receipt before trying again.'};
              }
              await writeFile(path+'.tmp',JSON.stringify(reply),{mode:0o600});
              await rename(path+'.tmp',path);
            }
            if (job.nativeActivity && ['delegated','returned'].includes(event.event)) {
              const completed=event.event==='returned';
              await deliver({seq:++seq,kind:'activity',activity:{
                kind:completed?'subagentEnd':'subagentStart',id:'child/'+event.child,
                name:'Employee',text:completed?(event.reply??message):event.instruction,
                title:event.title,parentToolCallId:event.parentToolCallId,
                failed:completed && event.status!=='completed',
              }});
            }
            if(message) await deliver({ seq:++seq,kind:'progress',text:message });
            lineIndex++;
          }
        }
        if(finished && subagentEvents.length<128) break;
        await delay(400);
      }
      if (stopping) return;
      if (outcome?.status === 'checkpoint' && pauseRequested) {
        if (worktree) {
          await deliver({seq:++seq,kind:'failed',nativeActivity:true,text:'已停止子工作树任务，请核对原工作树后明确继续。'});
          return;
        }
        const transfer = base && outcome.pause==='foreground' ? await exportCheckpoint(file,control,base).catch(error=>{
          console.error('Unable to export workspace checkpoint:',error.message);
          return undefined;
        }) : undefined;
        const receipt = {seq:++seq,kind:'checkpoint',checkpoint:outcome.checkpoint,pause:outcome.pause,transfer,
          workspaceSnapshot:await workspaceReceipt()};
        try { await deliver(receipt,transfer ? job.id+'/checkpoint' : job.id); }
        catch (error) {
          if (!transfer || ![404,413].includes(error.status)) throw error;
          await deliver({...receipt,transfer:undefined});
        }
        console.log(JSON.stringify({id:job.id,role,status:'checkpoint',events:seq,nativeSession}));
        return;
      }
      const ok=outcome?.status==='completed' && outcome.text?.trim();
      const stoppedStatus=['cancelled','interrupted'].includes(outcome?.status) ? outcome.status : undefined;
      const statusText=ok?'任务完成':stoppedStatus==='cancelled'?'任务已停止':stoppedStatus==='interrupted'?'任务中断'
        :'任务失败 · '+(outcome?.reason??'执行器已退出');
      const modelText=receiptModelText(outcome?.text??'');
      const {requeued}=await deliver({seq:++seq,kind:ok?'completed':'failed',nativeActivity:job.nativeActivity,
        beforeTools:outcome?.status==='failed' && outcome.reason==='error' && !!trace && !toolsStarted && actionLines===0,
        readOnlyFailure:outcome?.status==='failed' && outcome.reason==='error' && !!trace && !changedState,
        hasRecordedEdits:!!(ok && journal && await hasRecordedEdits(journal)),
        workspaceSnapshot:ok ? await workspaceReceipt() : undefined,
        text:outcome?.text && modelText!==outcome.text ? statusText+'（正文超过单条回执容量，仅显示已保存部分）' : statusText,
        stoppedStatus,modelText,...(ok && job.queueStopProof?.nativeLineageVersion===1 ? {nativeLineage} : {})});
      console.log(JSON.stringify({id:job.id,role,status:ok?'completed':requeued?'requeued':'failed',events:seq,nativeSession}));
      if(!ok && !requeued && values.once) process.exitCode=1;
    } catch(error) {
      endedByAuthority=error.status===409 && error.reason==='job_ended';
      throw error;
    } finally {
      for (const call of phoneCalls.values()) call.abort();
      if (endedByAuthority && stopProof && !stopping && !closed && child.connected) {
        requestedStop=true;
        child.send({stopQueueRun:stopProof.launchNonce},error=>{ if(error) runError=true; });
        await Promise.race([stopped,delay(16_000,undefined,{ref:false})]);
      }
      if(!closed) child.kill();
      await stopped;
      activeChild = undefined;
      if (cleanRunStop && !stopping && !runError && !child.killed && runExit?.code===0 && runExit.signal===null) {
        try {
          await deliver({sessionId:job.context.session,launchNonce:stopProof.launchNonce,generation:stopProof.generation,
            proofVersion:1,...(stopProof.nativeLineageVersion===1 ? {nativeLineage:stoppedLineage} : {})},job.id+'/exit-receipt');
        } catch (error) { console.error('Unable to confirm the original queue worker exit:',error.message); }
      }
    }
  }
}
async function compact(claim, profileId) {
  const {version,commandId,sessionId,launchNonce,context,agentPreset}=claim;
  const id=/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
  if (compactionVersion!==1 || version!==1 || claim.affinity!==affinity || !id.test(commandId) ||
      !id.test(sessionId) || !id.test(launchNonce) || context?.job!==commandId || context.session!==sessionId ||
      typeof claim.model!=='string' || !claim.model ||
      context.requirePrevious!==true || !['standard','minimal'].includes(agentPreset))
    throw Error('Invalid original compaction claim.');
  const child=spawn(process.execPath,[fileURLToPath(new URL('./run.mjs',import.meta.url)),'--manual-compaction',role,file],{
    stdio:['ignore','pipe','inherit','ipc'],windowsHide:true,env:{...process.env,
      MUSE_HARNESS_SESSION_CLAIM:JSON.stringify(context),MUSE_HARNESS_ASSISTANT_WORKER:'',
      MUSE_HARNESS_COMPACTION_NONCE:launchNonce,MUSE_HARNESS_AGENT_PRESET:agentPreset,
      SONETTO_DSH_MARKET_PROFILE_ID:marketProfile(profileId),
      MUSE_LLM_MODEL:claim.model,MUSE_LLM_MODELS:claim.model,
      MUSE_HARNESS_REASONING:claim.reasoningLevel ?? ''},
  });
  activeChild=child;
  let output='', isolated=false, spawned=true;
  child.stdout.setEncoding('utf8').on('data',chunk=>{
    if (output.length<=8192) output+=chunk;
  });
  child.on('message',message=>{ if (message?.manualCompactionIsolated===launchNonce) isolated=true; });
  child.once('error',()=>{ spawned=false; });
  const closed=new Promise(resolve=>child.once('close',(...exit)=>resolve(exit)));
  const polling=new AbortController();
  const stopWatch=claim.queueVersion===1 ? (async()=>{
    while(!polling.signal.aborted) {
      try {
        const status=await post(commandId+'/compact-status',{launchNonce},polling.signal);
        if (status.stop && child.connected) {
          child.send({manualCompactionStop:launchNonce},()=>{});
        }
      } catch { /* Only an authorized Stop changes execution. */ }
      await delay(450,undefined,{signal:polling.signal}).catch(()=>{});
    }
  })() : undefined;
  const [code,signal]=await closed;
  polling.abort();
  await stopWatch;
  activeChild=undefined;
  const data={version,sessionId,launchNonce,affinity,generation:generation??null,isolated:spawned && isolated};
  if (data.isolated && code===0 && signal===null && !child.killed && output.length<=8192) {
    try { data.proof=JSON.parse(output).manualCompaction; } catch { /* The original outcome stays unknown. */ }
  }
  for (let attempt=0;;attempt++) {
    try { await post(commandId+'/compact-exit',data); break; }
    catch (error) {
      if ((error.status && error.status<500) || attempt>=7) throw error;
      await delay(800);
    }
  }
}

while (!stopping) {
  let claimed;
  if (worktree) await verifyManagedWorktree(file,worktree);
  try { claimed=await post('claim',worktree ? {project,generation,affinity} : {project,generation,affinity,portable,desktop:desktop || undefined,queueStopProofVersion:1,
    compactionVersion,queueCompactionVersion:compactionVersion,roleRuntimeVersion,roleExperienceVersion:roleRuntimeVersion,
    roleWorkflowVersion:roleRuntimeVersion,roleNoProjectVersion:noProjectKey ? 1 : undefined,
    roleNoProjectExperienceVersion:noProjectKey ? 1 : undefined,
    teamWorkVersion:process.platform==='win32' && !desktop ? 1 : undefined,
    subagentStopVersion:process.platform==='win32' && role==='Vertin' && affinity && !desktop ? 1 : undefined,
    ...(copyPublisher ? {workerCopy:copyPublisher.request()} : {}),
    ...(compactionVersion ? {compactionModel:process.env.MUSE_LLM_MODEL,
      compactionReasoning:process.env.MUSE_HARNESS_REASONING || undefined} : {}),
    fileRewind:values.edit && !!affinity || undefined,
    managesWorkspaces:managesWorkspaces || undefined},undefined,Boolean(noProjectKey)); }
  catch(error) {
    if (error.status===403 && error.reason==='worker_binding' && process.platform==='win32' &&
        role==='Vertin' && !worktree && !desktop && affinity && project.startsWith('windows-')) {
      console.error('Windows project worker stopped: directory binding is no longer valid.');
      process.exitCode=1;
      break;
    }
    if (error.status && error.status<500) throw error;
    await delay(1500);
    continue;
  }
  await copyPublisher?.observe(claimed).catch(()=>{});
  if(!claimed.job && !claimed.compact && !claimed.roleTask) {
    if (Date.now()>=managedIdleUntil) break;
    await delay(750);
    continue;
  }
  if(stopping) break;
  try {
    if (worktree && (claimed.compact || claimed.roleTask)) throw Error('A worktree worker only accepts its own conversation tasks.');
    if (claimed.compact) await compact(claimed.compact,claimed.marketProfileId);
    else if (claimed.roleTask) await runRole(claimed.roleTask);
    else await run(claimed.job,claimed.marketProfileId);
  }
  catch (error) {
    console.error(error.message);
    if (values.once) process.exitCode = 1;
    // This attempt may have executed tools before its last receipt was lost.
    // A new identity cannot reclaim the old attempt and start the instruction again.
    worker = randomUUID();
  }
  if(values.once) break;
}
if (process.env.MUSE_HARNESS_MANAGED_ONCE==='1' && process.connected) process.disconnect();
