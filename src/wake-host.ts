import type { Context } from '@deepseek-ai/cordis';
import { freezeMessage, MessageId, type UserMessage } from '@deepseek-ai/dsh-llm';
import type { ToolDefinition } from '@deepseek-ai/dsh-tools';
import type { StateStore } from './state.js';
import { WeatherService } from './weather.js';
import { localCalendar } from './calendar.js';
import { CHAT_WAKE_FILE, WakeBook, type ChatWakeConfig, type WakeReceipt } from './wake.js';

export type WakeRuntimeOptions = { provider: string; model: string; timeoutMs: number };
export const WAKE_READ_TOOL = 'muse_wake_read';
export const isWakeRuntime = (id: string) => /^auto-wake-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id);
class PublicationFailed extends Error {}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'muse-wake': { kind: 'muse-wake'; occurrenceId: string };
  }
}

type Handle = Awaited<ReturnType<Context['agents']['create']>>;
type Agent = Handle['agent'];
type SessionId = Agent['session']['id'];
type SessionPersistence = { stat(id: SessionId): Promise<unknown> };

function sourceMatches(message: UserMessage, id: string): boolean {
  return message.id === MessageId(id) && message.source.kind === 'muse-wake' && message.source.occurrenceId === id;
}

function proof(agent: Agent, id: string, receipt: string | null): { admitted: boolean; complete: boolean } {
  let open = 0, owningTurn = 0, matched = false, completed = false;
  let admissions = 0;
  const calls = new Set<string>();
  for (const event of agent.session.snapshotEvents()) {
    if (event.type === 'turn/start') open = event.data.turn;
    if (event.type === 'user/message' && sourceMatches(event.data, id)) { owningTurn = open; admissions++; }
    if (!owningTurn) continue;
    if (event.type === 'tool/call' && event.data.turn === owningTurn && event.data.name === WAKE_READ_TOOL) calls.add(event.data.callId);
    if (event.type === 'tool/result' && event.data.turn === owningTurn && calls.has(event.data.message.toolCallId) &&
      !event.data.message.isError && event.data.message.content.some((part) => part.type === 'text' && part.text === receipt)) matched = true;
    if (event.type === 'turn/end' && event.data.turn === owningTurn && event.data.reason.kind === 'completed') completed = true;
  }
  return { admitted: admissions > 0, complete: admissions === 1 && matched && completed };
}

