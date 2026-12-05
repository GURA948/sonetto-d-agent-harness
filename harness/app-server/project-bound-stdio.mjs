// Managed project-bound stdio transport for the selected project H session.
// server.mjs selects this file only when SONETTO_FUSED_STDIO=1 (explicit acceptance mode).
// Deployment contract: project-gateway.bundle.mjs is a fixed sibling of THIS packaged file,
// resolved as new URL('./project-gateway.bundle.mjs', import.meta.url). Executable code is never
// loaded from the binding directory; SONETTO_FUSED_PROJECT is read as JSON data only.
// Managed stdout is protocol-only: the shared gateway's legacy debug log is disabled below.
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createProjectTopicBridge } from './project-topic-bridge.mjs';
import { assertManagedOperationAllowed } from './managed-closures.mjs';

// Verified upstream value: packages/shared/src/zcode-protocol-v4/core.ts:8 (V4_WIRE_PROTOCOL_VERSION).
const WIRE_VERSION = 3;
// Forward only the managed actions owned by H. The queue policy write also requires an explicit
// versioned Continue intent before it can reach the task reader.
const MANAGED_COMMAND_TYPES = new Set(['sendText', 'compact', 'setAutoDrain', 'deleteQueueItem', 'reorderQueueItem', 'sendQueuedNow', 'lockQueueItemEdit', 'editQueueItem', 'releaseQueueItemEdit', 'setFollowupMode', 'editUserQuery', 'resolveInteraction', 'stop', 'stopSubagent', 'switchModelConfig', 'retryTurn', 'setAssistantFeedback', 'forkAssistant', 'applyFileRewind']);
const ASSISTANT_METHOD_PREFIX='v4/managedAssistantSessions/';
const MARKET_METHOD_PREFIX='v4/managedPluginMarket/';
const QUEUE_EDIT_COMMAND_TYPES = new Set(['lockQueueItemEdit','editQueueItem','releaseQueueItemEdit']);
const UPLOADS = new Map(['Begin', 'Chunk', 'Commit', 'Abort'].map((name) => ['v4/attachment/' + name.toLowerCase(), name]));
const BUNDLE_URL = new URL('./project-gateway.bundle.mjs', import.meta.url);
const BUNDLE_FILE = fileURLToPath(BUNDLE_URL);
const STARTUP_CODES = new Set(['binding_path_not_absolute', 'binding_missing', 'binding_not_file',
  'binding_json_invalid', 'bundle_missing', 'bundle_invalid', 'binding_rejected']);

// Fixed codes only: no gateway exception text reaches stderr, stdout or the RPC client.
function fail(code) {
  process.stderr.write('project-bound: ' + code + '\n');
  process.exitCode = 1;
}

const REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const TASK_SESSION_ID = /^sess_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const normalizePath = (value) => String(value).split('\\').join('/').toLowerCase();

// Binding is data only. The module always comes from the fixed sibling bundle above.
async function openBoundHost(env) {
  const binding = env.SONETTO_FUSED_PROJECT ?? '';
  if (!isAbsolute(binding)) throw Error('binding_path_not_absolute');
  let info;
  try { info = statSync(binding); } catch { throw Error('binding_missing'); }
  if (!info.isFile()) throw Error('binding_not_file');
  try { JSON.parse(await readFile(binding, 'utf8')); } catch { throw Error('binding_json_invalid'); }
  if (!existsSync(BUNDLE_FILE)) throw Error('bundle_missing');
  let module;
  try { module = await import(BUNDLE_URL.href); } catch { throw Error('bundle_invalid'); }
  if (typeof module.openProjectHost !== 'function' || typeof module.parseCommandEnvelope !== 'function'
    || typeof module.commandAckSchema?.parse !== 'function'
    || typeof module.queueSendNowIntentSchema?.safeParse !== 'function'
    || typeof module.sessionAdmissionChoiceSchema?.safeParse !== 'function'
    || typeof module.managedAssistantSchemas?.list?.safeParse !== 'function'
    || typeof module.commandsQueryParamsSchema?.parse !== 'function'
    || typeof module.commandsQueryResultSchema?.parse !== 'function'
    || typeof module.zcodeRuntimeCapabilitiesSchema?.parse !== 'function'
    || typeof module.zcodeRuntimeCapabilitiesParamsSchema?.parse !== 'function'
    || typeof module.zcodeSessionListParamsSchema?.parse !== 'function'
    || typeof module.zcodeSessionListResultSchema?.parse !== 'function') throw Error('bundle_invalid');
  if (!Number.isSafeInteger(module.PROTOCOL_V4_LIMITS?.maxFrameBytes) || module.PROTOCOL_V4_LIMITS.maxFrameBytes <= 0) throw Error('bundle_invalid');
  for (const name of UPLOADS.values()) {
    if (!module['v4Attachment' + name + 'ParamsSchema']?.safeParse || !module['v4Attachment' + name + 'ResultSchema']?.parse)
      throw Error('bundle_invalid');
  }
  if (typeof module.v4AttachmentReadParamsSchema?.safeParse !== 'function'
    || typeof module.v4AttachmentReadResultSchema?.parse !== 'function'
    || typeof module.v4ConversationFileChangesParamsSchema?.safeParse !== 'function'
    || typeof module.v4ConversationFileChangesResultSchema?.parse !== 'function'
    || typeof module.v4ConversationPlansParamsSchema?.safeParse !== 'function'
    || typeof module.v4ConversationPlansResultSchema?.parse !== 'function') throw Error('bundle_invalid');
  try { return { host: await module.openProjectHost(binding, { managed: true }), api: module }; }
  catch { throw Error('binding_rejected'); }
}

// Native conversation subscribe always carries buildWorkspaceRef(params) (zcodeAgentService.ts:7035-7064):
// workspacePath must realpath-match the bound project; remote workspaces and foreign paths are refused.
function acceptedWorkspace(params, host) {
  const ref = params?.workspace;
  if (!ref || typeof ref !== 'object' || Array.isArray(ref)) return false;
  if (typeof ref.workspacePath !== 'string' || ref.workspacePath.trim() === '') return false;
  if (typeof ref.workspaceKey !== 'string' || ref.workspaceKey.trim() === '') return false;
  if (ref.remoteSessionId !== undefined) return false;
  if (ref.workspaceIdentity !== undefined
    && (typeof ref.workspaceIdentity !== 'string' || ref.workspaceIdentity.trim() === '')) return false;
  let actual;
  try { actual = realpathSync(ref.workspacePath); } catch { return false; }
  return normalizePath(actual) === normalizePath(host.workspacePath);
}

