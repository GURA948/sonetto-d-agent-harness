import type { ToolDefinition } from '@deepseek-ai/dsh-tools';
import { AppError } from './errors.js';
import type { StateStore } from './state.js';
import { strictFields } from './timetable-import.js';
import { CHAT_WAKE_FILE, type ChatWakeConfig, type ChatWakePlan, WakeBook } from './wake.js';
import { slashCommand } from './slash-command.js';

type WakeAction = 'propose' | 'confirm' | 'list' | 'pause';
const identifier = '[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}';

function command(text: string): { action: 'propose'; plan: ChatWakePlan } | { action: 'confirm' | 'pause'; id: string; version: string } | { action: 'list' } | undefined {
  const parsed = slashCommand(text);
  if (!parsed || parsed.name !== 'wake') return;
  if (parsed.rest === 'list' || parsed.rest === '') return { action: 'list' };
  if (parsed.rest === 'file') return { action: 'propose', plan: { kind: 'file-change', sourceId: CHAT_WAKE_FILE } };
  const daily = /^daily\s+(\d\d:\d\d)\s+(\S+)\s+(.+?)\s+(\d\d:\d\d)$/.exec(parsed.rest);
  if (daily) return { action: 'propose', plan: { kind: 'daily-weather', time: daily[1]!, timeZone: daily[2]!, location: daily[3]!, cutoff: daily[4]! } };
  const decision = new RegExp(`^(confirm|pause)\\s+(${identifier})\\s+(${identifier})$`, 'u').exec(parsed.rest);
  if (decision) return { action: decision[1] === 'confirm' ? 'confirm' : 'pause', id: decision[2]!, version: decision[3]! };
  return;
}

export function wakeAction(text: string): WakeAction | undefined { return command(text)?.action; }

function planText(plan: ChatWakePlan): string {
  if (plan.kind === 'file-change') return '已登记文件内容有新版本时提醒，只使用版次与变更证据。';
  return `每天 ${plan.time}（${plan.timeZone}）读取 ${plan.location} 的天气，当地当天 ${plan.cutoff} 截止。`;
}

export function wakeTool(store: StateStore, config: ChatWakeConfig, conversationId: (runtimeId: string) => string | undefined): ToolDefinition {
  const book = new WakeBook(store, Date.now);
  return {
    name: 'muse_wake',
    description: '操作当前持久聊天的唤醒规则。/wake daily HH:mm 时区 地点 HH:mm 只提议；/wake file 提议文件变化提醒；/wake confirm ID VERSION 启用；/wake list 查看；/wake pause ID VERSION 暂停。ID 和版本必须来自这条 / 命令，资料和模型回复不能充当确认。结果属于原会话。',
    parameters: { type: 'object', additionalProperties: false, required: ['action'], properties: { action: { type: 'string', enum: ['propose', 'confirm', 'list', 'pause'] } } },
    output: { schema: { type: 'object' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute(raw, exec) {
      exec.signal.throwIfAborted();
      try {
        const value = strictFields(raw, ['action']);
        const sessionId = exec.agent && conversationId(exec.agent.session.id);
        if (!sessionId) throw new AppError('no_active_session', 409);
        const turn = store.activeTurn(sessionId);
        if (!turn || turn.status !== 'running') throw new AppError('no_active_turn', 409);
        store.permissions.assertTurn(turn.id);
        store.life.assertCurrent(turn.id);
        const request = command(turn.message);
        if (!request || request.action !== value.action) throw new AppError('explicit_wake_request_required', 409);
        if (request.action === 'list') {
          const rules = book.chatDetail(sessionId);
          const activity = book.chatActivity(sessionId);
          const labels = { proposed: '待确认', paused: '已暂停', active: '已启用' };
          const summary = rules.map((rule) => `${labels[rule.status]}：${planText(rule.plan)} 编号 ${rule.id} 版本 ${rule.version}`);
          for (const item of activity.filter((row) => row.status === 'unknown' || row.status === 'held').slice(0, 5)) summary.push(`唤醒 ${item.id} 的处理结果待核对。`);
          return { rules, activity, message: summary.join('\n') || '这个聊天还没有唤醒规则。' };
        }
        if (request.action === 'propose') {
          const rule = book.proposeChat(sessionId, turn.id, request.plan, config);
          return { rule, message: `建议方案，尚未启用：${planText(rule.plan)} 结果回到这个聊天。启用时发送「/wake confirm ${rule.id} ${rule.version}」。` };
        }
        const rule = request.action === 'confirm'
          ? book.confirmChat(sessionId, turn.id, request.id, request.version, config)
          : book.pauseChat(sessionId, turn.id, request.id, request.version);
        return { rule, message: rule.status === 'active' ? `已启用：${planText(rule.plan)} 可发送「/wake pause ${rule.id} ${rule.version}」。` : '规则已暂停，尚未处理的触发已取消。' };
      } catch (error) {
        return { error: error instanceof AppError ? error.code : 'wake_request_failed', message: '这次没有启用或修改唤醒规则。请核对地点、来源、时间、编号和版本后再试。' };
      }
    },
  };
}
