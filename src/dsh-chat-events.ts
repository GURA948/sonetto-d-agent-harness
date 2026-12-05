import type { HarnessNotification, RunResult } from '@deepseek-ai/dsh-sdk-client';

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

export function dshSessionEvent(value: HarnessNotification, sessionId: string): unknown {
  return value.method === 'session.event' && value.params?.sessionId === sessionId ? value.params.event : undefined;
}

type Assistant = { kind: 'assistant'; text: string; interrupted: boolean };
type ChatEvent = Assistant | { kind: 'admitted' | 'start' }
  | { kind: 'tool' }
  | { kind: 'command'; callId: string; args: string }
  | { kind: 'end'; reason: string };

/** Sonetto owns one SDK root activity interval, beginning after its enqueue receipt. */
export class DshChatEvents {
  private seq = -1;
  private turn: number | undefined;
  assistant: Assistant | undefined;
  reason: string | undefined;

  accept(input: unknown): ChatEvent | undefined {
    if (this.reason !== undefined) return;
    const event = object(input), data = object(event?.data), seq = event?.seq;
    if (!event || !data || typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq <= this.seq) return;
    if (event.type === 'agent/inbox/spliced' && this.turn === undefined &&
      Array.isArray(data.inserted) && data.inserted.some((item: unknown) => typeof object(item)?.id === 'string' && object(item)?.id !== '')) {
      this.seq = seq;
      return { kind: 'admitted' };
    }
    if (event.type === 'turn/start' && this.turn === undefined && typeof data.turn === 'number' && Number.isSafeInteger(data.turn) && data.turn > 0) {
      this.turn = data.turn;
      this.seq = seq;
      return { kind: 'start' };
    }
    if (this.turn === undefined || data.turn !== this.turn) return;
    this.seq = seq;
    if (event.type === 'turn/end') {
      const reason = object(data.reason)?.kind;
      if (typeof reason !== 'string' || !reason) return;
      this.reason = reason;
      return { kind: 'end', reason };
    }
    if (event.type === 'tool/call' && data.name === 'muse_command' &&
      typeof data.callId === 'string' && data.callId.trim() && typeof data.arguments === 'string') {
      return { kind: 'command', callId: data.callId, args: data.arguments };
    }
    if (event.type === 'tool/call' || event.type === 'tool/result') return { kind: 'tool' };
    if (event.type !== 'assistant/message' || event.surfaceOp !== 'append') return;
    const message = object(data.message);
    if (message?.role !== 'assistant' || !Array.isArray(message.content)) return;
    const parts: string[] = [];
    for (const value of message.content as unknown[]) {
      const block = object(value);
      if (block?.type === 'text' && typeof block.text === 'string' && block.text.length) parts.push(block.text);
    }
    this.assistant = { kind: 'assistant', text: parts.join('\n\n'), interrupted: data.interrupted === true };
    return this.assistant;
  }
}

/** The route the runtime actually put on the latest request, not what the caller asked for. */
export function dshRequestRoute(result: RunResult): { provider: string; model: string } | undefined {
  let route: { provider: string; model: string } | undefined;
  for (const item of result.events) {
    const event = object(item);
    if (event?.type !== 'request/header') continue;
    const config = object(object(object(event.data)?.header)?.config);
    const provider = config?.provider, model = config?.model;
    if (typeof provider === 'string' && provider && typeof model === 'string' && model) route = { provider, model };
  }
  return route;
}

export function dshChatOutcome(result: RunResult): { status: 'completed' | 'failed' | 'interrupted' | 'cancelled'; reason?: string; text: string } {
  const events = new DshChatEvents();
  for (const event of result.events) events.accept(event);
  const { reason, assistant } = events;
  const status = reason === 'aborted' ? 'cancelled'
    : reason === 'interrupted' || (reason === 'completed' && assistant?.interrupted) ? 'interrupted'
    : reason === 'completed' && assistant?.text.trim() ? 'completed' : 'failed';
  const keepText = status === 'completed' || reason === 'max-tokens' ||
    ((status === 'interrupted' || status === 'cancelled') && assistant?.interrupted);
  return { status, ...(reason === undefined ? {} : { reason }), text: keepText ? assistant?.text ?? '' : '' };
}

/** Capture only an unambiguous SDK-owned completed turn; never infer from message text. */
export function dshTurnBoundary(result: RunResult): { admissionSeq: number; startSeq: number; userSeq: number; endSeq: number; messageId: string } | undefined {
  let last = -1;
  const events: Record<string, unknown>[] = [];
  for (const item of result.events) {
    const event = object(item), seq = event?.seq;
    if (!event || !Number.isSafeInteger(seq) || (seq as number) <= last) return undefined;
    last = seq as number;
    events.push(event);
  }
  const starts = events.filter((event) => event.type === 'turn/start');
  const ends = events.filter((event) => event.type === 'turn/end');
  if (starts.length !== 1 || ends.length !== 1) return undefined;
  const start = starts[0]!, end = ends[0]!, turn = object(start.data)?.turn;
  if (!Number.isSafeInteger(turn) || (turn as number) < 1 || object(end.data)?.turn !== turn ||
      object(object(end.data)?.reason)?.kind !== 'completed') return undefined;
  const users = events.filter((event) => event.type === 'user/message' && object(object(event.data)?.source)?.kind === 'user');
  if (users.length !== 1) return undefined;
  const user = users[0]!, messageId = object(user.data)?.id;
  if (typeof messageId !== 'string' || !messageId) return undefined;
  const admissions = events.filter((event) => event.type === 'agent/inbox/spliced' &&
    Array.isArray(object(event.data)?.inserted) && (object(event.data)!.inserted as unknown[]).some((item) => object(item)?.id === messageId));
  if (admissions.length !== 1) return undefined;
  const nonemptyAdmissions = events.filter((event) => event.type === 'agent/inbox/spliced' &&
    Array.isArray(object(event.data)?.inserted) && (object(event.data)!.inserted as unknown[]).length > 0);
  if (nonemptyAdmissions.length !== 1 || (object(admissions[0]!.data)!.inserted as unknown[]).length !== 1) return undefined;
  const admissionSeq = admissions[0]!.seq as number, startSeq = start.seq as number;
  const userSeq = user.seq as number, endSeq = end.seq as number;
  if (!(admissionSeq < startSeq && startSeq < userSeq && userSeq < endSeq)) return undefined;
  return { admissionSeq, startSeq, userSeq, endSeq, messageId };
}