export async function runProjectBoundStdio(env = process.env) {
  // The shared gateway console.logs raw snapshot JSON when SONETTO_PROJECT_DEBUG=1.
  // Managed frames must stay protocol-only, so disable that legacy path here (gateway untouched).
  process.env.SONETTO_PROJECT_DEBUG = '0';
  const attemptId = randomUUID();
  const databaseId = createHash('sha256').update(String(env.SONETTO_FUSED_PROJECT ?? '')).digest('hex');
  let sequence = 0;
  const send = (message) => process.stdout.write(JSON.stringify(message) + '\n');
  const respond = (id, result) => send({ id, result });
  const respondError = (id, code, message) => send({ id, error: { code, message } });
  const notify = (method, params) => send({ method, params });
  // Same schema as the legacy app-server handshake; this path opens no session database.
  const storageState = (phase) => notify('startup/storageState', { schemaVersion: 1, attemptId,
    sequence: ++sequence, databaseId, databaseKind: 'session', phase, elapsedMs: 0,
    migration: { kind: 'none', executedCount: 0, committedCount: 0 } });

  storageState('checking');
  let bound;
  try { bound = await openBoundHost(env); }
  catch (error) { fail(STARTUP_CODES.has(error?.message) ? error.message : 'startup_failed'); return; }
  const { host, api } = bound;
  const installedWorktreeFork=env.SONETTO_FUSED_WORKTREE_FORK_VERSION==='1' &&
    /^[0-9a-f]{64}$/.test(env.SONETTO_INSTALLED_BINDING_SHA256??'') &&
    /^[A-Za-z0-9_-]{32,128}$/.test(env.SONETTO_WORKBENCH_PAIRING_TOKEN??'') &&
    createHash('sha256').update(await readFile(env.SONETTO_FUSED_PROJECT)).digest('hex')===env.SONETTO_INSTALLED_BINDING_SHA256;
  const supportsWorktreeFork=()=>installedWorktreeFork && host.worktreeForkCapabilities();

  const taskHosts = new Map();
  async function taskHost(target,ordinaryOnly=false,admissionTask=false) {
    if (target === host.sessionId) return ordinaryOnly || admissionTask ? null : host;
    if (typeof target !== 'string' || !/^sess_[0-9a-f-]{36}$/.test(target)) return null;
    const tasks = await host.projectTasks();
    const task=tasks.find(task => 'sess_' + task.id === target);
    if((ordinaryOnly && task?.state!=='active') || (admissionTask && !task)) return null;
    if (!task &&
        !(await host.sidebarDirectory())?.some(task => task.parentSessionId && task.visibility === 'active' && 'sess_' + task.id === target)) {
      taskHosts.delete(target);
      return null;
    }
    if (!taskHosts.has(target))
      taskHosts.set(target, api.openProjectHost(env.SONETTO_FUSED_PROJECT, { managed: true, ordinaryTask: Boolean(task) }, target.slice(5))
        .catch(error => { taskHosts.delete(target); throw error; }));
    return taskHosts.get(target);
  }
  // The native sidebar subscribes by workspace topic; the subscribe envelope has no workspace object.
  const indexPrefix = 'sessions-index/';
  const indexEpoch = randomUUID();
  let indexSequence = 0;
  let indexSignature;
  let indexRead;
  function boundIndexWorkspace(workspaceId) {
    if (typeof workspaceId !== 'string' || !isAbsolute(workspaceId)) return false;
    return process.platform === 'win32' ? normalizePath(workspaceId) === normalizePath(host.workspacePath) : workspaceId === host.workspacePath;
  }
  function admissionWorkspace(params) {
    return params.workspace?.workspaceIdentity===undefined && acceptedWorkspace(params,host) &&
      boundIndexWorkspace(params.workspace.workspacePath) && boundIndexWorkspace(params.workspace.workspaceKey);
  }
  async function indexRows() {
    const directory = await host.sidebarDirectory();
    let entries = directory;
    if (!directory) {
      const [root,tasks] = await Promise.all([host.sessionMeta(),host.projectTasks()]);
      entries = [{ id:host.id,title:root.title,createdAt:root.createdAt,updatedAt:root.updatedAt,
        visibility:'active',status:{running:'running',idle:null,error:'failed',completed:'completed'}[root.status] },
        ...tasks.filter(task => task.state === 'active').map(task => ({...task,visibility:'active'}))];
    }
    const rows = entries.map(task => {
      const phase = task.status === null ? 'draft' : {queued:'prewarming',running:'running',completed:'completedSuccess',
        failed:'error',cancelled:'completedInterrupted',interrupted:'completedInterrupted'}[task.status];
      if (!phase) throw Error('unrecognized H task state');
      return {sessionId:'sess_'+task.id,title:task.title,createdAt:task.createdAt,lastActivityAt:task.updatedAt,
        phase,titleSource:task.titleSource??(task.id===host.id ? 'default' : 'generated'),
        managedTitleVersion:task.managedTitleVersion??null,visibility:task.visibility,version:task.version,
        ...(installedWorktreeFork && task.worktreePlacement ? {worktreePlacement:task.worktreePlacement} : {}),
        ...(task.parentSessionId ? {parentSessionId:'sess_'+task.parentSessionId} : {})};
    });
    return rows.map(row => {
      const lastOutcome = {completedSuccess:'completed',completedInterrupted:'interrupted',error:'error'}[row.phase];
      return {...row, sessionEnded:false, hasBackgroundWork:false, ...(lastOutcome ? {lastOutcome} : {})};
    });
  }
  function loadIndex() {
    // All subscriptions share one in-flight H directory read, so an older completion cannot move the clock back.
    indexRead ??= indexRows().then(rows => {
      const signature = JSON.stringify(rows);
      if (indexSignature !== signature) { indexSequence++; indexSignature = signature; }
      return { rows, sequence:indexSequence };
    }).finally(() => { indexRead = undefined; });
    return indexRead;
  }
  const mainTopic = 'conversation/' + host.sessionId;
  const CHILD_TOPIC = /^conversation\/sess_[0-9a-f-]{36}$/;
  // A topic holds its reader from the first pending subscription through the last unsubscribe.
  // Concurrent readers share an in-flight H request so delayed results cannot roll back a child.
  const childTopics = new Map();
  const childSubscriptions = new Map();
  const acquireChild = async (topic) => {
    let entry = childTopics.get(topic);
    if (!entry) {
      const target = topic.slice('conversation/'.length);
      const task = await taskHost(target);
      const parentId = task ? null : await host.taskChildParent(target);
      const parent = parentId ? await taskHost('sess_' + parentId) : host;
      if (!task && !parent) throw Error('child parent is no longer available');
      entry = childTopics.get(topic) ?? { read: task ? () => task.snapshot() : parent.childReader(target), refs: 0, pending: null };
      childTopics.set(topic, entry);
    }
    entry.refs++;
  };
  const releaseChild = (topic) => {
    const entry = childTopics.get(topic);
    if (entry && --entry.refs === 0) childTopics.delete(topic);
  };
  let rootResident=false;
  let rootRead;
  const load = async (topic) => {
    if (topic === mainTopic) {
      rootRead??=host.snapshot().then(view=>{rootResident=true;return view;}).finally(()=>{rootRead=undefined;});
      return rootRead;
    }
    const child = childTopics.get(topic);
    if (!child) throw Error('conversation snapshot unavailable');
    child.pending ??= child.read().finally(() => { child.pending = null; });
    return child.pending;
  };
  const bridge = createProjectTopicBridge({
    loadSnapshot: async (topic) => {
      if (topic.startsWith(indexPrefix)) {
        const workspaceId = topic.slice(indexPrefix.length);
        if (!boundIndexWorkspace(workspaceId)) throw Error('index is not bound to this workspace');
        const {rows, sequence} = await loadIndex();
        const activeRows=rows.filter(row=>row.visibility==='active');
        const snapshot = api.sessionsIndexSnapshotSchema.parse({protocolVersion:1,workspaceId,logEpoch:indexEpoch,
          sessions:activeRows.map(row => ({...row,workspaceId}))});
        for(const [position,row] of activeRows.entries())
          if (row.worktreePlacement && snapshot.sessions[position]?.sessionId===row.sessionId)
            snapshot.sessions[position].worktreePlacement=row.worktreePlacement;
        return {ack:{logEpoch:indexEpoch},frame:{topic,toSeq:sequence,sentAt:Date.now(),payload:{kind:'snapshot',snapshot}}};
      }
      const loaded = await load(topic);
      return { ack: { logEpoch: loaded.ack.logEpoch }, frame: { topic: loaded.frame.topic,
        toSeq: loaded.frame.toSeq, sentAt: loaded.frame.sentAt, payload: loaded.frame.payload } };
    },
    publish: (frame) => notify('v4/conversation/frame', frame),
    intervalMs: 300, wireVersion: WIRE_VERSION,
  });

  const assistantReaders=new Map();
  const assistantSubscriptions=new Map();
  let assistantDirectoryRead;
  let assistantAuthorityId;
  function readAssistantDirectory() {
    assistantDirectoryRead??=host.assistantDirectory().then(directory=>{
      if(directory && assistantAuthorityId!==directory.authorityId) {
        for(const id of assistantSubscriptions.keys()) assistantBridge.unsubscribe(id);
        assistantSubscriptions.clear();
        assistantReaders.clear();
        assistantAuthorityId=directory.authorityId;
      }
      return directory;
    }).finally(()=>{assistantDirectoryRead=undefined;});
    return assistantDirectoryRead;
  }
  const assistantBridge=createProjectTopicBridge({
    loadSnapshot:async topic=>{
      const entry=assistantReaders.get(topic);
      if(!entry) throw Error('assistant session is not resident');
      entry.pending??=entry.reader.then(reader=>reader.snapshot()).finally(()=>{entry.pending=null;});
      const loaded=await entry.pending;
      if(assistantReaders.get(topic)!==entry) throw Error('assistant session is no longer resident');
      return loaded;
    },
    publish:frame=>notify('v4/conversation/frame',frame),
    intervalMs:300,wireVersion:WIRE_VERSION,
  });
  function releaseAssistant(topic,expected=assistantReaders.get(topic)) {
    if(expected && assistantReaders.get(topic)===expected && --expected.refs===0) assistantReaders.delete(topic);
  }
  function matchingAssistant(entry,{authorityId,target}) {
    return entry && entry.authorityId===authorityId && entry.target.role===target.role &&
      entry.target.kind===target.kind && entry.target.mainSessionId===target.mainSessionId;
  }
  async function assistantRequest(operation,params,reply) {
    const parser=Object.hasOwn(api.managedAssistantSchemas,operation) && api.managedAssistantSchemas[operation];
    if(!parser) return reply.error(-32601,'Method not found');
    const checked=parser.safeParse(params);
    if(!checked.success || !admissionWorkspace(checked.data))
      return reply.error(-32602,'invalid_assistant_session');
    const input=checked.data;
    try {
      const directory=await readAssistantDirectory();
      if(!directory) return reply.error(-32602,'assistant_sessions_unavailable');
      if(operation==='list') return reply.result(directory);
      if(directory.authorityId!==input.authorityId)
        return reply.error(-32602,'assistant_authority_changed');
      if(operation==='create' || operation==='creationReceipt')
        return reply.result(await host.assistantCreation(input,operation==='create'));
      if(operation==='send' || operation==='messageReceipt')
        return reply.result(await host.assistantMessage(input,operation==='send'?input.message:undefined));

      const topic='conversation/'+input.target.sessionId;
      let entry=assistantReaders.get(topic);
      if(operation==='rowsRange') {
        if(!matchingAssistant(entry,input)) return reply.error(-32602,'proto.sessionNotResident');
        const reader=await entry.reader;
        entry.pending??=reader.snapshot().finally(()=>{entry.pending=null;});
        const loaded=await entry.pending;
        if(assistantReaders.get(topic)!==entry) return reply.error(-32602,'proto.sessionNotResident');
        if(loaded.historyPending) return reply.error(-32603,'bound history loading; retry');
        if(!loaded.historyRows) return reply.error(-32602,'scoped history unavailable');
        const prior=loaded.historyRows.filter(row=>input.beforeRowId===undefined || row.rowId<input.beforeRowId);
        return reply.result(api.v4ConversationRowsRangeResultSchema.parse({rows:prior.slice(-input.limit),hasMore:prior.length>input.limit,
          atSeq:loaded.frame.toSeq,atRevision:loaded.snapshot.revision,atLogEpoch:loaded.ack.logEpoch}));
      }
      if(entry && !matchingAssistant(entry,input)) return reply.error(-32602,'assistant_session_scope_mismatch');
      if(!entry) {
        const {authorityId,target}=input;
        entry={authorityId,target,refs:0,pending:null,reader:api.openProjectHost(env.SONETTO_FUSED_PROJECT,{
          managed:true,assistantScope:{authorityId,target},
        })};
        assistantReaders.set(topic,entry);
      }
      entry.refs++;
      try {
        const result=await assistantBridge.subscribe(topic,reply.result);
        if(assistantReaders.get(topic)===entry) assistantSubscriptions.set(result.subscriptionId,topic);
        else assistantBridge.unsubscribe(result.subscriptionId);
      } catch(error) {
        releaseAssistant(topic,entry);
        throw error;
      }
    } catch(error) {
      if([400,401,403,404,409,410,422,503].includes(error?.status) && typeof error.code==='string')
        return reply.error(-32602,error.code);
      return reply.error(-32603,'assistant_request_unconfirmed');
    }
  }

  async function handle(request, reply) {
    const { method, params } = request;
    if(method.startsWith(ASSISTANT_METHOD_PREFIX))
      return assistantRequest(method.slice(ASSISTANT_METHOD_PREFIX.length),params,reply);
    if (method.startsWith(MARKET_METHOD_PREFIX)) {
      const operation=method.slice(MARKET_METHOD_PREFIX.length);
      const checked=api.managedPluginMarketSchemas?.[operation]?.safeParse?.(params);
      if (!checked?.success || !admissionWorkspace(checked.data)) return reply.error(-32602,'market_invalid_params');
      const {workspace:_workspace,...input}=checked.data;
      try { return reply.result(await host.marketRequest(operation,input)); }
      catch (error) {
        if (typeof error?.code==='string' && /^[a-z][a-z0-9_]{0,63}$/.test(error.code))
          return reply.error(-32602,error.code);
        if (operation==='change' || operation==='receipt')
          return reply.result({version:1,profileId:input.profileId,operationId:input.operationId,status:'unknown'});
        return reply.error(-32603,'market_unavailable');
      }
    }
    if (method === 'v4/conversation/subscribe') {
      const topic = String(params?.topic ?? '');
      if (topic.startsWith(indexPrefix)) {
        const parsed = api.v4ConversationSubscribeParamsSchema.safeParse(params);
        if (!parsed.success || !boundIndexWorkspace(topic.slice(indexPrefix.length)) ||
            (params.workspace !== undefined && (!boundIndexWorkspace(params.workspace.workspacePath) || !acceptedWorkspace(params,host))) ||
            params.additionalDirectories?.length || params.worktreeSessionIds?.length || params.legacyTaskIds?.length)
          return reply.error(-32602,'sessions index is not bound to this workspace');
        try { await bridge.subscribe(topic,reply.result); }
        catch { return reply.error(-32603,'bound sessions index unavailable'); }
        return;
      }
      const child = topic !== mainTopic && CHILD_TOPIC.test(topic);
      if (topic !== mainTopic && !child) return reply.error(-32602, 'conversation topic is not bound to this project');
      if (!acceptedWorkspace(params, host)) return reply.error(-32602, 'workspace does not match the bound project');
      let acquired = false;
      try {
        if (child) { await acquireChild(topic); acquired = true; }
        const result = await bridge.subscribe(topic, reply.result); // ACK only after the bound read
        if (child) childSubscriptions.set(result.subscriptionId, topic);
      } catch {
        if (acquired) releaseChild(topic);
        reply.error(-32602, 'conversation snapshot unavailable');
      }
      return;
    }
    if (method === 'v4/conversation/resync') {
      const id=String(params?.subscriptionId??'');
      try { await (assistantSubscriptions.has(id)?assistantBridge:bridge).resync(id,reply.result); }
      catch { reply.error(-32602, 'unknown subscription'); }
      return;
    }
    if (method === 'v4/conversation/unsubscribe') {
      const subscriptionId = String(params?.subscriptionId ?? '');
      const assistantTopic=assistantSubscriptions.get(subscriptionId);
      if(assistantTopic!==undefined) {
        assistantBridge.unsubscribe(subscriptionId);
        assistantSubscriptions.delete(subscriptionId);
        releaseAssistant(assistantTopic);
        return reply.result({});
      }
      const childTopic = childSubscriptions.get(subscriptionId);
      bridge.unsubscribe(subscriptionId);
      if (childTopic !== undefined) {
        childSubscriptions.delete(subscriptionId);
        releaseChild(childTopic);
      }
      return reply.result({});
    }
    if (method === 'runtime/capabilities') {
      const parsed = api.zcodeRuntimeCapabilitiesParamsSchema.safeParse(params ?? {});
      if (!parsed.success) return reply.error(-32602, 'invalid capabilities params');
      // Legal empty capability set: no shared routing, worktree, plugin or external-tool claims.
      const capabilities=api.zcodeRuntimeCapabilitiesSchema.parse({});
      const [admission,assistants,market,teamWork,worktreeFork]=await Promise.all([
        host.admissionCapabilities(),readAssistantDirectory().catch(()=>null),host.marketCapabilities?.(),host.teamWorkCapabilities?.(),supportsWorktreeFork(),
      ]);
      return reply.result({...capabilities,...(admission?{managedSessionAdmissionVersion:1}:{}),
        ...(assistants?{managedAssistantSessionsVersion:1}:{}),
        ...(teamWork?{managedTeamWorkStartVersion:1}:{}),
        ...(worktreeFork?{managedWorktreeForkVersion:1}:{}),
        ...(market?{managedPluginMarketVersion:1,managedPluginMarketProfileId:market.profileId}:{})});
    }
    if (method==='v4/managedWorktreeFork/prepare') {
      const raw=params?.envelope;
      if (params?.version!==1 || Object.keys(params).length!==2 || raw?.type!=='forkAssistant' ||
          !TASK_SESSION_ID.test(raw.sessionId??'') || !REQUEST_ID.test(raw.commandId??'') ||
          !admissionWorkspace(raw) || Object.keys(raw.payload??{}).some(key=>key!=='target') ||
          !await supportsWorktreeFork()) return reply.error(-32602,'invalid managed worktree fork');
      const parsed=api.parseCommandEnvelope(raw);
      if (!parsed.ok) return reply.error(-32602,'invalid managed worktree fork envelope');
      try {
        const prior=await host.readWorktreeFork(raw.sessionId.slice(5),raw.commandId);
        if (prior) {
          if (prior.turnId!==parsed.envelope.payload.target.entityId) return reply.error(-32602,'message_request_conflict');
          return reply.result(prior);
        }
        const reader=await taskHost(raw.sessionId);
        if (!reader) return reply.error(-32602,'managed worktree source unavailable');
        return reply.result(await reader.prepareWorktreeFork(parsed.envelope));
      } catch (error) {
        return ['worktree_fork_source_changed','message_request_conflict'].includes(error?.code??error?.message)
          ? reply.error(-32602,error.code??error.message) : reply.error(-32603,'managed worktree prepare unconfirmed');
      }
    }
    if (method==='v4/managedTeamWorkStart/state') {
      if (!params || Object.keys(params).some(key=>!['workspace','sessionId'].includes(key)) || !admissionWorkspace(params) ||
          !TASK_SESSION_ID.test(params.sessionId??'')) return reply.error(-32602,'invalid managed team work state scope');
      try {
        const reader=await taskHost(params.sessionId,false,true);
        if (!reader?.teamWorkState) return reply.error(-32602,'managed team work session is not bound');
        return reply.result(await reader.teamWorkState());
      } catch { return reply.error(-32603,'managed team work state unavailable'); }
    }
    if (method === 'v4/managedSessionAdmission/options') {
      if (!params || Object.keys(params).some(key=>key!=='workspace') || !admissionWorkspace(params))
        return reply.error(-32602,'invalid managed session admission workspace');
      try { return reply.result(await host.admissionOptions() ?? {}); }
      catch { return reply.error(-32603,'managed session admission options unavailable'); }
    }
    if (method === 'v4/managedArchive/list' || method === 'v4/managedArchive/set') {
      const write = method.endsWith('/set');
      const fields = write ? ['workspace','taskId','version','archived'] : ['workspace'];
      if (!params || Object.keys(params).some(key => !fields.includes(key)) ||
          !acceptedWorkspace(params,host) || !boundIndexWorkspace(params.workspace.workspacePath) ||
          params.workspace.workspaceIdentity !== undefined || !boundIndexWorkspace(params.workspace.workspaceKey) ||
          (write && !(typeof params.taskId === 'string' && /^sess_[0-9a-f-]{36}$/.test(params.taskId) &&
            typeof params.archived === 'boolean' && typeof params.version === 'string' && params.version.length)))
        return reply.error(-32602,'invalid managed archive target');
      try {
        return reply.result(write ? await host.setTaskArchive(params.taskId,params.version,params.archived) :
          {tasks:await host.archiveDirectory()});
      } catch (error) { return reply.error(-32603,error.message); }
    }
    if (method === 'v4/sessionsIndex/reconcile') {
      const parsed = api.sessionsIndexReconcileParamsSchema.safeParse(params);
      if (!parsed.success || !boundIndexWorkspace(parsed.data.workspaceId)) return reply.error(-32602,'invalid bound sessions index');
      try {
        const {rows} = await loadIndex();
        const byId = new Map(rows.map(row => [row.sessionId,row]));
        // The native reconciliation contract has a permanent deletion bit and no archive field.
        // Only an H tombstone sets deleted; archived rows stay recoverable by their existing ID.
        const sessions = parsed.data.sessionIds.map(sessionId => {
          const row = byId.get(sessionId);
          if (!row) return {sessionId,exists:false,deleted:false};
          return {sessionId,exists:true,deleted:row.visibility === 'deleted',title:row.title,titleSource:row.titleSource,
            managedTitleVersion:row.managedTitleVersion,
            ...(row.parentSessionId ? {parentSessionId:row.parentSessionId} : {}),
            createdAt:row.createdAt,updatedAt:row.lastActivityAt,...(row.lastOutcome ? {lastOutcome:row.lastOutcome} : {})};
        });
        return reply.result(api.sessionsIndexReconcileResultSchema.parse({sessions}));
      } catch { return reply.error(-32603,'bound sessions index unavailable'); }
    }
    if (method === 'session/list') {
      const parsed = api.zcodeSessionListParamsSchema.safeParse(params ?? {});
      if (!parsed.success) return reply.error(-32602, 'invalid session list params');
      const requested = parsed.data.workspace;
      if (!acceptedWorkspace({ workspace: requested }, host))
        return reply.error(-32602, 'workspace does not match the bound project');
      const selected = parsed.data.sessionIds;
      try {
        const directory = await host.sidebarDirectory();
        const tasks = directory ? directory.filter(row => row.id !== host.id && row.visibility === 'active')
          .map(row => ({...row,state:'active'})) : await host.projectTasks();
        const sessions = [];
        if (!selected || selected.includes(host.sessionId))
          sessions.push({ ...await host.sessionMeta(), workspace: requested });
        for (const task of tasks) {
          const sessionId = 'sess_' + task.id;
          if (task.state === 'active' && (!selected || selected.includes(sessionId))) {
            sessions.push({ workspace: requested, sessionId, sessionKind: 'interactive', mode: 'build',
              title: task.title, createdAt: task.createdAt, updatedAt: task.updatedAt,
              ...(task.parentSessionId ? {parentSessionId:'sess_'+task.parentSessionId} : {}),
              status: ['queued','running'].includes(task.status) ? 'running' : task.status === 'failed' ? 'error' : 'completed' });
          }
        }
        return reply.result(api.zcodeSessionListResultSchema.parse({ sessions: sessions.slice(0, parsed.data.limit ?? sessions.length) }));
      } catch { return reply.error(-32603, 'bound session metadata unavailable'); }
    }
    const upload = UPLOADS.get(method);
    if (upload) {
      const parsed = api['v4Attachment' + upload + 'ParamsSchema'].safeParse(params);
      if (!parsed.success || (upload === 'Begin' && !acceptedWorkspace(parsed.data, host)))
        return reply.error(-32602, 'invalid bound attachment request');
      const reader = await taskHost(parsed.data.sessionId);
      if (!reader) return reply.error(-32602, 'invalid bound attachment request');
      try {
        const result = await reader['attachment' + upload](parsed.data);
        return reply.result(api['v4Attachment' + upload + 'ResultSchema'].parse(result));
      } catch { return reply.error(-32602, 'bound attachment refused'); }
    }
    if (method === 'v4/attachment/read') {
      // Bounded preview of an already-sent H original. The immutable sha ref needs no row target;
      // the unsupported pair is refused here instead of being dropped by a permissive parse.
      const parsed = api.v4AttachmentReadParamsSchema.safeParse(params);
      if (!parsed.success) return reply.error(-32602, 'invalid bound attachment read');
      if (parsed.data.target !== undefined || parsed.data.attachmentIndex !== undefined)
        return reply.error(-32602, 'attachment row target is not supported');
      if (!acceptedWorkspace(parsed.data, host))
        return reply.error(-32602, 'attachment read is not bound to this project');
      const reader = await taskHost(parsed.data.sessionId);
      if (!reader) return reply.error(-32602, 'attachment read is not bound to this project');
      try {
        const result = await reader.attachmentRead(parsed.data);
        return reply.result(api.v4AttachmentReadResultSchema.parse(result));
      } catch (error) {
        if (error?.message === 'sonetto.workbench.attachment_read_denied')
          return reply.error(-32602, 'bound attachment read refused');
        return reply.error(-32603, 'bound attachment read unavailable');
      }
    }
    if (method === 'v4/conversation/rowsRange') {
      const parsed=api.v4ConversationRowsRangeParamsSchema.safeParse(params);
      if(!parsed.success || !acceptedWorkspace(parsed.data,host) || !Number.isSafeInteger(parsed.data.limit) ||
          (parsed.data.beforeRowId!==undefined && !Number.isSafeInteger(parsed.data.beforeRowId)))
        return reply.error(-32602,'invalid bound history request');
      const {sessionId,beforeRowId,limit,residency}=parsed.data;
      const topic='conversation/'+sessionId;
      // Reuse the subscription reader/epoch; a resident-only read may never create a child or a task host.
      const resident=topic===mainTopic ? rootResident : childTopics.has(topic);
      if(residency && !resident) return reply.error(-32602,'proto.sessionNotResident');
      try {
        if(!resident && !CHILD_TOPIC.test(topic)) return reply.error(-32602,'unknown history session');
        let acquired=false;
        try {
          if(!resident && topic!==mainTopic) { await acquireChild(topic); acquired=true; }
          let loaded=await load(topic);
          if(acquired && loaded.historyPending) { await loaded.historyPending; loaded=await load(topic); }
          if(loaded.historyPending) return reply.error(-32603,'bound history loading; retry');
          if(!loaded.historyRows) return reply.error(-32602,'scoped history unavailable');
          const prior=loaded.historyRows.filter(row=>beforeRowId===undefined || row.rowId<beforeRowId);
          return reply.result(api.v4ConversationRowsRangeResultSchema.parse({rows:prior.slice(-limit),hasMore:prior.length>limit,
            atSeq:loaded.frame.toSeq,atRevision:loaded.snapshot.revision,atLogEpoch:loaded.ack.logEpoch}));
        } finally { if(acquired) releaseChild(topic); }
      } catch { return reply.error(-32603,'bound history read unavailable'); }
    }
    if (method === 'v4/conversation/plans') {
      const parsed = api.v4ConversationPlansParamsSchema.safeParse(params);
      if (!parsed.success || !acceptedWorkspace(parsed.data, host))
        return reply.error(-32602, 'plans are not bound to this project');
      try {
        const reader = await taskHost(parsed.data.sessionId);
        if (!reader) return reply.error(-32602, 'plans are not bound to this project');
        const { planRows, frame, ack } = await reader.snapshot();
        return reply.result(api.v4ConversationPlansResultSchema.parse({
          plans: planRows, atSeq: frame.toSeq, atLogEpoch: ack.logEpoch,
        }));
      } catch { return reply.error(-32603, 'plans unavailable'); }
    }
    if (method === 'v4/conversation/fileRewindPreview') {
      const parsed=api.v4ConversationFileRewindPreviewParamsSchema.safeParse(params);
      if(!parsed.success || !acceptedWorkspace(parsed.data,host) || parsed.data.sessionId===host.sessionId)
        return reply.error(-32602,'invalid project preview target');
      const reader=await taskHost(parsed.data.sessionId,true);
      if(!reader) return reply.error(-32602,'unknown project task');
      try {
        return reply.result(api.v4ConversationFileRewindPreviewResultSchema.parse(await reader.boundRewindPreview(parsed.data)));
      } catch(error) {
        return reply.error(error?.message==='preview_target_stale'?-32602:-32603,
          ['preview_pending','preview_worker_offline'].includes(error?.message)?error.message:'project rewind preview unavailable');
      }
    }
    if (method === 'v4/conversation/fileChanges') {
      const parsed = api.v4ConversationFileChangesParamsSchema.safeParse(params);
      if (!parsed.success || !acceptedWorkspace(parsed.data, host))
        return reply.error(-32602, 'file changes are not bound to this project');
      const reader = await taskHost(parsed.data.sessionId);
      if (!reader) return reply.error(-32602, 'file changes are not bound to this project');
      try {
        const detail = await reader.boundFileChanges(parsed.data);
        return reply.result(api.v4ConversationFileChangesResultSchema.parse(detail));
      } catch (error) {
        if (error?.message === 'sonetto.workbench.file_details_stale')
          return reply.error(-32602, 'file changes target is unavailable or stale');
        return reply.error(-32603, 'file changes unavailable');
      }
    }
    if (method === 'v4/conversation/projectArtifactRead') {
      const parsed=host.projectArtifactTarget?.safeParse(params?.target);
      if(!parsed?.success || typeof params.sessionId!=='string' || !/^sess_[0-9a-f-]{36}$/.test(params.sessionId) ||
          Object.keys(params).some(key=>!['workspace','sessionId','target'].includes(key)) ||
          params.workspace?.workspaceIdentity!==undefined || !acceptedWorkspace(params,host))
        return reply.error(-32602,'bound project artifact unavailable');
      const topic='conversation/'+params.sessionId;
      const resident=topic===mainTopic ? rootResident : childTopics.get(topic);
      if(!resident) return reply.error(-32602,'bound project artifact unavailable');
      try {
        if(realpathSync(params.workspace.workspacePath)!==host.workspacePath) throw Error('project_artifact_unavailable');
        const loaded=await load(topic);
        const result=await loaded.readProjectArtifact(parsed.data);
        if(topic!==mainTopic && childTopics.get(topic)!==resident) throw Error('project_artifact_unavailable');
        return reply.result(result);
      } catch { return reply.error(-32602,'bound project artifact unavailable'); }
    }
    if (method === 'v4/command') {
      // T2 closure policy: deny local-execution surfaces before the upstream allowlist.
      if (typeof params?.type === 'string') {
        try { assertManagedOperationAllowed(params.type); }
        catch (error) { return reply.error(-32602, error.message); }
      }
      // The upstream parser strips unknown payload keys. Do not silently submit a text-only message instead of untrusted inline images.
      if (params?.type === 'sendText' && params.payload?.images !== undefined) return reply.error(-32602, 'expected staged attachments');
      // Validate the common envelope with the frozen parser. Older parsers reserve
      // configuration for W5 and reject the empty quote list permitted by this action.
      const markedTeamWork=params?.type==='sendText' && Object.hasOwn(params.payload??{},'managedTeamWorkStartVersion');
      const common=markedTeamWork ? {...params,payload:{text:params.payload.text,requestedDelivery:params.payload.requestedDelivery,
        mode:params.payload.mode,planEnabled:params.payload.planEnabled}} : params;
      const parsed = api.parseCommandEnvelope(common);
      if (!parsed.ok) return reply.error(-32602, 'invalid command envelope');
      const envelope = parsed.envelope;
      if (!acceptedWorkspace({ workspace: envelope.workspace }, host))
        return reply.error(-32602, 'workspace does not match the bound project');
      let worktreeScope;
      if (installedWorktreeFork && envelope.sessionId && envelope.sessionId!==host.sessionId) {
        const target=(await host.sidebarDirectory())?.find(row=>'sess_'+row.id===envelope.sessionId);
        if (target?.worktreePlacement) {
          if (envelope.type!=='sendText' || markedTeamWork || envelope.payload.configuration!==undefined ||
              !await supportsWorktreeFork()) return reply.error(-32602,'worktree_scope_required');
          worktreeScope=target.worktreePlacement.executionScopeId;
        }
      }
      if (Object.hasOwn(params.payload,'managedTeamWorkStartVersion')) {
        const {managedTeamWorkStartVersion,configuration,text,requestedDelivery,inputOrigin,...intent}=params.payload;
        const choice=configuration===undefined ? undefined : api.sessionAdmissionChoiceSchema.safeParse(configuration);
        if (envelope.type!=='sendText' || managedTeamWorkStartVersion!==1 || !admissionWorkspace(params) ||
            !TASK_SESSION_ID.test(envelope.sessionId??'') || !REQUEST_ID.test(envelope.commandId) ||
            typeof text!=='string' || text.trim()!=='/astra' || requestedDelivery!=='queue' ||
            (choice && (!choice.success || !choice.data.template)) || (inputOrigin!==undefined && inputOrigin!==envelope.inputOrigin) ||
            Object.keys(intent).some(key=>!['mode','planEnabled','attachments','conversationQuotes','genUiContext'].includes(key)) ||
            ['attachments','conversationQuotes','genUiContext'].some(key=>intent[key]!==undefined &&
              (!Array.isArray(intent[key]) || intent[key].length!==0)))
          return reply.error(-32602,'invalid managed team work intent');
        try {
          const reader=await taskHost(envelope.sessionId,false,true);
          if (!reader?.teamWorkState) return reply.error(-32602,'managed team work session is not bound');
          return reply.result(api.commandAckSchema.parse(await reader.action({type:'sendText',commandId:envelope.commandId,
            sessionId:envelope.sessionId,payload:{text,managedTeamWorkStartVersion,requestedDelivery,
              ...(choice ? {configuration:choice.data} : {})}})));
        } catch { return reply.error(-32603,'managed team work delivery unconfirmed'); }
      }
      if (envelope.type === 'forkAssistant' && (envelope.payload.targetCwd !== undefined ||
          Object.keys(params.payload).some(key => key !== 'target')))
        return reply.error(-32602, 'only same-workspace fork is supported');
      const hasAdmissionVersion=Object.hasOwn(params.payload,'managedSessionAdmissionVersion');
      const hasAdmissionChoice=Object.hasOwn(params.payload,'configuration');
      if ((hasAdmissionVersion || hasAdmissionChoice) &&
          (!hasAdmissionVersion || params.payload.managedSessionAdmissionVersion!==1 ||
            !admissionWorkspace(params) || !REQUEST_ID.test(envelope.commandId) ||
            !['createSession','sendText'].includes(envelope.type)))
        return reply.error(-32602,'invalid managed session admission intent');
      if (envelope.type === 'createSession') {
        const identity = envelope.workspace.workspaceIdentity?.trim() || envelope.workspace.workspacePath;
        if (envelope.sessionId !== null || envelope.payload.workspaceId !== identity ||
            (params.payload.sessionId !== undefined && !TASK_SESSION_ID.test(params.payload.sessionId)) ||
            Object.keys(params.payload).some(key => !['workspaceId','config','sessionId','managedSessionAdmissionVersion'].includes(key)) ||
            Object.keys(params.payload.config ?? {}).some(key => !['mode','provider','model','thought','modelSelection','planEnabled','followupMode'].includes(key)))
          return reply.error(-32602, 'unsupported project task creation');
        const payload=hasAdmissionVersion ? {...envelope.payload,managedSessionAdmissionVersion:1} : envelope.payload;
        try { return reply.result(api.commandAckSchema.parse(await host.createTask(envelope.commandId,payload))); }
        catch { return hasAdmissionVersion ? reply.error(-32603,'managed project draft unconfirmed') :
          reply.error(-32602,'project task creation refused'); }
      }
      if (envelope.type === 'deleteSession' && envelope.sessionId !== host.sessionId && /^sess_[0-9a-f-]{36}$/.test(envelope.sessionId)) {
        try { return reply.result(api.commandAckSchema.parse(await host.discardTask(envelope.sessionId,envelope.commandId))); }
        catch { return reply.error(-32602, 'project draft discard refused'); }
      }
      if (envelope.type === 'renameSession') {
        const {title,managedSessionRenameVersion,expectedTitleVersion}=params.payload;
        if (managedSessionRenameVersion!==1 || !/^[0-9a-f]{64}$/.test(expectedTitleVersion??'') ||
            typeof title!=='string' || !title.trim() || title.trim().length>80 || /[\x00-\x1f\x7f]/.test(title) ||
            Object.keys(params.payload).some(key=>!['title','managedSessionRenameVersion','expectedTitleVersion'].includes(key)) ||
            envelope.workspace.workspaceIdentity!==undefined || !boundIndexWorkspace(envelope.workspace.workspaceKey) ||
            !/^sess_[0-9a-f-]{36}$/.test(envelope.sessionId??''))
          return reply.error(-32602,'invalid managed rename intent');
        try {
          const ack=await host.renameSession(envelope.sessionId.slice(5),envelope.commandId,{title:title.trim(),expectedTitleVersion});
          return reply.result(api.commandAckSchema.parse(ack));
        } catch { return reply.error(-32603,'managed rename unavailable'); }
      }
      const markedAdmission=envelope.type==='sendText' && hasAdmissionVersion;
      if(markedAdmission) {
        const {inputOrigin,genUiContext}=params.payload;
        const configuration=api.sessionAdmissionChoiceSchema.safeParse(params.payload.configuration);
        // A previous G keeps this known delivery field and rejects it without an ordinary queue offer.
        // This G consumes it at the admission boundary. It never becomes a queue operation.
        if (!TASK_SESSION_ID.test(envelope.sessionId??'') ||
            envelope.payload.requestedDelivery!=='queue' || !configuration.success ||
            (genUiContext!==undefined && (!Array.isArray(genUiContext) || genUiContext.length!==0)) ||
            (inputOrigin!==undefined && inputOrigin!==envelope.inputOrigin) ||
            Object.keys(params.payload).some(key=>!['managedSessionAdmissionVersion','configuration','requestedDelivery',
              'text','mode','planEnabled','modelSelection','attachments','conversationQuotes','inputOrigin','genUiContext'].includes(key)))
          return reply.error(-32602,'invalid managed session admission intent');
        envelope.payload={...envelope.payload,managedSessionAdmissionVersion:1,configuration:configuration.data};
      }
      if(envelope.type==='sendText' && (params.payload?.managedGuideCommandVersion!==undefined || params.payload?.managedQueueCommandVersion!==undefined)) {
        // The native Host copies its trusted origin into both the envelope and send payload.
        // Consume the matching metadata here; the H admission intent remains unchanged.
        const {inputOrigin,...intent}=params.payload;
        if(params.workspace.workspaceIdentity!==undefined || !boundIndexWorkspace(params.workspace.workspaceKey) ||
          !boundIndexWorkspace(params.workspace.workspacePath) || (inputOrigin!==undefined && inputOrigin!==envelope.inputOrigin) ||
          Object.keys(intent).some(k=>!['managedQueueCommandVersion','managedQueueIdleEditObservation','managedGuideCommandVersion','managedGuideQueueFallbackVersion','expectedForegroundExecutionId','requestedDelivery','text','attachments','genUiContext','conversationQuotes','mode','planEnabled','modelSelection'].includes(k)))
          return reply.error(-32602,'invalid managed guide intent');
        const {inputOrigin:_hostOrigin,...parsedIntent}=envelope.payload;
        envelope.payload=parsedIntent;
      }
      if(QUEUE_EDIT_COMMAND_TYPES.has(envelope.type) && (params.payload?.managedQueueEditVersion!==1 ||
        envelope.workspace.workspaceIdentity!==undefined || !boundIndexWorkspace(envelope.workspace.workspaceKey) ||
        !boundIndexWorkspace(envelope.workspace.workspacePath) || !envelope.baseLogEpoch || envelope.baseRevision===undefined))
        return reply.error(-32602,'invalid managed queue edit intent');
      if(envelope.type==='setAutoDrain' && params.payload?.managedQueueResumeVersion===undefined)
        return reply.error(-32602,'command type is not supported');
      if(envelope.type==='deleteQueueItem' && params.payload?.managedQueueDeleteVersion===undefined)
        return reply.error(-32602,'command type is not supported');
      if(envelope.type==='reorderQueueItem' && params.payload?.managedQueueReorderVersion===undefined)
        return reply.error(-32602,'command type is not supported');
      if(envelope.type==='reorderQueueItem' && (params.payload?.managedQueueReorderVersion!==1 ||
        envelope.workspace.workspaceIdentity!==undefined || !boundIndexWorkspace(envelope.workspace.workspaceKey) ||
        !boundIndexWorkspace(envelope.workspace.workspacePath) || !envelope.baseLogEpoch || envelope.baseRevision===undefined))
        return reply.error(-32602,'invalid managed queue reorder intent');
      const sendQueuedNow=envelope.type==='sendQueuedNow';
      const typedCompact=(envelope.type==='compact' || sendQueuedNow) && params.payload?.managedQueueCompactionVersion!==undefined;
      if(typedCompact) {
        // Preserve the marked payload after the upstream envelope parser. The gateway action
        // validates every field before using it as a bounded H intent.
        if(params.payload.managedQueueCompactionVersion!==1 || envelope.workspace.workspaceIdentity!==undefined ||
          !boundIndexWorkspace(envelope.workspace.workspaceKey) || !boundIndexWorkspace(envelope.workspace.workspacePath) ||
          !envelope.baseLogEpoch || !Number.isSafeInteger(envelope.baseRevision) || envelope.baseRevision<0 ||
          !/^sess_[0-9a-f-]{36}$/.test(envelope.sessionId??''))
          return reply.error(-32602,'invalid managed queue compaction intent');
        envelope.payload=params.payload;
      } else if(sendQueuedNow) {
        // The frozen Native validator only retains the legacy queueItemId. Validate the full intent
        // before forwarding any managed write.
        const intent=api.queueSendNowIntentSchema.safeParse(params.payload);
        if(!intent.success || envelope.workspace.workspaceIdentity!==undefined ||
          !boundIndexWorkspace(envelope.workspace.workspaceKey) || !boundIndexWorkspace(envelope.workspace.workspacePath) ||
          !envelope.baseLogEpoch || !Number.isSafeInteger(envelope.baseRevision) || envelope.baseRevision<0 ||
          !/^sess_[0-9a-f-]{36}$/.test(envelope.sessionId??''))
          return reply.error(-32602,'invalid managed queue send-now intent');
        envelope.payload=intent.data;
      }
      if(envelope.type==='deleteQueueItem' &&
          (params.payload?.managedQueueDeleteVersion!==1 || params.workspace.workspaceIdentity!==undefined ||
           !boundIndexWorkspace(params.workspace.workspaceKey) || !boundIndexWorkspace(params.workspace.workspacePath) ||
           Object.keys(params.payload).some(key=>!['managedQueueDeleteVersion','queueItemId','expectedQueueVersion',
             'expectedItemVersion','expectedPausedBatchVersion','observation'].includes(key))))
        return reply.error(-32602,'invalid managed queue delete intent');
      if(envelope.type==='setAutoDrain' &&
          (params.payload?.managedQueueResumeVersion!==1 || params.payload.autoDrain!==true ||
           params.workspace.workspaceIdentity!==undefined || !boundIndexWorkspace(params.workspace.workspaceKey) ||
           !boundIndexWorkspace(params.workspace.workspacePath) ||
           Object.keys(params.payload).some(key=>!['autoDrain','managedQueueResumeVersion','expectedQueueVersion'].includes(key))))
        return reply.error(-32602,'invalid managed queue resume intent');
      if(envelope.type==='stop' && params.payload?.managedStopCommandVersion!==undefined &&
          (params.payload.managedStopCommandVersion!==1 || params.workspace.workspaceIdentity!==undefined ||
           !boundIndexWorkspace(params.workspace.workspaceKey) || !boundIndexWorkspace(params.workspace.workspacePath) ||
           Object.keys(params.payload).some(key=>!['expectedForegroundExecutionId','managedStopCommandVersion'].includes(key))))
        return reply.error(-32602,'invalid managed stop intent');
      const markedCompaction=envelope.type==='compact' && params.payload?.managedCompactionVersion===1;
      if(markedCompaction && (envelope.workspace.workspaceIdentity!==undefined ||
        !boundIndexWorkspace(envelope.workspace.workspaceKey) || !boundIndexWorkspace(envelope.workspace.workspacePath) ||
        !envelope.baseLogEpoch || envelope.baseRevision===undefined))
        return reply.error(-32602,'invalid managed compaction intent');
      if(envelope.type==='applyFileRewind' && (Object.keys(params.payload).some(k=>!['target','managedPreviewId'].includes(k)) ||
          Object.keys(params.payload.target??{}).some(k=>!['rowId','entityId'].includes(k)))) return reply.error(-32602,'invalid rewind intent');
      const reader = await taskHost(envelope.sessionId,envelope.type==='applyFileRewind' || markedCompaction || sendQueuedNow || typedCompact,
        markedAdmission);
      if (!reader) return reply.error(-32602, 'command session is not bound to this project');
      if (!MANAGED_COMMAND_TYPES.has(envelope.type)) return reply.error(-32602, 'command type is not supported');
      try {
        // Sole H write path: the original envelope fields, one action() call, no retry or local ledger.
        const ack = api.commandAckSchema.parse(await reader.action({ type: envelope.type,
          sessionId: envelope.sessionId, commandId: envelope.commandId, clientId:envelope.clientId,
          baseLogEpoch: envelope.baseLogEpoch, baseRevision: envelope.baseRevision,worktreeScope,
          payload: envelope.type === 'editUserQuery' ? params.payload :
            envelope.type === 'sendText' && Object.hasOwn(params.payload, 'conversationQuotes')
              ? { ...envelope.payload, conversationQuotes: params.payload.conversationQuotes }
              : envelope.payload }));
        return reply.result(ack);
      } catch { return reply.error(-32603, 'command delivery failed'); }
    }
    if (method === 'v4/commands/query') {
      if (Array.isArray(params?.commands) && params.commands.some(key=>key?.managedWorktreeForkVersion!==undefined)) {
        const key=params.commands[0];
        if (params.commands.length!==1 || Object.keys(params).length!==1 || key?.managedWorktreeForkVersion!==1 ||
            Object.keys(key).length!==3 || !TASK_SESSION_ID.test(key.sessionId??'') || !REQUEST_ID.test(key.commandId??''))
          return reply.error(-32602,'invalid managed worktree fork receipt');
        const unavailable={commandId:key.commandId,status:'failed',reasonCode:'fault.command.queryUnavailable',revisionAtDecision:0};
        let result=unavailable;
        try { if (await supportsWorktreeFork()) result=await host.worktreeForkQuery(key.sessionId.slice(5),key.commandId); }
        catch { /* A failed authority read cannot attest an absent request. */ }
        return reply.result({results:[{key,result}]});
      }
      const parsed = api.commandsQueryParamsSchema.safeParse(params);
      if (!parsed.success) return reply.error(-32602, 'invalid commands query');
      if (parsed.data.clock)
        return reply.error(-32602, 'commands query is not bound to this session');
      const results = [];
      for (const key of parsed.data.commands) {
        try {
          // Read-only no-submission path; a null turn is the protocol "unknown", never a resend.
          if([key.managedGuideExecutionId,key.managedStopExecutionId,key.managedQueueExecutionId,
            key.managedQueueResumeExpectedVersion,key.managedSessionRenameVersion,key.managedQueueDelete,
            key.managedCompactionSourceTurnId,key.managedQueueReorder,key.managedQueueEdit,key.managedQueueSendNow,
            key.managedQueueCompaction,key.managedSessionAdmissionVersion,key.managedTeamWorkStartVersion].filter(Boolean).length>1)
            return reply.error(-32602,'ambiguous command key');
          if (key.managedTeamWorkStartVersion===1) {
            if (!TASK_SESSION_ID.test(key.sessionId??'') || !REQUEST_ID.test(key.commandId))
              return reply.error(-32602,'unbound managed team work receipt');
            const reader=await taskHost(key.sessionId,false,true);
            if (!reader?.teamWorkReceipt) return reply.error(-32602,'unbound managed team work receipt');
            const ack=await reader.teamWorkReceipt(key.commandId);
            results.push({key,result:ack ? api.commandAckSchema.parse(ack) : 'unknown'});
            continue;
          }
          if(key.managedSessionAdmissionVersion===1) {
            if (!REQUEST_ID.test(key.commandId) || (key.sessionId!==null && !TASK_SESSION_ID.test(key.sessionId)))
              return reply.error(-32602,'unbound managed session admission receipt');
            const reader=key.sessionId===null ? null : await taskHost(key.sessionId,false,true);
            if(key.sessionId!==null && !reader) return reply.error(-32602,'unbound managed session admission receipt');
            const ack=reader ? await reader.admissionReceipt(key.commandId) : await host.taskReceipt(key.commandId,1);
            results.push({key,result:ack ? api.commandAckSchema.parse(ack) : 'unknown'});
            continue;
          }
          if(key.managedSessionRenameVersion===1) {
            if(!/^sess_[0-9a-f-]{36}$/.test(key.sessionId??'')) return reply.error(-32602,'unbound rename receipt');
            const ack=await host.renameReceipt(key.sessionId.slice(5),key.commandId);
            results.push({key,result:ack ? api.commandAckSchema.parse(ack):'unknown'});
            continue;
          }
          if(key.managedCompactionSourceTurnId && key.sessionId===null)
            return reply.error(-32602,'unbound compaction receipt');
          if(key.managedQueueSendNow && !/^sess_[0-9a-f-]{36}$/.test(key.sessionId??''))
            return reply.error(-32602,'unbound queue send-now receipt');
          if(key.managedQueueCompaction && !/^sess_[0-9a-f-]{36}$/.test(key.sessionId??''))
            return reply.error(-32602,'unbound queue compaction receipt');
          const reader = key.sessionId == null ? null :
            await taskHost(key.sessionId,key.managedCompactionSourceTurnId!==undefined || key.managedQueueSendNow!==undefined ||
              key.managedQueueCompaction!==undefined);
          if (key.sessionId != null && !reader) return reply.error(-32602, 'commands query is not bound to this session');
          if((key.managedQueueResumeExpectedVersion || key.managedQueueDelete || key.managedQueueReorder || key.managedQueueEdit) && !reader)
            return reply.error(-32602,'ambiguous command key');
          const ack = key.managedCompactionSourceTurnId ? await reader.compactionReceipt(key.commandId,key.managedCompactionSourceTurnId)
            : key.managedQueueCompaction ? await reader.queueCompactionReceipt(key.commandId,key.managedQueueCompaction)
            : key.managedQueueDelete ? await reader.queueDeleteReceipt(key.commandId,key.managedQueueDelete)
            : key.managedQueueReorder ? await reader.queueReorderReceipt(key.commandId,key.managedQueueReorder)
            : key.managedQueueSendNow ? await reader.queueSendNowReceipt(key.commandId,key.managedQueueSendNow)
            : key.managedQueueEdit ? await reader.queueEditReceipt(key.commandId,key.managedQueueEdit)
            : key.managedQueueResumeExpectedVersion
            ? await reader.queueResumeReceipt(key.commandId,key.managedQueueResumeExpectedVersion)
            : key.managedQueueExecutionId ? (reader ? await reader.queueReceipt(key.commandId,key.managedQueueExecutionId) : null) : key.managedGuideExecutionId ? (reader ? await reader.guideReceipt(key.commandId,key.managedGuideExecutionId) : null) : key.managedStopExecutionId ? (reader ? await reader.stopReceipt(key.commandId,key.managedStopExecutionId) : null) :
            reader ? await reader.command(key.commandId) : await host.taskReceipt(key.commandId);
          results.push({ key, ...(ack ? { result: api.commandAckSchema.parse(ack) } : { result: 'unknown' }) });
        } catch {
          results.push({ key, result: { commandId: key.commandId, status: 'failed',
            reasonCode: 'fault.command.queryUnavailable', revisionAtDecision: 0 } });
        }
      }
      try { return reply.result(api.commandsQueryResultSchema.parse({ results })); }
      catch { return reply.error(-32603, 'commands query failed'); }
    }
    return reply.error(-32601, 'Method not found');
  }

  const lines = createInterface({ input: process.stdin });
  lines.on('line', (line) => {
    let request;
    try { request = JSON.parse(line); } catch { return; }
    if (!request || typeof request.method !== 'string' || request.id === undefined) return;
    if (UPLOADS.has(request.method) && Buffer.byteLength(line) + 1 > api.PROTOCOL_V4_LIMITS.maxFrameBytes)
      return respondError(request.id, -32602, 'attachment envelope too large');
    let answered = false; // one reply per request id: a late publish failure cannot add a second response
    const reply = {
      result: (payload) => { if (!answered) { answered = true; respond(request.id, payload); } },
      error: (code, message) => { if (!answered) { answered = true; respondError(request.id, code, message); } },
    };
    void handle(request, reply).catch(() => reply.error(-32603, 'internal error'));
  });
  lines.on('close', () => {
    bridge.close();
    assistantBridge.close();
    assistantSubscriptions.clear();
    assistantReaders.clear();
    childSubscriptions.clear();
    childTopics.clear();
  });
  storageState('ready');
}
