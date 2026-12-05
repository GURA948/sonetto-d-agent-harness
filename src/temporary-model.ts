import { Context } from '@deepseek-ai/cordis';
import LlmRuntime, { MessageId, type Message } from '@deepseek-ai/dsh-llm';
import { Config as PiConfig, apply as registerPi } from '@deepseek-ai/dsh-llm-pi-ai';
import { loadConfig, openAiBaseUrl, type AppConfig } from './config.js';
import { MockAdapter } from './mock-provider.js';
import { memoryRequest, requestedTodo } from './life-service.js';
import type { TurnRecord } from './state.js';
import { AppError } from './errors.js';
import { MAX_REPLY_PREVIEW_LENGTH } from './reply-preview.js';
import { ModelReplyStream } from './model-reply-stream.js';
import { withQuoteContext } from './chat-quote.js';

/** Uses the installed DSH model seam, with no Session, persistence, tools, goals or attachments. */
export class TemporaryModel {
  private readonly ctx = new Context();
  private readonly llm = new LlmRuntime(this.ctx);
  private readonly controllers = new Set<AbortController>();
  constructor(private readonly config: Pick<AppConfig, 'llm' | 'turnTimeoutMs'> = loadConfig({ MUSE_LLM_PROVIDER: 'mock' })) {
    if (config.llm.provider === 'mock') this.llm.registerAdapter(['muse-mock'], new MockAdapter([
      { match: '接着聊', recall: true }, { match: '刚才的测试信息', recallContent: true },
    ], false));
    else {
      // The optional credential seam answers only the selected model key; it has no disk store.
      this.ctx.provide('credentials', { resolve: async (ref: string) => ref === 'MUSE_LLM_API_KEY' ? { value: config.llm.apiKey } : undefined } as never);
      registerPi(this.ctx, PiConfig({ providers: { 'muse-relay': {
        apiKeyEnv: 'MUSE_LLM_API_KEY', api: 'openai-completions', baseURL: openAiBaseUrl(config.llm.baseUrl),
        models: [{ id: config.llm.model, contextWindow: 262_144 }], defaultMaxTokens: 1024,
        compat: { thinkingFormat: 'deepseek' }, retryPolicy: { mode: 'normal', maxRetries: 0 },
      } } }));
    }
  }
  async reply(turns: readonly TurnRecord[], externalSignal: AbortSignal, onText?: (text: string) => void, excerpt: string | null = null): Promise<string> {
    const last = turns.at(-1)!;
    if (memoryRequest(last.message) || requestedTodo(last.message)) return '这是一段临时聊天。需要长期记住或建立待办时，请在普通对话里明确交代要保留的事项。';
    const provider = this.config.llm.provider === 'mock' ? 'muse-mock' : 'muse-relay';
    const messages: Message[] = [{ id: MessageId('temporary-policy'), role: 'system', source: { kind: 'system-prompt' },
      content: [{ type: 'text', text: '你是 MUSE LOCAL 的临时聊天助手。只使用当前对话内容，不具备长期记忆、工具、任务、搜索或文件访问。需要形成长期记忆或安排时，提示用户在普通对话明确交代。用日常语言回答。' }] }];
    for (const turn of turns) {
      messages.push({ id: MessageId(turn.id), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: turn === last ? withQuoteContext(turn.message, excerpt) : turn.message }] });
      if (turn.reply) messages.push({ id: MessageId(`${turn.id}-reply`), role: 'assistant', source: { kind: 'model', provider, model: this.config.llm.model }, content: [{ type: 'text', text: turn.reply }] });
    }
    const controller = new AbortController(); this.controllers.add(controller);
    const signal = AbortSignal.any([controller.signal, externalSignal, AbortSignal.timeout(this.config.turnTimeoutMs)]);
    const reply = new ModelReplyStream(MAX_REPLY_PREVIEW_LENGTH);
    try {
      for await (const chunk of this.llm.stream({ provider, model: this.config.llm.model, messages, maxTokens: 1024, tools: [], signal })) {
        if (signal.aborted) break;
        const previous = reply.text;
        reply.push(chunk);
        if (reply.overflowed) throw new AppError('temporary_reply_too_large');
        if (reply.text !== previous && !signal.aborted) onText?.(reply.text);
      }
      if (signal.aborted || reply.finishKind !== 'stop' || !reply.text.trim()) throw new AppError('temporary_model_failed', 503);
      return reply.text;
    } finally { this.controllers.delete(controller); }
  }
  async close(): Promise<void> {
    for (const controller of this.controllers) controller.abort();
    await this.ctx.fiber.dispose();
  }
}
