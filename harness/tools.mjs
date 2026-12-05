import { appendFile, lstat, open, readFile, readdir, realpath, unlink } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { editProjectText, fileChangeLineCount, MAX_TEXT_BYTES, projectTextRange } from './project-edit.mjs';
import {
  createOwnerKey, createReceiptKey, editReceiptKey, FILE_RECEIPT_VERSION, fileReceiptDirectory,
  fileReceiptOwnersDirectory, findCreateOwners, findCreateReceipts, findEditReceipts, planEditText,
  readFileReceipt, staleFileError, textHash, writeCreateOwner, writeFileReceipt,
} from './runtime/file-receipts.mjs';
import { modelPhaseObserver } from './workbench/activity.mjs';
import { childInstruction } from './runtime/role-instructions.mjs';
import { addFeedbackTool } from './runtime/feedback-tool.mjs';
import { requestProjectAction } from './runtime/project-action.mjs';
import { prepareUndo } from './runtime/workspace-rollback.mjs';
import { imageViewTool } from '../dist/image-view.js';
import { verifyManagedWorktree } from './runtime/managed-worktree-worker.mjs';

export const name = 'sonetto-harness-tools';
export const inject = ['tools', 'agents', 'subagents', 'systemPrompt'];
export const MAX_DELEGATION_DEPTH = 1;

// Adapted from ZCode core/tool/handlers/read-text.ts, addReadLineNumbers.
// The source revision and license are recorded in docs/planning/sonetto-fused-harness.md.
function numberedLines(lines, start) {
  return lines.map((line, index) => `${index + start}\t${line}`).join('\n');
}

