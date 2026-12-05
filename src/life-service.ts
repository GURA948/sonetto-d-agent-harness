import type { ToolDefinition } from '@deepseek-ai/dsh-tools';
import { createHash } from 'node:crypto';
import { addCalendarDays, localCalendar } from './calendar.js';
import { AppError } from './errors.js';
import { shortText } from './life-state.js';
import { textRedactor } from './logger.js';
import type { StateStore } from './state.js';
import { slashCommand } from './slash-command.js';

export interface LifeArgs { action: string; title?: string; id?: string; query?: string; key?: string; value?: string; version?: string; dueDate?: string | null }
export const LIFE_ACTIONS = ['todo_add', 'todo_suggest', 'todo_agree', 'todo_list', 'todo_complete', 'todo_cancel', 'memory_read', 'memory_write', 'memory_forget', 'history_search'] as const;
export function parseLifeArgs(value: unknown): LifeArgs {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new AppError('invalid_life_input');
  const row = value as Record<string, unknown>;
  if (Object.keys(row).some((key) => !['action', 'title', 'id', 'query', 'key', 'value', 'version', 'dueDate'].includes(key))
    || !(LIFE_ACTIONS as readonly unknown[]).includes(row.action)) throw new AppError('invalid_life_input');
  for (const key of ['title', 'id', 'query', 'key', 'value', 'version']) if (row[key] !== undefined) shortText(row[key], key === 'value' ? 500 : 200);
  return row as unknown as LifeArgs;
}
export function requestedTodo(message: string, timeZone = 'Asia/Shanghai', now = Date.now()): { title: string; dueDate: string | null } | undefined {
  const command = slashCommand(message);
  if (!command || command.name !== 'todo' || !command.rest) return;
  let title = command.rest, date: string | null = null;
  const dated = /^(今天|明天|\d{4}-\d{2}-\d{2})\s+(.+)$/.exec(title);
  if (dated) {
    date = dated[1] === '今天' ? localCalendar(now, timeZone).date : dated[1] === '明天' ? addCalendarDays(localCalendar(now, timeZone).date, 1) : dated[1]!;
    title = dated[2]!;
  }
  return { title: shortText(title), dueDate: date };
}
export function memoryRequest(message: string): { kind: 'write'; key: string; value: string } | { kind: 'forget'; key: string } | undefined {
  const command = slashCommand(message);
  if (!command) return;
  if (command.name === 'forget') return { kind: 'forget', key: shortText(command.rest, 80) };
  if (command.name !== 'remember') return;
  const write = /^(.+?)[=＝：:](.+)$/.exec(command.rest);
  if (!write) return;
  return { kind: 'write', key: shortText(write[1], 80), value: shortText(write[2], 500) };
}

