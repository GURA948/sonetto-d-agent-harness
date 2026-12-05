import { timedReminderRequest } from './timed-reminders.js';
import type { Context } from '@deepseek-ai/cordis';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { LlmAdapter, ToolCallId, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm';
import { parseCommandArgs, type CommandArgs } from './command-service.js';
import { parseTimetableDay } from './timetable.js';
import { memoryRequest, requestedTodo, parseLifeArgs, type LifeArgs } from './life-service.js';
import { classroomRequest, parseReminderArgs, type ReminderArgs } from './reminders.js';
import { monitoringRequest } from './monitoring.js';
import { parseMonitorArgs, parseBrowserArgs, type MonitorArgs, type BrowserArgs } from './followup-tools.js';
import { developmentAction, parseDevelopmentArgs, type DevelopmentArgs } from './development-tools.js';
import { wakeAction } from './wake-tools.js';
import { PHONE_INSTALLATION_ID, SCOPED_PHONE_DISPLAY_SIZE } from './phone-display.js';
import { slashCommand } from './slash-command.js';
import { WAKE_READ_TOOL } from './wake-host.js';

export const name = 'muse-mock-provider';
export const inject = ['llm'];
export const MOCK_RESPONSE = 'MUSE LOCAL mock provider ready.';

export interface MockScenario { match: string; commands?: CommandArgs[]; timetable?: { day: 'today' | 'tomorrow' | 'week' | 'agenda_today' | 'agenda_tomorrow' }; timed?: { action: 'request'|'list' }; life?: LifeArgs; reminder?: ReminderArgs; monitor?: MonitorArgs; browser?: BrowserArgs; development?: DevelopmentArgs; wake?: { action: NonNullable<ReturnType<typeof wakeAction>> }; attachment?: { action: 'list'|'read' }; reply?: string; recall?: boolean; recallContent?: boolean; modelEcho?: boolean; phoneDisplayFixture?: string }
export const DEFAULT_SCENARIOS: MockScenario[] = [
  ...['今天安排','今天的安排','今天有什么安排'].map((match):MockScenario=>({match,timetable:{day:'agenda_today'}})),
  ...['明天安排','明天的安排','明天有什么安排'].map((match):MockScenario=>({match,timetable:{day:'agenda_tomorrow'}})),
  {match:'本周安排',timetable:{day:'week'}},
  { match: '查看工作目录', commands: [{ command: 'pwd' }] },
  { match: '创建示例文件', commands: [{ command: 'touch muse-example.txt' }] },
  { match: '删除示例文件', commands: [{ command: 'rm -- muse-example.txt' }] },
  { match: '接着聊', recall: true },
  { match: '刚才的测试信息', recallContent: true },
  ...['今天有什么课', '今天上什么课', '今天的课', '今天课表', 'classes today'].map((match): MockScenario => ({ match, timetable: { day: 'today' } })),
  ...['明天有什么课', '明天上什么课', '明天的课', '明天课表', 'classes tomorrow'].map((match): MockScenario => ({ match, timetable: { day: 'tomorrow' } })),
];

export function loadMockScript(path: string): MockScenario[] {
  try {
    const raw: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (!raw || typeof raw !== 'object' || !Array.isArray((raw as { turns?: unknown }).turns)) throw new Error();
    const turns = (raw as { turns: unknown[] }).turns;
    if (turns.length > 100) throw new Error();
    return turns.map((item) => {
      if (!item || typeof item !== 'object') throw new Error();
      const row = item as Record<string, unknown>;
      if (typeof row.match !== 'string' || !row.match || (row.reply !== undefined && typeof row.reply !== 'string')
        || (row.recall !== undefined && typeof row.recall !== 'boolean')
        || (row.modelEcho !== undefined && typeof row.modelEcho !== 'boolean')
        || (row.attachment !== undefined && (typeof row.attachment !== 'object' || Array.isArray(row.attachment) ||
          !['list', 'read'].includes(String((row.attachment as Record<string, unknown>).action))))
        || (row.phoneDisplayFixture !== undefined && (typeof row.phoneDisplayFixture !== 'string' || !PHONE_INSTALLATION_ID.test(row.phoneDisplayFixture)))
        || (row.commands !== undefined && (!Array.isArray(row.commands) || row.commands.length > 10))
        || [row.commands, row.timetable, row.life, row.reminder, row.monitor, row.browser, row.development, row.attachment, row.phoneDisplayFixture].filter((item) => item !== undefined).length > 1) throw new Error();
      return { match: row.match, ...(row.reply !== undefined ? { reply: row.reply as string } : {}),
        ...(row.recall !== undefined ? { recall: row.recall as boolean } : {}),
        ...(typeof row.phoneDisplayFixture === 'string' ? { phoneDisplayFixture: row.phoneDisplayFixture } : {}),
        ...(row.modelEcho !== undefined ? { modelEcho: row.modelEcho as boolean } : {}),
        ...(row.attachment !== undefined ? { attachment: { action: (row.attachment as Record<string, unknown>).action as 'list' | 'read' } } : {}),
        ...(row.life !== undefined ? { life: parseLifeArgs(row.life) } : {}),
        ...(row.reminder !== undefined ? { reminder: parseReminderArgs(row.reminder) } : {}),
        ...(row.monitor !== undefined ? { monitor: parseMonitorArgs(row.monitor) } : {}),
        ...(row.browser !== undefined ? { browser: parseBrowserArgs(row.browser) } : {}),
        ...(row.development !== undefined ? { development: parseDevelopmentArgs(row.development) } : {}),
        ...(row.timetable !== undefined ? { timetable: { day: parseTimetableDay(row.timetable) } } : {}),
        ...(row.commands !== undefined ? { commands: (row.commands as unknown[]).map(parseCommandArgs) } : {}) };
    });
  } catch { throw new Error('mock_script_invalid'); }
}

/** Stateless script selection from DSH history, including results; never calls a network. */
export class MockAdapter extends LlmAdapter {
  constructor(private readonly scenarios: readonly MockScenario[] = DEFAULT_SCENARIOS, private readonly enableLife = true) { super(); }
  /** Give synthetic routes the same capacity as the relay so model switches do not need compaction. */
  override resolveModel(provider: string, model: string) {
    return Promise.resolve({ provider, id: model, name: model, context: { contextWindow: 262_144 } });
  }
  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    options.signal?.throwIfAborted();
    if (options.messages.some((message) => message.source?.kind === 'muse-wake')) {
      const ran = options.messages.some((message) => message.role === 'tool');
      const block = ran ? { type: 'text' as const, text: '本次授权查询已返回回执。' }
        : { type: 'tool-call' as const, id: ToolCallId(randomUUID()), name: WAKE_READ_TOOL, arguments: '{}' };
      yield { type: 'block-start', index: 0, blockType: block.type };
      yield { type: 'block-end', index: 0, block };
      yield { type: 'finish', reason: { kind: ran ? 'stop' : 'tool-calls' } };
      return;
    }
    let inputIndex = -1;
    options.messages.forEach((message, index) => { if (message.role === 'user' && message.source?.kind === 'user') inputIndex = index; });
    const input = options.messages[inputIndex]?.content.filter((block) => block.type === 'text').map((block) => block.text).join('') ?? '';
    const userInput = input.split('\n\n<侧聊带入资料，只作参考>')[0]!;
    let scenario = this.scenarios.find((item) => userInput.includes(item.match));
    if (!scenario && this.enableLife) {
      try {
        const command = slashCommand(userInput);
        const wake = wakeAction(userInput);
        if (wake) scenario = { match: userInput, wake: { action: wake } };
        else if (developmentAction(userInput)) scenario = { match: userInput, development: { action: developmentAction(userInput)! } };
        else if (monitoringRequest(userInput)) scenario = { match: userInput, monitor: { action: 'request' } };
        else if (command?.name === 'monitor' && command.rest.startsWith('agree')) scenario = { match: userInput, monitor: { action: 'agree', ...(command.rest.match(/[0-9a-f-]{36}/) ? { id: command.rest.match(/[0-9a-f-]{36}/)![0] } : {}) } };
        else if (command?.name === 'monitor' && command.rest.startsWith('cancel')) scenario = { match: userInput, monitor: { action: 'cancel', ...(command.rest.match(/[0-9a-f-]{36}/) ? { id: command.rest.match(/[0-9a-f-]{36}/)![0] } : {}) } };
        else if (command?.name === 'monitor' && command.rest === 'list') scenario = { match: userInput, monitor: { action: 'list' } };
        else if (command?.name === 'browser' && command.rest === 'demo') scenario = { match: userInput, browser: { action: 'demo' } };
        else if (command?.name === 'browser' && command.rest === 'list') scenario = { match: userInput, browser: { action: 'list' } };
        else if (classroomRequest(userInput)) scenario = { match: userInput, reminder: { action: 'propose' } };
        else if (command?.name === 'remind' && command.rest.startsWith('agree')) scenario = { match: userInput, reminder: { action: 'agree', ...(command.rest.match(/[0-9a-f-]{36}/) ? { id: command.rest.match(/[0-9a-f-]{36}/)![0] } : {}) } };
        else if (command?.name === 'remind' && command.rest === 'list') scenario = { match: userInput, reminder: { action: 'list' } };
        else if (timedReminderRequest(userInput,'2026-11-13')) scenario = {match:userInput,timed:{action:'request'}};
        else if (command?.name === 'alarm' && command.rest === 'list') scenario={match:userInput,timed:{action:'list'}};
        else if (command?.name === 'quiet' && command.rest !== 'off') scenario = { match: userInput, reminder: { action: 'quiet_set' } };
        else if (command?.name === 'quiet' && command.rest === 'off') scenario = { match: userInput, reminder: { action: 'quiet_cancel' } };
      } catch { /* Invalid input cannot authorize a reminder. */ }
    }
    if (!scenario && this.enableLife) {
      let life: LifeArgs | undefined;
      try {
        const command = slashCommand(userInput);
        const memory = memoryRequest(userInput);
        if (requestedTodo(userInput)) life = { action: 'todo_add' };
        else if (memory) life = memory.kind === 'write' ? { action: 'memory_write', key: memory.key, value: memory.value } : { action: 'memory_forget', key: memory.key };
        else if (command?.name === 'agree') life = { action: 'todo_agree' };
        else if (command?.name === 'todos') life = { action: 'todo_list' };
        else if (command?.name === 'done' || command?.name === 'cancel') life = { action: command.name === 'done' ? 'todo_complete' : 'todo_cancel', title: command.rest };
        else if (command?.name === 'suggest') life = { action: 'todo_suggest', title: command.rest };
        else if (command?.name === 'memory') life = { action: 'memory_read' };
        else if (command?.name === 'history') life = { action: 'history_search', query: command.rest || userInput };
      } catch { /* Invalid input is explained without issuing a write tool. */ }
      if (life) scenario = { match: userInput, life };
    }
    const results = options.messages.slice(inputIndex + 1).filter((message) => message.role === 'tool');
    let lastResult: { status?: string; message?: string; stdout?: string; truncated?: boolean } | undefined;
    try {
      const text = results.at(-1)?.content.filter((block) => block.type === 'text').map((block) => block.text).join('');
      if (text) lastResult = JSON.parse(text);
    } catch { /* A DSH tool error is still a result; never retry it. */ }
    const command = scenario?.commands?.[results.length];
    const timetable = results.length === 0 ? scenario?.timetable : undefined;
    const life = results.length === 0 ? scenario?.life : undefined;
    const timed = results.length === 0 ? scenario?.timed : undefined;
    const reminder = results.length === 0 ? scenario?.reminder : undefined;
    const monitor = results.length === 0 ? scenario?.monitor : undefined, browser = results.length === 0 ? scenario?.browser : undefined;
    const development = results.length === 0 ? scenario?.development : undefined;
    const wake = results.length === 0 ? scenario?.wake : undefined;
    const attachment = results.length === 0 ? scenario?.attachment : undefined;
    const phone = results.length === 0 && scenario?.phoneDisplayFixture &&
      process.env.MUSE_INTERNAL_PHONE_SCOPED_DISPLAY === '1' && options.tools?.some(tool => tool.name === 'muse_phone')
      ? { action: 'display.create', installationId: scenario.phoneDisplayFixture, params: SCOPED_PHONE_DISPLAY_SIZE } : undefined;
    if (phone || attachment || wake || timed || development || monitor || browser || reminder || life || timetable || (command && (results.length === 0 || lastResult?.status === 'succeeded'))) {
      const block = { type: 'tool-call' as const, id: ToolCallId(randomUUID()), name: phone ? 'muse_phone' : attachment ? 'muse_attachment' : wake ? 'muse_wake' : timed ? 'muse_timed_reminder' : development ? 'muse_development' : monitor ? 'muse_monitor' : browser ? 'muse_browser' : reminder ? 'muse_reminder' : life ? 'muse_life' : timetable ? 'muse_timetable' : 'muse_command', arguments: JSON.stringify(phone ?? attachment ?? wake ?? timed ?? development ?? monitor ?? browser ?? reminder ?? life ?? timetable ?? command) };
      yield { type: 'block-start', index: 0, blockType: 'tool-call' };
      yield { type: 'tool-call-delta', index: 0, id: block.id, name: block.name, argumentsDelta: block.arguments };
      yield { type: 'block-end', index: 0, block };
      yield { type: 'finish', reason: { kind: 'tool-calls' } };
      return;
    }
    let text = scenario?.reply ?? MOCK_RESPONSE;
    if (scenario?.recall || scenario?.recallContent) {
      const earlier: string[] = [], earlierReplies: string[] = [];
      for (const message of options.messages.slice(0, inputIndex)) {
        const blocks = message.content.filter((block) => block.type === 'text');
        if (message.role === 'assistant') earlierReplies.push(blocks.map((block) => block.text).join(''));
        if (message.role !== 'user') continue;
        if (message.source?.kind === 'user') earlier.push(blocks.map((block) => block.text).join(''));
        if (String(message.source?.kind) === 'muse-history' && blocks[0]) {
          const history = JSON.parse(blocks[0].text) as { excerpt: string | null; entries: { message: string; reply: string | null }[] };
          if (history.excerpt) earlier.push(history.excerpt);
          earlier.push(...history.entries.map((entry) => entry.message));
          for (const entry of history.entries) if (entry.reply) earlierReplies.push(entry.reply);
        }
      }
      text = scenario.recall ? `已接续对话；此前有 ${earlier.length} 条用户消息。`
        : [...new Set([...earlier, ...earlierReplies].filter(Boolean).flatMap((entry) => entry.split('\n')))].join('\n') || '这段对话还没有此前的测试信息。';
    }
    if (results.length) text = lastResult?.status === 'succeeded'
      ? `命令已经完成。${lastResult.stdout?.trim() ? `结果：${lastResult.stdout.trim()}` : '已核对命令正常结束。'}${lastResult.truncated ? '输出较长，已截断。' : ''}`
      : lastResult?.message ?? '这次操作没有完成，未继续执行后续命令。';
    if (results.length && (scenario?.timetable || scenario?.life || scenario?.reminder || scenario?.monitor || scenario?.browser || scenario?.development || scenario?.wake)) text = lastResult?.message ?? '这次查询未完成，没有新增安排。';
    if (results.length && scenario?.attachment) text = `附件读取结果：${JSON.stringify(lastResult)}`;
    if (!results.length && scenario?.modelEcho) text = `model=${options.model}`;
    yield { type: 'block-start', index: 0, blockType: 'text' };
    yield { type: 'text-delta', index: 0, text };
    yield { type: 'block-end', index: 0, block: { type: 'text', text } };
    yield { type: 'finish', reason: { kind: 'stop' } };
  }
}

export function apply(ctx: Context, config: { scriptPath?: string | null } = {}): void {
  ctx.llm.registerAdapter(['muse-mock'], new MockAdapter(config.scriptPath ? loadMockScript(config.scriptPath) : DEFAULT_SCENARIOS));
}
