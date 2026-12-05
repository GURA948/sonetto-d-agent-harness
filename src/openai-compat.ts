import type { IncomingMessage, ServerResponse } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { AppError } from './errors.js';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const activeStatuses = new Set(['queued', 'running', 'waiting_approval']);

/** Canonical inline image accepted from an OpenAI content part. */
export type ChatImage = { data: string; mimeType: string; name?: string };

type ChatTransport = {
  submit(sessionId: string, message: string, requestId: string, quote: unknown, attachmentIds?: readonly string[], images?: ChatImage[]): { id: string };
  read(turnId: string): { status: string; text?: string; toolActivity: number };
  selectedModel?(sessionId: string): string | undefined;
};

const IMAGE_DATA_URL = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/]+={0,2})$/;

/**
 * Read the latest user turn from OpenAI-style content: plain text, or an ordered
 * array of text and image_url parts. Only canonical base64 data URLs are accepted;
 * the shared image validator still owns size, header and byte checks.
 */
function userInput(content: unknown): { message: string; images: ChatImage[] } {
  if (typeof content === 'string') return { message: content, images: [] };
  if (!Array.isArray(content)) throw new AppError('invalid_messages');
  const texts: string[] = [];
  const images: ChatImage[] = [];
  for (const raw of content) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new AppError('invalid_messages');
    const part = raw as Record<string, unknown>;
    if (part.type === 'text') {
      if (typeof part.text !== 'string') throw new AppError('invalid_messages');
      texts.push(part.text);
      continue;
    }
    if (part.type === 'image_url') {
      const image = part.image_url;
      if (!image || typeof image !== 'object' || Array.isArray(image)) throw new AppError('invalid_images');
      const url = (image as Record<string, unknown>).url;
      if (typeof url !== 'string') throw new AppError('invalid_images');
      const match = IMAGE_DATA_URL.exec(url);
      if (!match) {
        // A data URL with another media type is an unsupported type; anything else is not an image.
        if (/^data:/i.test(url)) throw new AppError('image_type_unsupported', 415);
        throw new AppError('image_corrupt');
      }
      const name = (image as Record<string, unknown>).name;
      images.push({ data: match[2]!, mimeType: match[1]!, ...(typeof name === 'string' && name.trim() ? { name } : {}) });
      continue;
    }
    throw new AppError('invalid_messages');
  }
  return { message: texts.join('\n'), images };
}

// `attachment_ids` is the carrier's session-file list; a message-attachment id
// there would be dropped silently, so it is rejected instead.
function attachmentIdsContainMessageId(value: unknown): boolean {
  const isMessageId = (entry: unknown) => typeof entry === 'string' && entry.trim().startsWith('sha256:');
  return Array.isArray(value) ? value.some(isMessageId) : isMessageId(value);
}

