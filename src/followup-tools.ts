import type { ToolDefinition } from '@deepseek-ai/dsh-tools';
import { AppError } from './errors.js';
import { strictFields } from './timetable-import.js';
import { MonitoringService, monitorPlan, monitoringRequest, planText, type MonitorPlan } from './monitoring.js';
import { BrowserTakeoverService } from './browser-takeover.js';
import { slashCommand } from './slash-command.js';

export interface MonitorArgs { action: 'request' | 'propose' | 'agree' | 'list' | 'cancel'; id?: string; plan?: MonitorPlan }
export function parseMonitorArgs(raw: unknown): MonitorArgs {
  const value = strictFields(raw, ['action', 'id', 'plan']);
  if (!['request', 'propose', 'agree', 'list', 'cancel'].includes(String(value.action)) || (value.id !== undefined && (typeof value.id !== 'string' || !/^[0-9a-f-]{36}$/.test(value.id)))) throw new AppError('invalid_monitor_input');
  return { action: value.action as MonitorArgs['action'], ...(typeof value.id === 'string' ? { id: value.id } : {}), ...(value.plan === undefined ? {} : { plan: monitorPlan(value.plan) }) };
}
export function monitorTool(service: MonitoringService, conversationId: (runtimeId: string) => string | undefined = (id) => id): ToolDefinition {
  return { name: 'muse_monitor', description: '合成来源订阅监测。request 只在用户发送 /monitor price 100 或 /monitor price 100 stop、/monitor price 100 3、/monitor codex 后直接创建。其他建议只能 propose，传完整 plan；用户发送 /monitor agree 或 /monitor agree ID 后 agree。list 查看来源、条件、原始出处、故障和命中；cancel 须用户发送 /monitor cancel ID。来源仅 fixture-price/fixture-codex，没有真实价格或官方发言，不登录、不联网。',
    parameters: { type: 'object', additionalProperties: false, required: ['action'], properties: {
      action: { type: 'string', enum: ['request', 'propose', 'agree', 'list', 'cancel'] }, id: { type: 'string' },
      plan: { type: 'object', additionalProperties: false, required: ['sourceId', 'condition', 'stop', 'intervalSeconds'], properties: {
        sourceId: { type: 'string', enum: ['fixture-price', 'fixture-codex'] }, condition: { type: 'object', properties: { kind: { type: 'string', enum: ['price', 'keywords'] }, belowCents: { type: 'integer' }, all: { type: 'array', items: { type: 'string' } } } },
        stop: { type: 'object', required: ['afterFirstMatch', 'maxChecks', 'until'], properties: { afterFirstMatch: { type: 'boolean' }, maxChecks: { type: ['integer', 'null'] }, until: { type: ['integer', 'null'] } } }, intervalSeconds: { type: 'integer' },
      } },
    } }, output: { schema: { type: 'object' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute(raw, exec) {
      exec.signal.throwIfAborted();
      try {
        const args = parseMonitorArgs(raw), sessionId = exec.agent && conversationId(exec.agent.session.id);
        if (!sessionId) throw new AppError('no_active_session');
        const turn = service.store.activeTurn(sessionId);
        if (!turn || turn.status !== 'running') throw new AppError('no_active_turn', 409);
        service.store.life.assertCurrent(turn.id);
        if (args.action === 'list') {
          const subscriptions = service.list(sessionId), hits = service.hits(sessionId);
          return { subscriptions, proposals: service.proposals(sessionId), hits,
            message: subscriptions.map((row) => `${planText(row.plan)} ${row.status === 'active' ? '监测中' : row.status === 'completed' ? '已结束' : '已取消'}${row.lastError ? '；来源检查失败，稍后续查' : ''}；监测 ${row.id}`).join('\n') || '还没有启用订阅监测。可在信息监测页核对合成方案，或发送 /monitor price 100。' };
        }
        if (args.action === 'request' || args.action === 'propose') {
          const request = monitoringRequest(turn.message);
          if (args.action === 'request' && (!request || (args.plan && JSON.stringify(args.plan) !== JSON.stringify(request)))) throw new AppError('explicit_monitor_request_required', 409);
          const plan = args.action === 'request' ? request! : args.plan;
          if (!plan) throw new AppError('invalid_monitor_input');
          const proposal = service.propose({ sessionId, requestKey: `turn:${turn.id}`, sourceTurnId: turn.id, plan });
          if (args.action === 'request') {
            const subscription = service.agree(proposal.id, { sessionId, version: proposal.version, decision: 'agree' }, turn.id);
            return { subscription, message: `已按你的要求启用合成监测：${planText(plan)} 结果回到本对话；投递仅走模拟通道。` };
          }
          return { proposal, message: `建议方案，尚未启用：${planText(plan)} 需要时发送 /monitor agree ${proposal.id}，或在页面确认。` };
        }
        if (args.action === 'agree') {
          const command = slashCommand(turn.message);
          const consentId = command?.name === 'monitor' && command.rest.startsWith('agree') ? command.rest.match(/[0-9a-f-]{36}/)?.[0] : undefined;
          if (!command || command.name !== 'monitor' || !command.rest.startsWith('agree') || (args.id && consentId && args.id !== consentId)) throw new AppError('explicit_agreement_required', 409);
          const all = service.proposals(sessionId), pending = all.filter((row) => !row.acceptedId);
          const choices = consentId ? all.filter((row) => row.id === consentId) : pending.length ? pending : all;
          if (choices.length !== 1 || (args.id && choices[0]!.id !== args.id)) throw new AppError('choose_monitor_proposal', 409);
          const proposal = choices[0]!, subscription = service.agree(proposal.id, { sessionId, version: proposal.version, decision: 'agree' }, turn.id);
          return { subscription, message: `订阅监测已启用：${planText(subscription.plan)} 结果回本对话。` };
        }
        const command = slashCommand(turn.message);
        const cancelId = command?.name === 'monitor' && command.rest.startsWith('cancel') ? command.rest.match(/[0-9a-f-]{36}/)?.[0] : undefined;
        if (!cancelId || (args.id && args.id !== cancelId)) throw new AppError('explicit_cancel_required', 409);
        const row = service.get(cancelId);
        const subscription = service.cancel(row.id, { sessionId, version: row.version, decision: 'cancel' });
        return { subscription, message: '这项监测已取消，后续检查和未完成投递已停止。' };
      } catch (error) { return { error: error instanceof AppError ? error.code : 'monitor_request_failed', message: '这次没有启用或修改监测。请在「信息监测」中核对具体来源、条件和结束方式后确认；有多个建议时请指定方案。' }; }
    },
  };
}

export interface BrowserArgs { action: 'list' | 'demo' | 'verify' }
export function parseBrowserArgs(raw: unknown, verification = false): BrowserArgs {
  const value = strictFields(raw, ['action']);
  if (value.action !== 'list' && value.action !== 'demo' && !(verification && value.action === 'verify')) throw new AppError('invalid_browser_action');
  return value as unknown as BrowserArgs;
}
type VerifyBrowser = (runtimeId: string, turnId: string, callId: string, signal: AbortSignal) => Promise<{ verified: boolean; clicks: number; message: string }>;
export function browserTool(service: BrowserTakeoverService, conversationId: (runtimeId: string) => string | undefined = (id) => id, verify?: VerifyBrowser): ToolDefinition {
  return { name: 'muse_browser', description: 'demo 须用户发送 /browser demo，仅创建模拟演练。list 查询当前会话的模拟任务。' +
      (verify ? '当前配对用户发送 /browser verify 时，verify 打开固定验证页，等待用户在原任务显式交还，再核验同一页面。' : '') +
      '模型无法领取控制权、获取画面或输入。禁止传密码、验证码、页面原文或控制凭据。',
    parameters: { type: 'object', additionalProperties: false, required: ['action'], properties: { action: { type: 'string', enum: verify ? ['list', 'demo', 'verify'] : ['list', 'demo'] } } },
    output: { schema: { type: 'object' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute(raw, exec) {
      exec.signal.throwIfAborted();
      let verifying = false;
      try {
        const args = parseBrowserArgs(raw, Boolean(verify));
        verifying = args.action === 'verify';
        const runtimeId = exec.agent?.session.id, sessionId = runtimeId && conversationId(runtimeId);
        if (!runtimeId || !sessionId) throw new AppError('no_active_session');
        const turn = service.store.activeTurn(sessionId);
        if (!turn || turn.status !== 'running') throw new AppError('no_active_turn', 409);
        service.store.life.assertCurrent(turn.id);
        if (args.action === 'verify' && verify) {
          if (exec.parent || exec.rootCallId !== exec.callId) throw new AppError('explicit_browser_request_required', 403);
          return await verify(runtimeId, turn.id, exec.callId, exec.signal);
        }
        if (args.action === 'demo') {
          if (slashCommand(turn.message)?.name !== 'browser' || slashCommand(turn.message)?.rest !== 'demo') throw new AppError('explicit_browser_request_required', 409);
          const existing = service.list().find((task) => task.sourceTurnId === turn.id);
          const created = existing ?? service.create({ sessionId, decision: 'simulate' }, turn.id);
          const task = existing ?? service.needUser(created.id, created.version);
          return { task, message: '模拟浏览器任务在等你接管。从「待处理」或「浏览器接管」进入原模拟页面。助手读取和输入已暂停；没有登录任何网站，请不要输入真实密码或验证码。' };
        }
        const tasks = service.list().filter((row) => row.sessionId === sessionId);
        return { tasks, message: tasks.map((row) => `${row.title}：${row.reason}`).join('\n') || '还没有模拟浏览器任务。可以发送 /browser demo。' };
      } catch (error) {
        return { error: error instanceof AppError ? error.code : 'browser_request_failed',
          message: verifying ? '原浏览器核验未完成。' : '模拟浏览器任务没有变更。可以发送 /browser demo 开始演练。' };
      }
    },
  };
}
