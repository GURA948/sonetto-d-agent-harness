/**
 * Model-facing retrieval for history images that the request projection replaced
 * with text placeholders. The tool resolves a durable attachment id against the
 * current session's own append-only event log, reads the verified original bytes
 * through the attachment service, and returns them as this turn's image.
 *
 * Ownership is enforced by construction: only attachments that appear in this
 * session's durable history can be resolved, so a neighbouring session's id fails.
 * Never scan the model-visible `surface`: compaction replaces it and would make
 * every earlier image unreachable.
 */
import type { Context } from '@deepseek-ai/cordis';
import type { ToolDefinition } from '@deepseek-ai/dsh-tools';
import { AppError } from './errors.js';

interface ImageRefLike {
  attachmentId: string;
  mediaType: string;
  bytes: number;
  width: number;
  height: number;
  name?: string;
}

interface SessionLike {
  id: string;
  /** Durable append-only log: survives compaction, which only changes the model-visible surface. */
  snapshotEvents(): readonly { type?: string; seq?: number; data?: unknown }[];
  eventAt(seq: number): { type?: string; data?: unknown } | undefined;
  deriveEventMessage(event: unknown): { content: readonly { type?: string; attachment?: ImageRefLike }[] } | null;
}

interface AttachmentReader {
  readImage(ref: ImageRefLike, signal?: AbortSignal): Promise<{ data: Uint8Array }>;
}

export function imageViewTool(ctx: Context, conversationId: (runtimeId: string) => string | undefined): ToolDefinition {
  return {
    name: 'muse_image_view',
    description: '按图片 ID 取回本会话历史中的原图。当模型请求里出现 “[image omitted ...]” 占位文本时，'
      + '其中的 sha256 标识就是 image_id；调用本工具可用原始分辨率查看该图后再回答。'
      + '只能取回当前会话出现过的图片；不属于本会话的 ID 会明确报错，此时请让用户重新附图。'
      + '取回不修改原件，也不会恢复其它已省略的图片。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['image_id'],
      properties: {
        image_id: { type: 'string', description: '占位文本中的图片 ID，形如 sha256:…（可带引号内的显示名，但只需 ID）。' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          found: { type: 'boolean' },
          image_id: { type: 'string' },
          name: { type: 'string' },
          media_type: { type: 'string' },
          width: { type: 'number' },
          height: { type: 'number' },
          bytes: { type: 'number' },
          source_seq: { type: 'number' },
          source_turn: { type: 'number' },
          error: { type: 'string' },
          ref: { type: 'object', additionalProperties: true },
        },
      },
      render: (_args, value) => {
        const record = value as Record<string, unknown>;
        if (record.found !== true) {
          return [{ type: 'text', text: `取回失败：${String(record.error ?? 'unknown')}` }];
        }
        const ref = record.ref as ImageRefLike | undefined;
        const header = `历史图片 ${String(record.name ?? record.image_id)}（来源轮次 ${String(record.source_turn ?? '未知')}，`
          + `${String(record.width)}x${String(record.height)}px，${String(record.media_type)}）。这是历史状态，不是当前状态。`;
        const blocks: unknown[] = [{ type: 'text', text: header }];
        if (ref) blocks.push({ type: 'image', attachment: ref });
        return blocks as never;
      },
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted();
      const input = args as { image_id?: unknown };
      const imageId = typeof input.image_id === 'string' ? input.image_id.trim() : '';
      if (!imageId) throw new AppError('invalid_image_id');
      const session = (exec.agent?.session ?? undefined) as SessionLike | undefined;
      if (!session) throw new AppError('no_active_session');
      if (!conversationId(session.id)) throw new AppError('no_active_session');

      let found: { ref: ImageRefLike; seq: number; turn?: number } | undefined;
      // Scan the durable log, not the model-visible surface: compaction replaces the
      // surface with a summary but never rewrites the append-only event history.
      let sourceTurn: number | undefined;
      for (const event of session.snapshotEvents()) {
        if (event.type === 'turn/start') {
          const turn = (event.data as { turn?: number } | undefined)?.turn;
          sourceTurn = typeof turn === 'number' ? turn : (sourceTurn ?? 0) + 1;
          continue;
        }
        if (event.type !== 'user/message' && event.type !== 'tool/result') continue;
        const message = session.deriveEventMessage(event);
        if (!message) continue;
        for (const block of message.content) {
          if (block?.type === 'image' && String(block.attachment?.attachmentId) === imageId) {
            found = { ref: block.attachment as ImageRefLike, seq: event.seq ?? 0, ...(sourceTurn === undefined ? {} : { turn: sourceTurn }) };
            break;
          }
        }
        if (found) break;
      }
      if (!found) {
        return {
          found: false,
          image_id: imageId,
          error: 'image_not_in_session',
          name: '', media_type: '', width: 0, height: 0, bytes: 0,
        };
      }

      const attachments = ctx.get('attachments') as AttachmentReader | undefined;
      if (!attachments) {
        return { found: false, image_id: imageId, error: 'attachments_unavailable', name: '', media_type: '', width: 0, height: 0, bytes: 0 };
      }
      const stored = await attachments.readImage(found.ref, exec.signal);
      exec.signal.throwIfAborted();
      if (stored.data.byteLength !== found.ref.bytes) {
        return { found: false, image_id: imageId, error: 'image_verification_failed', name: '', media_type: '', width: 0, height: 0, bytes: 0 };
      }
      return {
        found: true,
        image_id: imageId,
        name: found.ref.name ?? '',
        media_type: found.ref.mediaType,
        width: found.ref.width,
        height: found.ref.height,
        bytes: found.ref.bytes,
        source_seq: found.seq,
        ...(sourceTurn === undefined ? {} : { source_turn: sourceTurn }),
        ref: found.ref,
      } as never;
    },
  };
}