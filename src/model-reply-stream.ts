import type { FinishReason, StreamChunk } from '@deepseek-ai/dsh-llm';

type ReplyBlock = { kind: string; closed: boolean; text: string };
type FinishChunk = Extract<StreamChunk, { type: 'finish' }>;

function validFinish(reason: FinishReason): boolean {
  if (!reason) return false;
  switch (reason.kind) {
    case 'stop': case 'tool-calls': case 'max-tokens': return true;
    case 'error': case 'aborted':
      return typeof reason.failure?.code === 'string' && !!reason.failure.code &&
        typeof reason.failure?.message === 'string' && !!reason.failure.message;
    default: return false;
  }
}

/** Validate one DSH model attempt while projecting only its bounded visible text. */
export class ModelReplyStream {
  private readonly blocks = new Map<number, ReplyBlock>();
  private length = 0;
  private currentText = '';
  private tooLarge = false;
  private terminal: FinishChunk | undefined;

  constructor(private readonly limit: number, private readonly onText?: (text: string) => void) {}

  get text(): string { return this.currentText; }
  get overflowed(): boolean { return this.tooLarge; }
  get finishKind(): FinishReason['kind'] | undefined { return this.terminal?.reason.kind; }

  push(chunk: StreamChunk): StreamChunk | undefined {
    if (this.terminal || !chunk || typeof chunk !== 'object') return;
    if (chunk.type === 'finish') {
      if (!validFinish(chunk.reason)) return this.incompleteFinish();
      this.terminal = chunk;
      return chunk;
    }
    if (chunk.type === 'usage') return chunk.usage && typeof chunk.usage === 'object' ? chunk : undefined;
    if (!Number.isSafeInteger(chunk.index) || chunk.index < 0) return;
    const known = this.blocks.get(chunk.index);
    if (known?.closed) return;
    switch (chunk.type) {
      case 'block-start':
        if (known || typeof chunk.blockType !== 'string' || !chunk.blockType) return;
        this.block(chunk.index, chunk.blockType);
        break;
      case 'text-delta': case 'reasoning-delta': {
        if (typeof chunk.text !== 'string' || !chunk.text) return;
        const kind = chunk.type === 'text-delta' ? 'text' : 'reasoning';
        if (known && known.kind !== kind) return;
        const block = known ?? this.block(chunk.index, kind);
        if (kind === 'text') this.setText(block, chunk.text, true);
        break;
      }
      case 'tool-call-delta':
        if ((known && known.kind !== 'tool-call') || typeof chunk.id !== 'string' || !chunk.id ||
          typeof chunk.argumentsDelta !== 'string' || (chunk.name !== undefined && typeof chunk.name !== 'string')) return;
        if (!known) this.block(chunk.index, 'tool-call');
        break;
      case 'block-end': {
        const kind = chunk.block?.type;
        if (typeof kind !== 'string' || !kind || (known && known.kind !== kind)) return;
        if ((kind === 'text' || kind === 'reasoning') && typeof chunk.block.text !== 'string') return;
        if (chunk.block.type === 'tool-call' && (typeof chunk.block.id !== 'string' || !chunk.block.id ||
          typeof chunk.block.name !== 'string' || typeof chunk.block.arguments !== 'string')) return;
        const block = known ?? this.block(chunk.index, kind);
        block.closed = true;
        if (chunk.block.type === 'text') this.setText(block, chunk.block.text, false);
        break;
      }
      default: return;
    }
    return chunk;
  }

  /** An adapter can end cleanly without reporting its outcome. Never infer success from EOF. */
  incompleteFinish(): FinishChunk | undefined {
    if (this.terminal) return;
    this.terminal = { type: 'finish', reason: { kind: 'error', failure: {
      code: 'MUSE_INVALID_MODEL_FINISH', message: '模型流未返回有效的结束状态。',
    } } };
    return this.terminal;
  }

  private block(index: number, kind: string): ReplyBlock {
    const block = { kind, closed: false, text: '' };
    this.blocks.set(index, block);
    return block;
  }

  private setText(block: ReplyBlock, text: string, append: boolean): void {
    const retained = append ? this.length : this.length - block.text.length;
    const available = this.limit - retained;
    if (text.length > available) this.tooLarge = true;
    const fragment = text.slice(0, available);
    block.text = append ? block.text + fragment : fragment;
    this.length = retained + fragment.length;
    const joined = Array.from(this.blocks.values(), (part) => part.text).filter(Boolean).join('\n\n');
    if (joined.length > this.limit) this.tooLarge = true;
    const projected = joined.slice(0, this.limit);
    if (projected !== this.currentText) {
      this.currentText = projected;
      this.onText?.(projected);
    }
  }
}
