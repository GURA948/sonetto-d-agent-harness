import { LlmAdapter } from '@deepseek-ai/dsh-llm';
import { apiError, http, PlanError, RESOURCE } from './auth.mjs';

export const PROVIDER = 'sonetto-chatgpt-plan';

async function* events(body) {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let pending = '', data = [], buffered = 0;
  for await (const chunk of body) {
    pending += decoder.decode(chunk, { stream: true });
    for (;;) {
      const end = pending.search(/[\r\n]/);
      if (end < 0 || (end === pending.length - 1 && pending[end] === '\r')) break;
      const line = pending.slice(0, end);
      pending = pending.slice(end + (pending.slice(end, end + 2) === '\r\n' ? 2 : 1));
      if (!line && data.length) {
        try { yield JSON.parse(data.join('\n')); }
        catch (error) { if (error instanceof SyntaxError) throw new PlanError('invalid_sse'); throw error; }
        data = [];
        buffered = 0;
      } else if (line.startsWith('data:')) {
        data.push(line.slice(5).replace(/^ /, ''));
        buffered += line.length;
      }
      if (buffered > 8_000_000) throw new PlanError('invalid_sse');
    }
    if (pending.length > 8_000_000) throw new PlanError('invalid_sse');
  }
}

export class ChatGPTPlan {
  constructor(accounts) { this.accounts = accounts; }
  async request(record, path, options, timeout) {
    const send = current => http(this.accounts.fetch, RESOURCE + path, { ...options,
      headers: { ...options.headers, Authorization: 'Bearer ' + current.tokens.access },
    }, timeout);
    let response = await send(record);
    if (response.status === 401) {
      const reason = await response.json().catch(() => null);
      if (reason?.error?.code && !['invalid_token','token_expired','subscription_sharing_invalid_user'].includes(reason.error.code)) {
        throw apiError(401, reason, response.headers.get('x-request-id'));
      }
      record = await this.accounts.current(record.id, { access: record.tokens.access, revision: record.revision });
      response = await send(record);
    }
    if (!response.ok) throw apiError(response.status, await response.json().catch(() => null), response.headers.get('x-request-id'));
    return response;
  }
  async catalog(record, signal) {
    const res = await this.request(record, '/models', { signal });
    const body = await res.json().catch(() => null);
    if (!Array.isArray(body?.models)) throw new PlanError('invalid_model_catalog');
    return body.models.filter(row => row?.visibility === 'list' && typeof row.slug === 'string' && row.slug)
      .map(row => ({ slug: row.slug, name: typeof row.display_name === 'string' ? row.display_name : row.slug,
        ...(typeof row.description === 'string' ? { description: row.description } : {}) }));
  }
  async models(id) {
    const record = await this.accounts.current(id);
    return this.catalog(record, this.accounts.abortSignal(record.id));
  }
  async *stream({ account, model, input, signal, retry = false, timeout = 120_000 }) {
    const record = await this.accounts.current(account);
    if (record.status === 'quota' && !retry) throw new PlanError('quota');
    const deadline = AbortSignal.timeout(timeout);
    const local = this.accounts.abortSignal(record.id);
    const combined = AbortSignal.any([deadline, local, ...(signal ? [signal] : [])]);
    let requestId;
    try {
      const models = await this.catalog(record, combined);
      if (!models.some(row => row.slug === model)) throw new PlanError('model_unavailable');
      // Fetch credentials again if model discovery already refreshed them.
      const current = await this.accounts.current(record.id);
      if (current.revision !== record.revision) throw new PlanError('account_changed');
      const res = await this.request(current, '/responses', { method: 'POST', signal: combined,
        headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
        body: JSON.stringify({ model, input, stream: true, store: false }),
      }, timeout);
      requestId = res.headers.get('x-request-id');
      if (!res.body || !res.headers.get('content-type')?.startsWith('text/event-stream')) throw new PlanError('invalid_sse');
      for await (const event of events(res.body)) {
        combined.throwIfAborted();
        if (event.type === 'response.output_text.delta' || event.type === 'response.refusal.delta') {
          if (typeof event.delta !== 'string') throw new PlanError('invalid_sse');
          yield event.delta;
        } else if (event.type === 'response.completed') {
          await this.accounts.status(record.id, record.revision, 'available', retry);
          return;
        } else if (event.type === 'response.failed' || event.type === 'error') {
          throw apiError(undefined, { error: event.response?.error ?? event.error ?? event }, requestId, 'response_failed');
        } else if (event.type === 'response.incomplete') {
          throw new PlanError('response_incomplete');
        }
      }
      throw new PlanError('stream_interrupted');
    } catch (error) {
      if (local.aborted || signal?.aborted) throw new PlanError('cancelled');
      if (deadline.aborted) throw new PlanError('timeout');
      if (!(error instanceof PlanError)) throw new PlanError('stream_interrupted');
      if (['quota', 'unavailable', 'authorization', 'forbidden'].includes(error.kind)) {
        await this.accounts.status(record.id, record.revision, error.kind, retry);
      }
      throw error;
    }
  }
}

export class ChatGPTPlanAdapter extends LlmAdapter {
  constructor(plan, options = {}) { super(); this.plan = plan; this.options = options; }
  providerRetryPolicy() {
    return { mode: 'normal', maxRetries: 0, retryableCodes: [], initialDelayMs: 0, maxDelayMs: 0, jitterRatio: 0 };
  }
  async listModels(provider) {
    return (await this.plan.models(this.options.account)).map(({ slug, ...model }) => ({ provider, id: slug, ...model }));
  }
  async *stream(options) {
    if (options.tools?.length || options.messages.some(message => !['system','developer','user','assistant'].includes(message.role)
      || message.content.some(block => block.type !== 'text'))) throw new PlanError('unsupported_input');
    const input = options.messages.map(message => ({ role: message.role === 'system' ? 'developer' : message.role,
      content: message.content.map(block => block.text).join(''),
    }));
    let text = '';
    yield { type: 'block-start', index: 0, blockType: 'text' };
    try {
      for await (const delta of this.plan.stream({ ...this.options, model: options.model, input, signal: options.signal })) {
        text += delta;
        yield { type: 'text-delta', index: 0, text: delta };
      }
    } catch (error) {
      if (!(error instanceof PlanError)) throw new PlanError('inference_failed');
      throw Error([error.message, error.status, error.code, error.requestId, error.param].filter(Boolean).join(' '));
    }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } };
    yield { type: 'finish', reason: { kind: 'stop' } };
  }
}

export function registerChatGPTPlan(llm, plan, options) {
  llm.registerAdapter([PROVIDER], new ChatGPTPlanAdapter(plan, options));
}