// The SSE subscriber owns a connection. The shared chat service owns the accepted turn.
export function openAiCompletions(chat: ChatTransport, model: string, turnTimeoutMs: number, models: readonly string[] = [model]) {
  return async (request: IncomingMessage, response: ServerResponse, input: Record<string, unknown>) => {
    if (input.stream !== true) throw new AppError('stream_required');
    if (input.n !== undefined && input.n !== 1) throw new AppError('unsupported_choice_count');
    const session = input.sonetto_session_id, key = input.request_id;
    if (typeof session !== 'string' || !uuid.test(session)) throw new AppError('invalid_session');
    if (typeof key !== 'string' || !uuid.test(key)) throw new AppError('invalid_message_request_id');
    if ((request.headers['x-session-id'] !== undefined && request.headers['x-session-id'] !== session) ||
      (input.session_id !== undefined && input.session_id !== session)) throw new AppError('session_key_mismatch');
    if (input.model !== undefined && (typeof input.model !== 'string' || !models.includes(input.model))) throw new AppError('model_unavailable', 422);
    if (input.reasoning_effort !== undefined && typeof input.reasoning_effort !== 'string') throw new AppError('invalid_reasoning_effort');
    if (input.reasoning_effort !== undefined) throw new AppError('capability_unavailable', 422);
    // Reject a message-image id before the file-uuid check, or it would look like a malformed file id.
    if (attachmentIdsContainMessageId(input.attachment_ids)) throw new AppError('attachment_ids_are_files', 422);
    if (input.attachment_ids !== undefined && (!Array.isArray(input.attachment_ids) || input.attachment_ids.length > 10 ||
      input.attachment_ids.some((id) => typeof id !== 'string' || !uuid.test(id)) || new Set(input.attachment_ids).size !== input.attachment_ids.length)) {
      throw new AppError('invalid_attachments');
    }
    const attachmentIds = input.attachment_ids as string[] | undefined;

    if (!Array.isArray(input.messages)) throw new AppError('invalid_messages');
    const user = input.messages.findLast(entry => entry && typeof entry === 'object' && entry.role === 'user');
    if (!user) throw new AppError('invalid_messages');
    const content: unknown = user.content;
    const parsed = userInput(content);
    if (!parsed.message.trim()) throw new AppError('text_message_required');
    // Product extension: the existing carrier already posts a JSON body, so a top-level
    // `images` array (same shape as POST /v1/sessions/:id/messages) is accepted beside
    // standard content parts. Both may not be combined in one request.
    let images = parsed.images;
    if (input.images !== undefined) {
      if (images.length) throw new AppError('invalid_images');
      if (!Array.isArray(input.images)) throw new AppError('invalid_images');
      images = input.images as ChatImage[];
    }
    if (response.destroyed) return;

    if (input.model !== undefined && input.model !== (chat.selectedModel?.(session) ?? model)) throw new AppError('model_selection_mismatch', 409);
    const { id } = chat.submit(session, parsed.message, key, input.quote, attachmentIds, images.length ? images : undefined);
    const disconnected = new AbortController();
    const disconnect = () => disconnected.abort();
    const { signal } = disconnected;
    response.once('close', disconnect);
    const chunk = { id: `chatcmpl-${id}`, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: chat.selectedModel?.(session) ?? model };

    try {
      response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store, no-transform', 'X-Content-Type-Options': 'nosniff' });
      response.flushHeaders();
      const write = (value: string) => {
        signal.throwIfAborted();
        return new Promise<void>((resolve, reject) => {
          const onAbort = () => reject(signal.reason);
          signal.addEventListener('abort', onAbort, { once: true });
          response.write(value, error => {
            signal.removeEventListener('abort', onAbort);
            if (error) reject(error); else resolve();
          });
        });
      };
      const frame = (delta: Record<string, string>, finish_reason: 'stop' | null = null) =>
        write(`data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta, finish_reason }] })}\n\n`);

      let toolActivity = chat.read(id).toolActivity;
      await frame({ role: 'assistant' });
      let sent = '', heartbeat = performance.now();
      const deadline = heartbeat + Math.max(300_000, turnTimeoutMs);
      for (;;) {
        const turn = chat.read(id);
        if (turn.toolActivity > toolActivity) await write('data: {"sonetto_activity":"tool"}\n\n');
        toolActivity = turn.toolActivity;
        if (turn.text !== undefined) {
          if (!turn.text.startsWith(sent)) throw new AppError('stream_revision_changed', 409);
          if (turn.text.length > sent.length) await frame({ content: turn.text.slice(sent.length) });
          sent = turn.text;
        }
        if (!activeStatuses.has(turn.status)) {
          if (turn.status !== 'completed') throw new AppError(`turn_${turn.status}`);
          await frame({}, 'stop');
          response.end('data: [DONE]\n\n');
          return;
        }
        if (turn.status === 'waiting_approval') throw new AppError('approval_required', 409);
        if (performance.now() >= deadline) throw new AppError('turn_timeout', 504);
        if (performance.now() - heartbeat >= 10_000) {
          await write(': keep-alive\n\n');
          heartbeat = performance.now();
        }
        await delay(100, undefined, { signal });
      }
    } catch (error) {
      if (!response.destroyed && !signal.aborted) {
        const code = error instanceof AppError ? error.code : 'stream_failed';
        response.end(`data: ${JSON.stringify({ error: { message: code, code, type: 'server_error' } })}\n\n`);
      } else if (!response.destroyed) response.end();
    } finally {
      response.off('close', disconnect);
    }
  };
}