/** A scoped Host consumer of one application-claimed occurrence, never a schedule producer. */
export function installWakeHost(ctx: Context, store: StateStore, config: ChatWakeConfig, options: WakeRuntimeOptions, secrets: readonly string[]) {
  const book = new WakeBook(store, Date.now);
  const weather = new WeatherService(config.weather, undefined, secrets);
  let stopped = false, active: { agent: Agent; id: string; turn?: number } | undefined;
  let operation: Promise<void> | undefined;
  const admitted = (agent: Agent) => active?.agent === agent && active.turn !== undefined &&
    ctx.agents.turnBoundaryOf(agent.session).lastTurn === active.turn && ctx.agents.turnBoundaryOf(agent.session).openTurnStartSeq !== null;
  const authorized = (agent: Agent) => admitted(agent) && Boolean(book.chatEligibility(active!.id, config));

  const tool: ToolDefinition = {
    name: WAKE_READ_TOOL,
    description: '读取当前自动唤醒记录已获准的天气或文件版本证据。没有模型可指定的参数。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: { schema: { type: 'object' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute(args, exec) {
      exec.signal.throwIfAborted();
      if (!args || typeof args !== 'object' || Object.keys(args).length || !exec.agent || !authorized(exec.agent) || stopped) throw new Error('wake_tool_denied');
      const id = active!.id;
      const claimed = store.atomic(() => {
        const approved = book.chatEligibility(id, config), row = book.execution(id);
        if (!approved || !row || stopped) throw new Error('wake_tool_denied');
        if (row.phase === 'read' && row.receipt) return { saved: JSON.parse(row.receipt) as WakeReceipt };
        if (row.phase !== 'parked') throw new Error('wake_read_uncertain');
        book.phase(id, 'reading');
        return { approved, fingerprint: row.fingerprint };
      });
      if (claimed.saved) return claimed.saved;
      const { approved, fingerprint } = claimed;
      let receipt: WakeReceipt;
      if (approved.plan.kind === 'daily-weather' && approved.date) {
        const result = await weather.forDate(approved.date);
        if (result.date !== approved.date || result.location !== approved.plan.location) throw new Error('wake_weather_mismatch');
        receipt = result.status === 'available'
          ? { kind: 'weather', date: result.date, location: result.location, source: result.source, summary: result.summary, available: true,
              synthetic: result.synthetic, retrievedAt: result.retrievedAt, temperatureMinC: result.temperatureMinC, temperatureMaxC: result.temperatureMaxC,
              ...(result.attribution ? { attribution: result.attribution } : {}) }
          : { kind: 'weather', date: result.date, location: result.location, source: result.source, summary: result.message, available: false, missingReason: result.reason };
      } else {
        const revision = Number(approved.occurrence.key.slice(`event:${CHAT_WAKE_FILE}:`.length));
        if (approved.plan.kind !== 'file-change' || !approved.occurrence.key.startsWith(`event:${CHAT_WAKE_FILE}:`) ||
          !Number.isSafeInteger(revision) || revision < 0 || !fingerprint || !/^[0-9a-f]{64}$/.test(fingerprint)) throw new Error('wake_source_evidence_missing');
        receipt = { kind: 'file', sourceId: CHAT_WAKE_FILE, revision, fingerprint };
      }
      exec.signal.throwIfAborted();
      return store.atomic(() => {
        if (!book.chatEligibility(id, config) || stopped) throw new Error('wake_tool_denied');
        book.saveRead(id, receipt);
        book.set(id, 'received');
        return receipt;
      });
    },
  };
  ctx.tools.register(tool, { when: ({ agent }) => authorized(agent) });
  ctx.on('agent/inbox/claimed', ({ agent, message, turn }) => {
    if (active?.agent === agent && sourceMatches(message, active.id)) active.turn = turn;
  });
  ctx.on('agent/pre-step', async ({ agent, messages }, next) => {
    if (!isWakeRuntime(agent.session.id)) return next();
    if (!active || !authorized(agent) || messages.some((message) => !sourceMatches(message, active!.id))) return { kind: 'reject' };
    return next();
  });

  async function processOne(id: string): Promise<void> {
    if (!book.chatEligibility(id, config)) {
      store.atomic(() => {
        const row = book.execution(id), occurrence = book.get(id);
        if (!row || !occurrence || !['dispatching', 'received'].includes(occurrence.status)) return;
        book.set(id, row.phase === 'armed' ? 'cancelled' : 'held', 'wake_no_longer_eligible');
      });
      return;
    }
    const sessionId = `auto-wake-${id}` as SessionId;
    const previous = await (ctx.get('sessionPersistence') as SessionPersistence).stat(sessionId);
    if (stopped) return;
    const setup = (scope: Context) => { scope.tools.restrict({ allow: [WAKE_READ_TOOL] }); };
    const agentOptions = { provider: options.provider, model: options.model, maxTokens: 256 };
    let handle: Handle | undefined;
    try {
      handle = previous ? await ctx.agents.resume({ resumeSessionId: sessionId, agentOptions, setup })
        : await ctx.agents.create({ sessionId, agentOptions, setup, meta: { cwd: process.cwd() } });
      const agent = handle.agent;
      active = { agent, id };
      const row = book.execution(id);
      if (!row || stopped) return;
      const oldProof = proof(agent, id, row.receipt);
      if (!oldProof.admitted) {
        const parked = agent.inbox.nextTurn.find((message) => sourceMatches(message, id));
        if (parked && !['sending', 'parked'].includes(row.phase ?? '')) throw new Error('wake_inbox_uncertain');
        if (!parked && row.phase !== 'armed') throw new Error('wake_inbox_uncertain');
        if (!book.chatEligibility(id, config)) { book.set(id, 'held', 'wake_no_longer_eligible'); return; }
        const message: UserMessage = parked ?? freezeMessage<UserMessage>({
          id: MessageId(id), role: 'user', source: { kind: 'muse-wake', occurrenceId: id },
          content: [{ type: 'text', text: '请只调用已授权的只读唤醒工具读取本次结果。' }],
        });
        if (!parked) {
          book.phase(id, 'sending');
          agent.send(message, 'next-turn', false);
          if (!await ctx.sessions.flush(agent.session)) throw new Error('wake_flush_missing');
        }
        book.phase(id, 'parked');
        if (stopped || !book.chatEligibility(id, config)) { if (!stopped) book.set(id, 'held', 'wake_no_longer_eligible'); return; }
        if (!agent.inbox.remove(message.id)) throw new Error('wake_inbox_uncertain');
        agent.followup(message);
        const timer = setTimeout(() => { agent.cancel({ kind: 'disposed' }); }, Math.min(options.timeoutMs, 60_000));
        try { await agent.whenIdle(); } finally { clearTimeout(timer); }
      }
      if (stopped) return;
      if (!await ctx.sessions.flush(agent.session)) throw new Error('wake_flush_missing');
      const finalized = book.execution(id);
      if (!finalized?.receipt || !proof(agent, id, finalized.receipt).complete) throw new Error('wake_receipt_unknown');
      try { store.atomic(() => {
        const approved = book.chatEligibility(id, config);
        if (!approved) { book.set(id, 'held', 'wake_no_longer_eligible'); return; }
        const receipt = JSON.parse(finalized.receipt!) as WakeReceipt;
        const { occurrence, confirmedTurnId } = approved;
        const timeZone = approved.plan.kind === 'daily-weather' ? approved.plan.timeZone : config.weather.timeZone;
        const current = localCalendar(Date.now(), timeZone);
        const source = receipt.kind === 'weather' ? receipt.source : receipt.sourceId;
        const text = receipt.kind === 'weather'
          ? receipt.available
            ? `${receipt.date} · ${receipt.location}：${receipt.summary}，${receipt.temperatureMinC}–${receipt.temperatureMaxC}°C${receipt.synthetic ? '（合成测试天气）' : ''}。${receipt.attribution ? ` ${receipt.attribution.text}（${receipt.attribution.url}），${receipt.attribution.license}（${receipt.attribution.licenseUrl}）；${receipt.attribution.changes}。` : ''}`
            : `${receipt.date} · ${receipt.location}：${receipt.summary}`
          : `已登记文件发生变化，观察到第 ${receipt.revision} 版。`;
        const stableKey = `wake:${id}`;
        if (!store.db.prepare('SELECT 1 FROM delivery_messages WHERE stableKey=? AND sessionId=?').get(stableKey, occurrence.sessionId)) {
          store.delivery.enqueue({ stableKey, sessionId: occurrence.sessionId, kind: 'reminder',
          title: receipt.kind === 'weather' ? '天气查询' : '已登记文件有变化', text, date: receipt.kind === 'weather' ? receipt.date : current.date,
          timeZone, expiryTime: approved.plan.kind === 'daily-weather' ? approved.plan.cutoff : '23:59',
          wake: { occurrenceId: id, ruleId: occurrence.ruleId, confirmedTurnId, source, ...(receipt.kind === 'file' ? { revision: receipt.revision } : {}) } });
        }
        book.set(id, 'completed');
      }); } catch { throw new PublicationFailed(); }
    } finally {
      active = undefined;
      await handle?.dispose();
    }
  }

  const timer = setInterval(() => {
    if (operation || stopped) return;
    const row = book.hostWork();
    if (!row) return;
    operation = ctx.agents.withoutInitiator(() => processOne(row.occurrenceId)).catch((error: unknown) => {
      if (stopped) return;
      try {
        store.atomic(() => {
          const occurrence = book.get(row.occurrenceId);
          if (!occurrence || !['dispatching', 'received'].includes(occurrence.status)) return;
          if (error instanceof PublicationFailed) {
            if (!book.retryExecution(row.occurrenceId, 'read')) book.set(occurrence.id, 'held', 'wake_publication_failed');
            return;
          }
          if (book.execution(row.occurrenceId)?.phase === 'armed') {
            if (!book.retryExecution(row.occurrenceId, 'armed')) book.set(occurrence.id, 'cancelled', 'wake_host_unavailable');
            return;
          }
          book.set(occurrence.id, 'unknown', 'wake_receipt_unknown');
        });
      } catch { /* Leave the claim recoverable if SQLite is temporarily unable to commit. */ }
    }).finally(() => { operation = undefined; });
  }, 500);
  timer.unref();
  return {
    mayStream(runtimeId: string): boolean {
      return !stopped && active?.agent.session.id === runtimeId && authorized(active.agent);
    },
    guard(agent: Agent | undefined, name: string): string | undefined {
      if (!agent || !isWakeRuntime(agent.session.id)) return name === WAKE_READ_TOOL ? 'tool_not_authorized' : undefined;
      return name === WAKE_READ_TOOL && authorized(agent) ? undefined : 'tool_not_authorized';
    },
    async close() {
      stopped = true;
      clearInterval(timer);
      active?.agent.cancel({ kind: 'disposed' }, { keepInbox: true });
      await operation;
    },
  };
}
