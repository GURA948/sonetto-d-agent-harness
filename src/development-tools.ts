import type { ToolDefinition } from '@deepseek-ai/dsh-tools';
import { AppError } from './errors.js';
import { strictFields } from './timetable-import.js';
import { DevelopmentService, DEVELOPMENT_LABELS } from './development.js';
import { HOUYUTING } from './fixtures/houyuting.js';
import { HOUYUTING_COMMAND } from './development-sample.js';
import { slashCommand } from './slash-command.js';

export interface DevelopmentArgs { action: 'start' | 'list' | 'instruct' | 'stop' | 'adopt' | 'recover' }
export function parseDevelopmentArgs(raw: unknown): DevelopmentArgs {
  const value = strictFields(raw, ['action']);
  if (!['start', 'list', 'instruct', 'stop', 'adopt', 'recover'].includes(String(value.action))) throw new AppError('invalid_development_action');
  return value as unknown as DevelopmentArgs;
}
export function developmentAction(text: string): DevelopmentArgs['action'] | undefined {
  const command = slashCommand(text);
  if (!command || command.name !== 'dev') return;
  const verb = command.rest.split(/\s+/)[0];
  if (verb === 'start' || verb === 'rework') return 'start';
  if (verb === 'list') return 'list';
  if (verb === 'instruct') return 'instruct';
  if (verb === 'stop') return 'stop';
  if (verb === 'adopt') return 'adopt';
  if (verb === 'recover') return 'recover';
  return;
}
export function developmentTool(service: DevelopmentService, conversationId: (runtimeId: string) => string | undefined = (id) => id): ToolDefinition {
  return { name: 'muse_development', description: `虚构开发监督。/dev start、/dev rework 或 ${HOUYUTING_COMMAND} 才 start；/dev list 用 list；/dev instruct ID 要求 用 instruct；/dev stop ID 用 stop；/dev adopt 原会话ID 用 adopt；/dev recover ID 用 recover。ID 和权限由执行端读取这条 / 命令，模型不能代填。只用 mock，不登录、不运行真实 Codex 网络、不部署。独立检查通过仍等用户确认当前产物版本。`,
    parameters: { type: 'object', additionalProperties: false, required: ['action'], properties: { action: { type: 'string', enum: ['start', 'list', 'instruct', 'stop', 'adopt', 'recover'] } } },
    output: { schema: { type: 'object' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute(raw, exec) {
      exec.signal.throwIfAborted();
      try {
        const args = parseDevelopmentArgs(raw), sessionId = exec.agent && conversationId(exec.agent.session.id);
        if (!sessionId) throw new AppError('no_active_session');
        const turn = service.store.activeTurn(sessionId);
        if (!turn || turn.status !== 'running') throw new AppError('no_active_turn', 409);
        service.store.life.assertCurrent(turn.id);
        const text = turn.message.trim();
        if (developmentAction(text) !== args.action) throw new AppError('explicit_development_request_required', 409);
        if (args.action === 'list') {
          const tasks = service.list(slashCommand(text)?.rest.includes('all') ? undefined : sessionId).map((row) => service.detail(row.id));
          return { tasks, message: tasks.map(({ task }) => `${task.title}（${task.id}）：${DEVELOPMENT_LABELS[task.status]}。${task.summary}${task.blocker ?? ''}\n下一步：${task.nextStep}`).join('\n') || '还没有开发任务。可以发送 /dev start。' };
        }
        if (args.action === 'start') {
          if (text === HOUYUTING_COMMAND) {
            const task = service.createHouyuting(sessionId, turn.id);
            return { taskId: task.id, sourceTurnId: turn.id, message: HOUYUTING.conversation.acknowledgement };
          }
          const broken = slashCommand(text)?.rest.startsWith('rework') === true;
          const task = service.create({ sessionId, requestKey: turn.id, workspace: `paper-${turn.id}`, title: '虚构纸星清单', instruction: broken ? '演练产物错误' : '完成虚构纸星清单并给我试用。', decision: 'start_synthetic' });
          return { task, message: `已开始跟进虚构纸星清单。任务：${task.id}。关闭页面后仍由服务端继续；从「开发任务」看实际进展、检查和同版试用文件。` };
        }
        if (args.action === 'adopt') {
          const threadId = text.replace(/^\/dev\s+adopt\s+/, '').replace(/[。！!]$/, '');
          const task = await service.adopt({ sessionId, requestKey: turn.id, threadId, decision: 'follow_synthetic' });
          return { task, message: `${task.summary}${task.blocker ?? ''}${task.nextStep}` };
        }
        const id = text.match(/[0-9a-f-]{36}/)![0], row = service.get(id);
        if (args.action === 'instruct') {
          const instruction = service.instruct(id, { sessionId: row.sessionId, requestKey: turn.id, text: text.replace(/^\/dev\s+instruct\s+[0-9a-f-]{36}\s+/u, '') });
          return { instruction, message: `新要求已记录，版本 ${instruction.revision}。实际接收轮次会在任务里显示；外部正在运行的任务会等当前轮结束后沿原会话转达。` };
        }
        if (args.action === 'recover') { const task = await service.recover(id); return { task, message: `${task.summary}${task.nextStep}` }; }
        const task = await service.stop(id, { sessionId: row.sessionId, version: row.version, decision: 'stop' });
        return { task, message: `${task.summary}${task.blocker ?? ''}${task.nextStep}` };
      } catch (error) { return { error: error instanceof AppError ? error.code : 'development_request_failed', message: '这次没有新增或重放开发动作。请在「开发任务」核对原会话、送达状态和当前产物，再继续。' }; }
    },
  };
}