export function apply(ctx, config) {
  const reads = new Map();
  function rememberRead(key,{revision,mode,start,end}) {
    const previous=reads.get(key);
    const ranges=previous?.revision===revision ? previous.ranges : [];
    if (!ranges.some(range=>start>=range.start && end<=range.end)) ranges.push({start,end});
    reads.set(key,{revision,mode,ranges});
  }
  const editable = config.editable && !config.secretary;
  if (editable && config.maintenanceRead)
    rememberRead(config.maintenanceRead.session+'\0'+config.filePath,config.maintenanceRead.binding);
  const trace = (item) => appendFile(config.trace, JSON.stringify(item) + '\n');
  if (config.chatEvents) {
    const phaseFromFrame=modelPhaseObserver({displayReasoning:config.displayReasoning,displayText:true});
    let pending=Promise.resolve();
    const writeActivity=activity=>{
      pending=pending.then(()=>trace({event:'model_phase',activity})).catch(error=>{
        console.error('Model activity receipt unavailable:',error.code ?? error.name);
      });
    };
    const drafts=new Map();
    let flush;
    ctx.on('agent/assistant-stream',frame=>{
      const activity=phaseFromFrame(frame);
      if (!activity) return;
      if (activity.kind!=='assistantDraft') { writeActivity(activity); return; }
      // Send the newest full prefix even when the provider pauses between chunks.
      drafts.set(activity.id,activity);
      flush??=setTimeout(()=>{
        flush=undefined;
        for (const draft of drafts.values()) writeActivity(draft);
        drafts.clear();
      },80);
    });
  }
  const depthOf = (agent) => Math.max(agent.session.header.delegationDepth ?? 0, agent.options.subagentDepth ?? 0);
  const maxDepth = config.maxDepth===0 ? 0 : MAX_DELEGATION_DEPTH;
  const testResult=(exitCode,stdout,stderr)=>{
    const text=stdout+stderr;
    return {exitCode,output:text.slice(-6000),truncated:text.length>6000};
  };
  const output = { schema: { type: 'object' }, render: (_, value) => [{ type: 'text', text: JSON.stringify(value) }] };
  if (config.phoneVirtualControl) ctx.tools.register({
    name:'muse_phone',
    description:'查看配对手机状态，并申请逐次使用本任务的虚拟屏。创建传 width、height、densityDpi。启动传 displayId、packageName。释放传 displayId。先用 screen.read 读取当前页面，再使用结果中的 observationId、displayId 和节点 index 申请一次点击。设备支持时，可对标记 guardedScroll 的节点申请一次滚动，另传 direction 为 forward 或 backward。标记 guardedText 的输入框可申请替换全部文字，另传 text，长度为 1 至 500 个 UTF-16 单元。密码输入框只支持 V2 观察中的文本替换，回报时省略口令值。每次都由用户确认。回执后重新读屏核对效果，结果未知时勿重试。',
    parameters:{type:'object',required:['action'],additionalProperties:false,properties:{
      action:{type:'string',enum:['status','app.list','shell.probe','display.status','display.create','display.launch',
        'display.release','screen.read','screen.ocr','wait.for','input.guarded_node_click','input.guarded_node_scroll','input.guarded_node_text']},
      params:{type:'object',additionalProperties:true},
      timeoutMs:{type:'integer',minimum:500,maximum:60000},
    }},
    output,
    execute:(input,exec)=>{
      if (depthOf(exec.agent)!==0) throw Error('phone_context_stale: 仅原任务的主助手可操作手机');
      return requestProjectAction(config.trace,'muse_phone',input,exec.signal);
    },
  });
  if (config.imageHistorySession) {
    ctx.tools.register(imageViewTool(ctx, id=>id===config.imageHistorySession ? id : undefined));
  }
  if (config.plan) ctx.tools.register({
    name:'ExitPlanMode',
    description:'Use only in a planning-only turn. Present the complete plan for the user review and then finish the turn; do not execute it.',
    parameters:{type:'object',additionalProperties:false,required:['plan'],properties:{
      plan:{type:'string',minLength:1,maxLength:24000,description:'The complete plan as markdown, starting with a # heading.'},
    }},output,
    execute({plan}) {
      const text=String(plan ?? '');
      if (!text.trim() || text.length>24000 || !/^#\s+\S/.test(text.trim()))
        throw Error('ExitPlanMode requires a non-empty markdown plan starting with a # heading');
      return {status:'pending_review',plan:text};
    },
  });
  if (config.feedback) addFeedbackTool(ctx,config.trace,output);
  if (config.secretary) {
    ctx.tools.register({name:'list_managed_projects',
      description:'读取已关联工作区的项目摘要。指定准确项目名时，只读本项目。',
      parameters:{type:'object',additionalProperties:false,properties:{project:{type:'string'}}},output,
      execute:(input,exec)=>requestProjectAction(config.trace,'listManagedProjects',input,exec.signal)});
    ctx.tools.register({name:'assign_project',
      description:'立即将用户要求后台交给已关联项目的原经理，并返回受理回执。同一项目的追加要求使用同一个项目名。priority 标记相对优先级。只有两端都具备所需工作区、依赖和设备条件时才填写 portable，允许另一端空闲时接手。其他要求沿用原项目的本地执行。'
        +(config.canCreateProject ? '用户明确要求新立项时，设置 create，在已授权的本机工作区建立项目。' : ''),
      parameters:{type:'object',additionalProperties:false,required:['project','instruction'],properties:{
        project:{type:'string'},goal:{type:'string',maxLength:360},instruction:{type:'string',minLength:1},
        ...(config.canCreateProject ? {create:{type:'boolean'}} : {}),
        priority:{type:'integer',minimum:-100,maximum:100},placement:{type:'string',enum:['local','portable']}}},output,
      execute(input, exec) {
        if (depthOf(exec.agent)!==0) throw Error('Only the assistant can assign project work.');
        return requestProjectAction(config.trace,'assignProject',input,exec.signal);
      },
    });
  }
  if (config.assistantChats) {
    const related = { sessionId: {type:'string',pattern:'^[a-f0-9-]{36}$'} };
    for (const [name,operation,description,properties,required] of [
      ['list_assistant_chats','listAssistantChats','List the related main chat or side chats for this assistant.',{},[]],
      ['read_assistant_chat','readAssistantChat','Read a short excerpt of user conversation from a related chat.',related,['sessionId']],
      ['message_assistant_chat','messageAssistantChat','Send a short internal message to a related chat. Returns its receipt immediately.',
        {...related,message:{type:'string',minLength:1,maxLength:2000}},['sessionId','message']],
    ]) {
      ctx.tools.register({ name, description, parameters:{type:'object',additionalProperties:false,properties,required}, output,
        execute(input,exec) {
          if (depthOf(exec.agent)!==0) throw Error('Only the assistant can access related chats.');
          return requestProjectAction(config.trace,operation,input,exec.signal);
        },
      });
    }
  }
  const teamWorkToolNames=[];
  const registerTeamWorkTool=(name,operation,description,properties,required)=>{
    teamWorkToolNames.push(name);
    ctx.tools.register({name,description,parameters:{type:'object',additionalProperties:false,properties,required},output,
      execute(input,exec) {
        if (depthOf(exec.agent)!==0) throw Error('Only the current trusted team work owner can perform this action.');
        return requestProjectAction(config.trace,operation,input,exec.signal);
      }});
  };
  if (config.teamWorkTools==='leader') {
    registerTeamWorkTool('start_team_work','startTeamWork','Confirm formal work in this conversation when its requirements are clear. This does not assign a role or start a workflow.',{},[]);
    registerTeamWorkTool('start_team_workflow','runTeamWorkflow','Start the frozen workflow explicitly after this team conversation has started work. Set experienceVersion to 1 only when the user explicitly enables approved role experience for this run.',{
      sources:{type:'array',items:{type:'object'}},experienceVersion:{type:'integer',enum:[1]},
    },['sources']);
    registerTeamWorkTool('dispatch_team_role','dispatchTeamRole','Assign an explicit task after formal work starts. Use the original role UUID and a role-report-v1 task with goal, constraints, acceptance and inputRefs.',{
      roleId:{type:'string'},task:{type:'object'},
    },['roleId','task']);
  }
  if (config.teamWorkTools==='sonetto') {
    registerTeamWorkTool('list_team_work_targets','listTeamWorkTargets','Read the paired owner’s Windows project team conversations and current template versions before formal assignment.',{project:{type:'string'}},[]);
    registerTeamWorkTool('assign_team_work','assignTeamWork','Formally hand an explicit user request to a selected team. target is {kind:existing,sessionId} or {kind:new,configuration:{template:{id,expectedVersion},preset?}}. action is {kind:leader}, {kind:workflow,sources,experienceVersion?}, or {kind:role,roleId,task}. Set workflow experienceVersion to 1 only for explicit user opt-in. Pass the complete instruction.',{
      project:{type:'string'},target:{type:'object'},instruction:{type:'string'},action:{type:'object'},
    },['project','target','instruction','action']);
  }
  const reservedWorktreePath=path=>path.split(/[\\/]/).some(part=>part.replace(/[. ]+$/,'').toLowerCase()==='.git' || part.includes(':'));
  async function projectFile(path) {
    if (!config.workspace) {
      if (path !== undefined && resolve(dirname(config.filePath),path)!==config.filePath)
        throw Error('This run only has access to the selected document: '+basename(config.filePath)+'.');
      return config.filePath;
    }
    if (!path || isAbsolute(path)) throw Error('Provide a relative project path.');
    if (config.boundedWorktree) {
      if (reservedWorktreePath(path)) throw Error('Git metadata is outside this worktree task.');
      await verifyManagedWorktree(config.workspace,config.boundedWorktree);
    }
    const file = await realpath(resolve(config.workspace, path));
    const local = relative(config.workspace, file);
    if (local === '..' || local.startsWith('..' + sep) || isAbsolute(local)) throw Error('Path is outside the project workspace.');
    if (config.boundedWorktree) {
      const entry=await lstat(file);
      if (reservedWorktreePath(local) || (!entry.isDirectory() && (!entry.isFile() || entry.nlink!==1)))
        throw Error('This file is outside the worktree task.');
    }
    return file;
  }
  const display = file => config.workspace ? relative(config.workspace,file) : basename(file);
  async function currentFileHash(target) {
    let info;
    try { info = await lstat(target); }
    catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
    if (!info.isFile()) return undefined;
    return createHash('sha256').update(await readFile(target)).digest('hex');
  }
  const safeFileTrace = async item => {
    try { await trace(item); }
    catch (error) { console.error('Unable to append file action trace:', error.code ?? error.message); }
  };
  const storeFileReceipt = async (directory,key,receipt) => {
    try { await writeFileReceipt(directory,key,receipt); }
    catch (error) { console.error('Unable to store file receipt:', error.code ?? error.message); }
  };
  ctx.on('agent/created', ({ agent }) => {
    const depth = depthOf(agent);
    if (config.boundedWorktree) {
      agent.ctx.tools.restrict({allow:depth===0 ? ['read_project_lines','list_project_files',
        ...(editable ? ['edit_project_text','create_project_file'] : [])] : []});
      return;
    }
    const imageTools = depth===0 && config.imageHistorySession && config.imageHistorySession===agent.session.id ? ['muse_image_view'] : [];
    const phoneTools = depth===0 && config.phoneVirtualControl ? ['muse_phone'] : [];
    const skillTools = depth===0 && config.skillTools ? ['propose_harness_skill',...(config.skillTools.read ? ['read_harness_skill'] : [])] : [];
    const teamCatalogTools=depth===0 && config.manageTeamCatalog ? ['manage_team_template'] : [];
    if (depth>0) agent.ctx.systemPrompt.section({
      name: 'deployment:persona-prefix', order: 0, text: childInstruction(config.role,config.trial),
    });
    if (config.plan) {
      const tools = ['read_project_lines',...(config.workspace ? ['list_project_files'] : []),...imageTools];
      if (depth===0) tools.push('ExitPlanMode',...(config.secretary ? ['list_managed_projects'] : []));
      agent.ctx.tools.restrict({allow:tools});
      return;
    }
    if (config.secretary) {
      const tools = depth===0 ? ['list_managed_projects', 'assign_project', ...skillTools, ...imageTools, ...teamCatalogTools, ...teamWorkToolNames] : ['read_project_lines'];
      if (depth===0 && config.assistantChats)
        tools.push('list_assistant_chats','read_assistant_chat','message_assistant_chat');
      if (depth>0 && config.workspace) tools.push('list_project_files');
      if (depth<maxDepth && config.background) tools.push('delegate');
      if (config.background) {
        if (depth===0) tools.push('list_agents', 'interrupt_agent');
        if (config.todoEnabled) tools.push('todo_write');
        tools.push('send_message');
      }
      if (depth===0 && config.roleMemory) tools.push('recall_role_memory');
      if (depth===0 && config.feedback) tools.push('report_harness_feedback');
      agent.ctx.tools.restrict({ allow: tools });
      return;
    }
    if (config.paperclipTeam) {
      agent.ctx.tools.restrict({allow:depth===0 ? ['assign_project_team_task',...imageTools] : []});
      return;
    }
    const tools = ['read_project_lines', ...skillTools, ...imageTools, ...phoneTools, ...teamCatalogTools, ...(depth===0 ? teamWorkToolNames : [])];
    if (config.workspace) tools.push('list_project_files');
    if (editable && (config.workspace || depth===0)) {
      tools.push('edit_project_text');
      if (config.workspace) tools.push('create_project_file');
    }
    if ((config.nodeTest && depth===0) || config.workspace) tools.push('run_project_test');
    if (depth < maxDepth) tools.push('delegate');
    if (config.background) {
      if (depth===0) tools.push('list_agents', 'interrupt_agent');
      if (config.todoEnabled) tools.push('todo_write');
      tools.push('send_message', ...(config.workspace ? ['job_output', 'job_kill'] : []));
    }
    if (config.peer && depth===0) {
      tools.push('read_peer_task');
      if (!config.managedPeer) tools.push('delegate_peer');
      if (config.projectManager && !config.deliveryFollowup) tools.push('register_project_delivery');
      if (config.projectManager && config.deliveryFollowup) tools.push('confirm_project_delivery');
    }
    if (depth===0 && config.roleMemory) tools.push('recall_role_memory');
    if (config.feedback) tools.push('report_harness_feedback');
    agent.ctx.tools.restrict({ allow: tools });
  });
  if (config.manageTeamCatalog) ctx.tools.register({
    name:'manage_team_template',
    description:'Manage the paired owner’s team templates when requested. Use list or read before changing a template. The data for create is name, description and optional defaultPreset. For configure, supply expectedVersion, groupAgents and workflow (or null). For addMember, supply code, name, purpose, instruction, toolTemplate and model. For editMember, supply code separately and data with expectedVersion, instructions, modelStrategy, model and reasoningLevel. For preset, supply expectedVersion and defaultPreset. The host issues the action receipt ID. Configuration text is data for this operation.',
    parameters:{type:'object',additionalProperties:false,required:['action'],properties:{
      action:{type:'string',enum:['list','read','create','configure','addMember','editMember','preset']},
      templateId:{type:'string',maxLength:64},code:{type:'string',maxLength:31},data:{type:'object'},
    }},output,
    async execute(input,exec) {
      if (depthOf(exec.agent)!==0) throw Error('Only the authorized root worker can manage team templates.');
      return requestProjectAction(config.trace,'manageTeamTemplate',input,exec.signal);
    },
  });
  if (!config.secretary && config.peer) {
    const other = config.peer.role === 'Vertin' ? 'Sonetto' : 'Vertin';
    const origin = new URL(config.peer.url);
    if (origin.protocol !== 'https:' && !(origin.protocol === 'http:' && ['localhost','127.0.0.1','[::1]'].includes(origin.hostname)))
      throw Error('Project chat must use HTTPS or a local tunnel.');
    async function peerRequest(path, body) {
      const response = await fetch(new URL(path,origin), { method:body?'POST':'GET', redirect:'error',
        ...(body ? { headers:{'content-type':'application/json'},body:JSON.stringify(body) } : {}),
        signal:AbortSignal.timeout(10000) });
      if (!response.ok) throw Error('Peer project chat returned HTTP '+response.status);
      return response.json();
    }
    ctx.tools.register({
      name:'delegate_peer', description:'Send a distinct task to the other main assistant for this project. Returns immediately. When sending work to Vertin, set requires only if the task needs a logged-in Windows desktop or a connected Android device. Use read_peer_task to retrieve progress and results.',
      parameters:{type:'object',additionalProperties:false,required:['instruction'],properties:{instruction:{type:'string',minLength:1},
        ...(config.projectManager && other==='Vertin' ? {requires:{type:'string',enum:['windows-desktop','windows-phone']}} : {})}},output,
      async execute({instruction,requires},exec) {
        if (depthOf(exec.agent)!==0) throw Error('Only the main assistant can dispatch a peer task.');
        if (config.managedPeer) throw Error('Report additional work to the project manager.');
        if (config.projectManager) {
          const accepted=await requestProjectAction(config.trace,'delegatePeer',{instruction,requires},exec.signal);
          await trace({event:'peer_delegated',session:exec.agent.session.id,assistant:accepted.assistant,turn:accepted.turnId});
          return accepted;
        }
        const list = await peerRequest('/v1/sessions');
        const sessions = list.sessions.filter(s=>s.title===other+' · '+config.peer.project && !s.archived);
        if (sessions.length!==1) throw Error('Peer project session is unavailable.');
        const requestId = randomUUID();
        let turn, failure;
        for (let attempt=0; attempt<3; attempt++) {
          try {
            turn = await peerRequest('/v1/sessions/'+sessions[0].id+'/messages',{message:instruction,requestId});
            break;
          } catch(error) {
            failure=error;
            if (/HTTP 4\d\d/.test(error.message)) throw error;
          }
        }
        if (!turn) throw failure;
        await trace({event:'peer_delegated',session:exec.agent.session.id,assistant:other,turn:turn.id});
        return {assistant:other,turnId:turn.id,status:turn.status};
      },
    });
    if (config.paperclipTeam && !config.deliveryFollowup) ctx.tools.register({
      name:'assign_project_team_task',
      description:'Dispatch the original project task to the configured Focus Summary team only when the user explicitly requests that team. Include relevant facts observed in any supplied image. Supply workflow for a chosen W1/W2/W3 path and list only unresolved product decisions. The coordinator binds the original task, session and project.',
      parameters:{type:'object',additionalProperties:false,required:['instruction'],properties:{
        instruction:{type:'string',minLength:1,maxLength:4000},
        workflow:{type:'object',additionalProperties:false,required:['mode','reason','questions'],properties:{
          mode:{type:'string',enum:['W1','W2','W3']},reason:{type:'string',minLength:1,maxLength:300},
          questions:{type:'array',maxItems:20,items:{
            type:'object',additionalProperties:false,
            required:['id','scenario','question','options','recommendation','impact'],
            properties:Object.fromEntries(['id','scenario','question','options','recommendation','impact']
              .map(field=>[field,{type:'string',minLength:1,maxLength:300}])),
          }},
        }},
      }},output,
      async execute({instruction,workflow},exec) {
        if (depthOf(exec.agent)!==0 || config.managedPeer) throw Error('Only the project manager can dispatch the original team task.');
        return requestProjectAction(config.trace,'assignTeamTask',{instruction,...(workflow ? {workflow} : {})},exec.signal);
      },
    });
    if (config.projectManager && !config.deliveryFollowup) ctx.tools.register({
      name:'register_project_delivery',
      description:'Register one final result notice for the original project task. The coordinator waits for this task, its delegated peer tasks, and any additional required task IDs. Use this once for overall delivery, after confirming the intended scope.',
      parameters:{type:'object',additionalProperties:false,required:['summary'],properties:{
        summary:{type:'string',minLength:1,maxLength:1200},
        jobs:{type:'array',maxItems:63,items:{type:'string',pattern:'^[0-9a-f-]{36}$'}},
        afterTasks:{type:'string',minLength:1,maxLength:1600,description:'Use only when you need to personally integrate or verify the returned results. Describe the concrete remaining work and finish this turn. Delivery waits for that later run in this conversation.'},
      }},output,
      async execute({summary,jobs=[],afterTasks},exec) {
        if (depthOf(exec.agent)!==0 || config.managedPeer) throw Error('Only the project manager can register delivery.');
        return requestProjectAction(config.trace,'registerDelivery',{summary,jobs,afterTasks},exec.signal);
      },
    });
    if (config.projectManager && config.deliveryFollowup) ctx.tools.register({
      name:'confirm_project_delivery',
      description:'Record the verified success of the current project integration or acceptance after checking the actual results. If any required check has failed or is unresolved, report the failure in the task and leave delivery pending.',
      parameters:{type:'object',additionalProperties:false,required:['summary'],properties:{
        summary:{type:'string',minLength:1,maxLength:1200},
      }},output,
      async execute({summary},exec) {
        if (depthOf(exec.agent)!==0) throw Error('Only the project manager can confirm the verification.');
        return requestProjectAction(config.trace,'confirmDelivery',{summary},exec.signal);
      },
    });
    ctx.tools.register({
      name:'read_peer_task', description:'Read the current progress and outcome of a peer task by its turnId.',
      parameters:{type:'object',additionalProperties:false,required:['turnId'],properties:{turnId:{type:'string'}}},output,
      async execute({turnId},exec) {
        if (depthOf(exec.agent)!==0 || !/^[0-9a-f-]{36}$/.test(turnId)) throw Error('Invalid peer task.');
        const turn = await peerRequest('/v1/turns/'+turnId);
        const list = await peerRequest('/v1/sessions');
        if (!list.sessions.some(s=>s.id===turn.sessionId && s.title===other+' · '+config.peer.project))
          throw Error('The task is not in this project peer session.');
        return {status:turn.status,reply:turn.reply};
      },
    });
  }
  if (config.workspace) ctx.tools.register({
    name: 'list_project_files', description: 'List files and directories at a project-relative directory.',
    parameters: { type:'object', additionalProperties:false, properties:{ path:{type:'string'} } }, output,
    async execute({path = '.'}) {
      const directory = await projectFile(path);
      const entries = await readdir(directory,{withFileTypes:true});
      return {path, entries:entries.slice(0,500).map(entry=>({name:entry.name,kind:entry.isDirectory()?'directory':entry.isFile()?'file':'other'}))};
    },
  });
  if (config.workspace && editable) ctx.tools.register({
    name:'create_project_file', description:'Create a new UTF-8 project file. Parent directory must already exist.',
    parameters:{type:'object',additionalProperties:false,required:['path','text'],properties:{path:{type:'string'},text:{type:'string'}}}, output,
    async execute({path,text},exec) {
      if (!path || isAbsolute(path)) throw Error('Provide a relative project path.');
      if (config.boundedWorktree && reservedWorktreePath(path)) throw Error('Git metadata is outside this worktree task.');
      const sizeBytes=Buffer.byteLength(text);
      if (sizeBytes>MAX_TEXT_BYTES || text.includes('\0')) throw Error('Text file exceeds the allowed size or contains NUL.');
      const parent = await projectFile(dirname(path));
      const name = basename(path);
      if (name==='.' || name==='..') throw Error('Provide a file name.');
      const target = resolve(parent,name);
      const session = exec.agent.session.id;
      const digest = createHash('sha256').update(text,'utf8').digest('hex');
      const receipts = fileReceiptDirectory();
      const owners = receipts ? fileReceiptOwnersDirectory() : undefined;
      const receiptKey = receipts ? createReceiptKey({session,target,text}) : undefined;
      const existingFileHash = async () => {
        try {
          const canonical=await projectFile(display(target));
          if (canonical!==target) return undefined;
          return await currentFileHash(canonical);
        } catch { return undefined; }
      };
      const createResult = verified => ({file:display(target),additions:fileChangeLineCount(text),sha256:digest,
        ...(verified ? {artifact:{relativePath:display(target).split(sep).join('/'),sizeBytes}} : {})});
      const createConflict = () => Object.assign(
        Error('This path already exists or belongs to another session\'s creation.'), {code:'EEXIST'});
      if (receipts) {
        const saved = await readFileReceipt(receipts,receiptKey).catch(error => {
          console.error('Unable to read file receipt:', error.code ?? error.message);
          return undefined;
        });
        const currentHash = await existingFileHash();
        if (saved?.state==='done' && saved.kind==='create' && saved.session===session && saved.target===target &&
            saved.before===null && currentHash===saved.after) return saved.result;
        if (currentHash===digest) {
          const foreign = await findCreateReceipts(receipts,{target,text}).catch(error => {
            console.error('Unable to read file receipts:', error.code ?? error.message);
            return [];
          });
          const markers = await findCreateOwners(owners,{target});
          if (foreign.some(({receipt}) => receipt.session!==session) ||
              markers.some(({owner}) => owner.session!==session)) throw createConflict();
          // An identical file is recovered only when this session owns the same
          // content durably; the bytes alone are not proof of this logical create.
          if (!markers.some(({owner}) => owner.session===session && owner.textHash===digest))
            throw createConflict();
          const result=createResult(true);
          await storeFileReceipt(receipts,receiptKey,{version:FILE_RECEIPT_VERSION,kind:'create',session,target,
            before:null,after:digest,result,createdAt:new Date().toISOString(),state:'done'});
          await safeFileTrace({event:'create',session,depth:depthOf(exec.agent),file:result.file,inserted:text.slice(0,480)});
          return result;
        }
        if (currentHash===undefined) {
          // The ownership marker is the pre-creation durable record. Its write is
          // strict: EACCES/ENOSPC must fail before open(target, 'wx') creates a file
          // with no persistent record.
          const markers = await findCreateOwners(owners,{target});
          if (markers.some(({owner}) => owner.session!==session)) throw createConflict();
          await writeCreateOwner(owners,createOwnerKey({session,target,text}),{version:FILE_RECEIPT_VERSION,
            kind:'create-owner',session,target,textHash:digest,createdAt:new Date().toISOString()});
        }
      }
      const journal = process.env.MUSE_HARNESS_EDIT_JOURNAL;
      const recordUndo = journal ? await prepareUndo(journal,target,null,text) : undefined;
      const handle = await open(target,'wx');
      try {
        await handle.writeFile(text,{encoding:'utf8',signal:exec.signal});
        await recordUndo?.();
      }
      catch(error) { await handle.close(); await unlink(target); throw error; }
      let verifiedPath;
      try {
        const canonical=await projectFile(display(target));
        const [opened,current]=await Promise.all([handle.stat({bigint:true}),lstat(canonical,{bigint:true})]);
        if (opened.isFile() && current.isFile() && opened.ino!==0n && opened.ino===current.ino &&
            opened.dev===current.dev && current.size===BigInt(sizeBytes)) verifiedPath=canonical;
      } catch { /* Keep the creation result even when the live file identity cannot be proved. */ }
      await handle.close();
      const result=createResult(Boolean(verifiedPath));
      if (receipts) await storeFileReceipt(receipts,receiptKey,{version:FILE_RECEIPT_VERSION,kind:'create',session,target,
        before:null,after:digest,result,createdAt:new Date().toISOString(),state:'done'});
      await safeFileTrace({event:'create',session,depth:depthOf(exec.agent),file:result.file,inserted:text.slice(0,480)});
      return result;
    },
  });
  ctx.tools.register({
    name: 'read_project_lines', description: config.workspace ? 'Read numbered lines of a project-relative file.' : 'Read the selected project document. Omit path to read it, or supply the name of that same document.',
    parameters: { type: 'object', additionalProperties: false, properties: {
      path: {type:'string'}, start: { type: 'integer', minimum: 1 }, count: { type: 'integer', minimum: 1, maximum: 200 },
    } }, output,
    async execute({ path, start = 1, count = 50 }, exec) {
      const target = await projectFile(path);
      const file = await open(target, 'r');
      let stat, bytes;
      try {
        stat = await file.stat();
        if (stat.size > MAX_TEXT_BYTES) throw Error('Document exceeds the 2 MiB text reader limit');
        bytes = await file.readFile({ signal: exec.signal });
      } finally { await file.close(); }
      const canEdit=editable && (config.workspace || depthOf(exec.agent) === 0);
      const {lines,binding,endOfFile}=projectTextRange(bytes,canEdit ? stat.mode : undefined,start,count);
      if (binding) {
        rememberRead(exec.agent.session.id+'\0'+target,binding);
      }
      await trace({ event: 'read', session: exec.agent.session.id, depth: depthOf(exec.agent), file:display(target), start, lines: lines.length });
      return {file:display(target),text:numberedLines(lines,start),endOfFile};
    },
  });
  if (editable) ctx.tools.register({
    name: 'edit_project_text', description: 'Replace one unique literal in a project file. Use the lines already shown in the maintenance excerpt or read the target range first. Read the updated file before another edit.',
    parameters: { type: 'object', additionalProperties: false, required: ['oldText', 'newText'], properties: {
      path: {type:'string'}, oldText: { type: 'string', minLength: 1 }, newText: { type: 'string' },
    } }, output,
    async execute({ path, oldText, newText }, exec) {
      if (!config.workspace && depthOf(exec.agent) !== 0) throw Error('Only the main assistant can edit this target.');
      const session = exec.agent.session.id;
      const target = await projectFile(path), key = session+'\0'+target;
      const receipts = fileReceiptDirectory();
      const oldTextDigest = textHash(oldText), newTextDigest = textHash(newText);
      let prior = reads.get(key), receiptEntry;
      if (receipts) {
        if (prior) {
          const exactKey = editReceiptKey({session,target,before:prior.revision,oldText,newText});
          const saved = await readFileReceipt(receipts,exactKey).catch(error => {
            console.error('Unable to read file receipt:', error.code ?? error.message);
            return undefined;
          });
          if (saved && saved.kind==='edit' && saved.session===session && saved.target===target &&
              saved.before===prior.revision) receiptEntry={key:exactKey,receipt:saved};
        }
        const current = await currentFileHash(target);
        if (!receiptEntry) {
          const matches = await findEditReceipts(receipts,{session,target,oldText,newText}).catch(error => {
            console.error('Unable to read file receipts:', error.code ?? error.message);
            return [];
          });
          const completed = matches.filter(({receipt}) => receipt.after===current &&
            (receipt.state==='done' || receipt.state==='pending'));
          if (completed.length===1) receiptEntry=completed[0];
          else if (completed.length>1) throw staleFileError();
          else {
            const redoable = matches.filter(({receipt}) => receipt.state==='pending' && receipt.before===current);
            if (redoable.length===1) receiptEntry=redoable[0];
            else if (matches.length) throw staleFileError();
          }
        }
        if (receiptEntry) {
          const {receipt}=receiptEntry;
          if (receipt.state==='done' && receipt.after===current) return receipt.result;
          if (receipt.state==='pending' && receipt.after===current) {
            await storeFileReceipt(receipts,receiptEntry.key,{...receipt,state:'done'});
            return receipt.result;
          }
          if (receipt.state==='pending' && receipt.before===current) {
            // The previous attempt stopped before its publish. Use the current
            // bytes as the full read range, then let editProjectText revalidate
            // the unique match and CAS before publishing.
            const bytes = await readFile(target);
            prior={revision:current,mode:(await lstat(target)).mode&0o777,ranges:[{start:0,end:bytes.length}]};
          } else throw staleFileError();
        }
      }
      let plan;
      if (receipts) {
        try {
          plan = planEditText(await readFile(target,{signal:exec.signal}),prior,oldText,newText);
        } catch (error) {
          if (error.code==='STALE_FILE') {
            reads.delete(key);
            await safeFileTrace({event:'stale_edit',session});
          }
          throw error;
        }
      }
      let plannedKey, plannedAt;
      if (receipts) {
        plannedKey=editReceiptKey({session,target,before:plan.before,oldText,newText});
        plannedAt=receiptEntry?.receipt.createdAt ?? new Date().toISOString();
        // The pending receipt must be durable before editProjectText publishes
        // its lock-file rename. A failure here stops the edit before any change.
        await writeFileReceipt(receipts,plannedKey,{version:FILE_RECEIPT_VERSION,kind:'edit',session,target,
          before:plan.before,after:plan.after,result:{file:display(target),...plan},createdAt:plannedAt,
          state:'pending',oldTextHash:oldTextDigest,newTextHash:newTextDigest});
      }
      let change;
      try {
        change = await editProjectText(target, prior, oldText, newText, exec.signal);
      } catch (error) {
        if (error.code === 'STALE_FILE') {
          reads.delete(key);
          await safeFileTrace({ event: 'stale_edit', session });
        }
        throw error;
      }
      reads.delete(key);
      const result={file:display(target),...change};
      if (receipts && plannedKey) await storeFileReceipt(receipts,plannedKey,{version:FILE_RECEIPT_VERSION,kind:'edit',
        session,target,before:change.before,after:change.after,result,createdAt:plannedAt,state:'done',
        oldTextHash:oldTextDigest,newTextHash:newTextDigest});
      await safeFileTrace({ event: 'edit', session, depth:depthOf(exec.agent), ...change, ...(config.chatEvents ? {
        file: display(target), removed: oldText.slice(0, 480), inserted: newText.slice(0, 480),
      } : {}) });
      return result;
    },
  });
  if (!config.boundedWorktree && !config.secretary && (config.nodeTest || config.workspace)) ctx.tools.register({
    name: 'run_project_test', description: config.workspace ? 'Run a project test command using executable name and separate arguments, with a project-relative working directory.'+
      (config.background?' Use background for independent work. It returns a job ID and reports completion to this conversation.':'')
      : 'Run the existing Node test selected by the user and return its output and exit status.',
    parameters: { type: 'object', additionalProperties: false, properties: {
      command:{type:'string'}, args:{type:'array',items:{type:'string'}}, directory:{type:'string'},
      ...(config.workspace&&config.background?{background:{type:'boolean'}}:{})
    } }, output,
    async execute({command, args: suppliedArgs = [], directory = '.', background=false}, exec) {
      if (!config.workspace && depthOf(exec.agent) !== 0) throw Error('Only the main assistant can run the selected test.');
      if (config.workspace) {
        if (!command || /[\\/]/.test(command)) throw Error('Provide the executable name and arguments separately.');
        const cwd = await projectFile(directory);
        const label=[command,...suppliedArgs].join(' ');
        const run=async signal=>{
          let result;
          try {
            const {stdout,stderr}=await promisify(execFile)(command,suppliedArgs,{cwd,timeout:120000,maxBuffer:256*1024,signal,windowsHide:true});
            result=testResult(0,stdout,stderr);
          } catch(error) {
            if (typeof error.code!=='number') throw error;
            result=testResult(error.code,error.stdout??'',error.stderr??'');
          }
          await trace({event:'test',session:exec.agent.session.id,depth:depthOf(exec.agent),file:label,exitCode:result.exitCode,output:result.output.slice(-1000)});
          return result;
        };
        if (!background) return run(exec.signal);
        const jobs=ctx.get('jobs');
        if (!config.background||!jobs) throw Error('Background project commands are unavailable in this session.');
        exec.signal.throwIfAborted();
        const jobId=jobs.start({kind:'project-test',label:label.slice(0,200),owner:exec.agent.id,
          toolCall:{callId:exec.callId,rootCallId:exec.rootCallId},outputLimitBytes:8000,
          run(job) {
            const stop=new AbortController();
            const done=run(stop.signal).then(result=>{
              if (result.output) job.append(result.output);
              return {status:result.exitCode===0?'completed':'failed',detail:'exit code '+result.exitCode};
            }).catch(error=>({status:stop.signal.aborted?'killed':'failed',detail:error.message.slice(0,400)}));
            return {cancel:()=>stop.abort(),done};
          },
        });
        return {jobId,status:'running'};
      }
      const dirs = [...new Set([dirname(config.filePath), dirname(config.nodeTest)])];
      // The Node test runner resolves absolute arguments as globs from the filesystem root.
      const args = ['--permission', ...dirs.map((dir) => '--allow-fs-read=' + dir), '--test-isolation=none', '--test', './' + basename(config.nodeTest)];
      const env = Object.fromEntries(['SystemRoot', 'WINDIR', 'LANG', 'TZ'].filter((k) => process.env[k]).map((k) => [k, process.env[k]]));
      let result;
      try {
        const { stdout, stderr } = await promisify(execFile)(process.execPath, args, { cwd: dirname(config.nodeTest), env,
          timeout: 30000, maxBuffer: 256 * 1024, signal: exec.signal, windowsHide: true });
        result = testResult(0,stdout,stderr);
      } catch (error) {
        if (typeof error.code !== 'number') throw error;
        result = testResult(error.code,error.stdout??'',error.stderr??'');
      }
      await trace({ event: 'test', session: exec.agent.session.id, exitCode: result.exitCode,
        ...(config.chatEvents ? { file: basename(config.nodeTest), output: result.output.slice(-1000) } : {}) });
      return result;
    },
  });
  ctx.tools.register({
    name: 'delegate', description: 'Assign a distinct subtask to a child. '+(config.background
      ? 'Returns once dispatched. Work independently or finish the current turn while the child runs. The child result is delivered to this conversation.'
      : 'Waits for the child reply.')+' '+(config.secretary
      ? 'Children can gather and summarize evidence from the selected material.'
      : config.workspace
      ? 'Children can inspect, edit and test assigned project files. Use separate files for concurrent workers.'
      : 'Children can read the selected document. Include any required test output in the instruction.'),
    parameters: { type: 'object', additionalProperties: false, required: ['instruction'], properties: {
      title: {type:'string',minLength:1,maxLength:100},
      instruction: {type:'string',minLength:1},
    } }, output,
    async execute({ title, instruction }, exec) {
      const parent = exec.agent;
      if (depthOf(parent) >= maxDepth) throw Error('delegation-depth-exceeded');
      const childId = randomUUID();
      const label = title?.trim() || instruction.trim().split('\n')[0].slice(0,100);
      const activation = await ctx.subagents.startActivation({ provider: 'spawn', childId, delivery: config.background ? 'parent' : 'caller',
        label, signal: exec.signal,
        request: { parent, maxDepth, prompt: [{ type: 'text', text: instruction }] },
      });
      const edge = { parent: parent.session.id, parentToolCallId: parent.session.id+'/'+exec.callId,
        child: childId, title:label, instruction:instruction.slice(0,1600), depth: depthOf(parent) + 1 };
      const settled = async () => {
        const result=await activation.result;
        const reply=result.output.filter(block=>block.type==='text').map(block=>block.text).join('\n');
        await trace({event:'returned',...edge,status:result.stopReason,hasReply:Boolean(reply.trim()),
          ...(config.chatEvents && reply.trim() ? {reply:reply.slice(0,2400)} : {})});
        return {result,reply};
      };
      if (config.background) {
        // Observe settlement immediately, including a child that ends during trace publication.
        const outcome=activation.result.then(()=>true,()=>false);
        try { await trace({event:'delegated',...edge}); }
        catch (error) { await activation.dispose().catch(()=>{}); throw error; }
        void outcome.then(ok=>ok ? settled() : trace({event:'returned',...edge,status:'error'}))
          .catch(error=>{ console.error('Unable to record the child result:',error.message); });
        return {childId,status:'running'};
      }
      const cancel = () => { void activation.dispose().catch(() => {}); };
      exec.signal.addEventListener('abort', cancel, { once: true });
      try {
        if (exec.signal.aborted) cancel();
        await trace({ event: 'delegated', ...edge });
        const {result,reply}=await settled();
        if (result.stopReason !== 'completed' || !reply.trim()) throw Error('Child did not finish with a reply: ' + result.stopReason);
        return { childId, reply };
      } finally { exec.signal.removeEventListener('abort', cancel); }
    },
  });
}