/** Model requests are checked against the real active user turn, never a model-supplied consent flag. */
export class LifeService {
  private readonly redact: (value: string) => string;
  constructor(readonly store: StateStore, private readonly timeZone = 'Asia/Shanghai', secrets: readonly string[] = []) { this.redact = textRedactor(secrets); }
  execute(raw: unknown, sessionId: string) {
    const args = parseLifeArgs(raw), session = this.store.session(sessionId), turn = this.store.activeTurn(sessionId);
    if (!turn || turn.status !== 'running') throw new AppError('no_active_turn', 409);
    const life = this.store.life;
    if (!['memory_read', 'memory_write', 'memory_forget'].includes(args.action)) life.assertCurrent(turn.id);
    if (args.action === 'todo_add') {
      const request = requestedTodo(turn.message, this.timeZone);
      if (!request || (args.title !== undefined && request.title !== args.title) || (args.dueDate !== undefined && request.dueDate !== args.dueDate)) throw new AppError('explicit_todo_request_required', 409);
      const todo = life.addTodo({ sessionId, ...request, requestKey: `turn:${turn.id}`, sourceTurnId: turn.id });
      return { todo, message: `已记下：${todo.title}${todo.dueDate ? `（${todo.dueDate}）` : '（没有设定时间）'}。` };
    }
    if (args.action === 'todo_suggest') {
      const title = this.redact(shortText(args.title));
      const existing = life.proposals(sessionId).find((row) => row.title === title && row.dueDate === (args.dueDate ?? null)
        && (!row.acceptedTodoId || life.todo(row.acceptedTodoId).status === 'open'));
      const sourceKey = `suggest:${createHash('sha256').update(`${title}:${args.dueDate ?? ''}:${turn.id}`).digest('hex')}`;
      const proposal = existing ?? life.propose({ sessionId, title, dueDate: args.dueDate, sourceKey, sourceTurnId: turn.id });
      return { proposal, message: proposal.acceptedTodoId ? `这项待办已经记下：${proposal.title}。` : `建议待办：${proposal.title}。要记到待办里吗？你同意后才会建立。` };
    }
    if (args.action === 'todo_agree') {
      const command = slashCommand(turn.message);
      if (command?.name !== 'agree') throw new AppError('explicit_agreement_required', 409);
      let choices = life.proposals(sessionId).filter((row) => !args.id || row.id === args.id);
      if (!args.id && choices.some((row) => turn.message.includes(row.title))) choices = choices.filter((row) => turn.message.includes(row.title));
      if (choices.length !== 1) throw new AppError('choose_proposal', 409);
      const proposal = choices[0]!;
      // A bare yes is ambiguous if several live suggestions exist, even if the model chose an ID.
      const open = life.proposals(sessionId).filter((row) => !row.acceptedTodoId);
      if (open.length > 1 && !turn.message.includes(proposal.title) && !turn.message.includes(proposal.id)) throw new AppError('choose_proposal', 409);
      const todo = life.agree(proposal.id, sessionId, proposal.version);
      return { todo, message: `已记下：${todo.title}。重复同意会保留同一项待办。` };
    }
    if (args.action === 'todo_list') return { todos: life.todos(), message: this.todoSummary() };
    if (['todo_complete', 'todo_cancel'].includes(args.action)) {
      const command = slashCommand(turn.message);
      if (args.action === 'todo_complete' ? command?.name !== 'done' : command?.name !== 'cancel') throw new AppError('explicit_todo_request_required', 409);
      const rows = life.todos().filter((row) => (session.kind === 'main' || row.sessionId === sessionId)
        && (args.id ? row.id === args.id : args.title ? row.title === args.title : turn.message.includes(row.title)));
      if (rows.length !== 1 || (!turn.message.includes(rows[0]!.title) && !turn.message.includes(rows[0]!.id))) throw new AppError('choose_todo', 409);
      const todo = life.setTodo(rows[0]!.id, args.action === 'todo_complete' ? 'completed' : 'cancelled', rows[0]!.version);
      const action = args.action === 'todo_complete' ? '完成' : '取消';
      return { todo, message: `${todo.title}已${action}，结果保留在原对话所属的待办里。` };
    }
    if (args.action === 'memory_read') {
      life.rememberRead(turn.id);
      const view = life.memoryView();
      return { ...view, message: view.facts.length ? view.facts.map((row) => `${row.key}：${row.value}（版本 ${row.version}，来源 ${row.sourceSessionId}${row.sourceTurnId ? ` / ${row.sourceTurnId}` : ''}）`).join('\n') : '现在没有有效的长期记忆。已忘记的内容不会从旧聊天回填。' };
    }
    if (args.action === 'memory_write' || args.action === 'memory_forget') {
      let request = memoryRequest(turn.message);
      if (!request || (args.key !== undefined && request.key !== args.key)) throw new AppError('explicit_memory_request_required', 409);
      const old = life.memory(request.key);
      if (args.version !== undefined && args.version !== old?.version) throw new AppError('memory_stale', 409);
      if (args.action === 'memory_write' && request.kind === 'write' && (args.value === undefined || args.value === request.value)) {
        const fact = life.writeMemory({ key: this.redact(request.key), value: this.redact(request.value), sessionId, sourceTurnId: turn.id, expectedVersion: old?.version ?? null });
        life.rememberRead(turn.id);
        return { fact, message: `已记住：${fact.key}：${fact.value}。后续会使用这个版本。` };
      }
      if (args.action === 'memory_forget' && request.kind === 'forget') {
        if (old) life.forget(old.key, old.version);
        life.rememberRead(turn.id);
        return { message: '已停止检索这项记忆，旧来源不会自动回填。聊天原文与历史备份仍各自保留，需要另外处理；普通导出会隐藏已更正或忘记的事实。' };
      }
      throw new AppError('explicit_memory_request_required', 409);
    }
    if (args.action === 'history_search') {
      if (!slashCommand(turn.message) || slashCommand(turn.message)?.name !== 'history') throw new AppError('cross_chat_request_required', 409);
      const sources = life.search(args.query);
      return { sources, message: sources.length ? sources.map((row) => `「${row.title}」：${row.message}${row.reply ? `\n${row.reply}` : ''}\n来源：${row.source}，消息 ${row.turnId}`).join('\n\n') : '没有找到获准范围内的相关原消息。临时聊天与已删除会话不参与检索。' };
    }
    throw new AppError('invalid_life_input');
  }
  private todoSummary(): string {
    const rows = this.store.life.todos().filter((row) => row.status === 'open');
    return rows.length ? rows.map((row) => `${row.title}${row.dueDate ? ` · ${row.dueDate}` : ' · 没有设定时间'}（来源对话 ${row.sessionId}）`).join('\n') : '当前没有未完成待办。';
  }
}

export function lifeTool(service: LifeService, conversationId: (runtimeId: string) => string | undefined = (id) => id, memoryChanged?: (runtimeId: string, message: string) => void): ToolDefinition {
  return { name: 'muse_life', description: '待办、记忆与按需跨聊查询。todo_add 只在用户发送 /todo 时建立；todo_suggest 对应 /suggest；todo_agree 须用户发送 /agree。完成用 /done，取消用 /cancel。memory_write 用 /remember 键：值，memory_forget 用 /forget 键。每次读取使用最新版本。history_search 只在 /history 时读取并带原消息来源，临时聊天永不参与。',
    parameters: { type: 'object', additionalProperties: false, required: ['action'], properties: {
      action: { type: 'string', enum: [...LIFE_ACTIONS] }, title: { type: 'string' }, id: { type: 'string' }, query: { type: 'string' },
      key: { type: 'string' }, value: { type: 'string' }, version: { type: 'string' }, dueDate: { type: ['string', 'null'] },
    } }, output: { schema: { type: 'object' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute(args, exec) {
      if (!exec.agent) throw new AppError('no_active_session');
      const sessionId = conversationId(exec.agent.session.id);
      if (!sessionId) throw new AppError('no_active_session');
      try {
        const revision = service.store.life.revision(), result = service.execute(args, sessionId);
        if (revision !== service.store.life.revision()) memoryChanged?.(exec.agent.session.id, result.message);
        return result;
      }
      catch (error) {
        if (!(error instanceof AppError)) throw new AppError('life_request_failed', 503);
        return { error: error.code, message: error.code === 'memory_changed_read_again' ? '记忆已更新，请先重新读取记忆再继续。'
          : error.code === 'choose_proposal' ? '有多项建议，请明确说出要同意的那一项。'
          : '这次没有改动。请明确说明要记下、同意、完成或忘记的内容，并核对当前版本。' };
      }
    },
  };
}
