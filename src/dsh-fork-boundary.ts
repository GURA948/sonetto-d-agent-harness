/** A verified cut is inclusive; fresh means the target was the first user turn. */
export type DshForkCut = { kind: 'fresh' } | { kind: 'prefix'; endSeq: number };
export type DshForkMode = 'before' | 'after' | 'user';
export type DshTurnAnchor = { messageId: string; admissionSeq: number; startSeq: number; userSeq: number; endSeq: number };

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** Verify the durable source, not just a database pointer, before deriving a historical fork cut. */
export function dshForkCut(input: readonly unknown[], anchor: DshTurnAnchor, mode: DshForkMode = 'before'): DshForkCut | undefined {
  if (!anchor.messageId || ![anchor.admissionSeq, anchor.startSeq, anchor.userSeq, anchor.endSeq].every(Number.isSafeInteger) ||
    !(0 <= anchor.admissionSeq && anchor.admissionSeq < anchor.startSeq && anchor.startSeq < anchor.userSeq && anchor.userSeq < anchor.endSeq)) return;
  const events = input.map(record);
  if (events.some((event, index) => !event || event.seq !== index) || anchor.endSeq >= events.length) return;
  const admission = events[anchor.admissionSeq]!, start = events[anchor.startSeq]!;
  const user = events[anchor.userSeq]!, end = events[anchor.endSeq]!;
  const admitted = record(admission.data)?.inserted, userData = record(user.data), turn = record(start.data)?.turn;
  if (admission.type !== 'agent/inbox/spliced' || !Array.isArray(admitted) || admitted.length !== 1 || record(admitted[0])?.id !== anchor.messageId ||
    start.type !== 'turn/start' || !Number.isSafeInteger(turn) || Number(turn) < 1 ||
    user.type !== 'user/message' || userData?.id !== anchor.messageId || record(userData.source)?.kind !== 'user' ||
    end.type !== 'turn/end' || record(end.data)?.turn !== turn || record(record(end.data)?.reason)?.kind !== 'completed') return;
  const inTurn = events.slice(anchor.admissionSeq, anchor.endSeq + 1);
  if (inTurn.filter((event) => event!.type === 'turn/start').length !== 1 || inTurn.filter((event) => event!.type === 'turn/end').length !== 1 ||
    inTurn.filter((event) => event!.type === 'user/message' && record(record(event!.data)?.source)?.kind === 'user').length !== 1 ||
    inTurn.filter((event) => event!.type === 'agent/inbox/spliced' && Array.isArray(record(event!.data)?.inserted) &&
      (record(event!.data)!.inserted as unknown[]).length > 0).length !== 1) return;
  const before = events.slice(0, anchor.admissionSeq);
  let previous = -1;
  for (let i = before.length - 1; i >= 0; i--) {
    if (before[i]!.type === 'turn/end') { previous = i; break; }
  }
  const gap = before.slice(previous + 1);
  if (gap.some((event) => event!.type === 'turn/start' || event!.type === 'user/message' && record(record(event!.data)?.source)?.kind === 'user' ||
    event!.type === 'agent/inbox/spliced' && Array.isArray(record(event!.data)?.inserted) && (record(event!.data)!.inserted as unknown[]).length > 0)) return;
  if (previous >= 0 && record(record(before[previous]!.data)?.reason)?.kind !== 'completed') return;
  // An SDK fork copies queue events too. Do not inherit a message still parked at the cut.
  const queues = new Map<string, number>([['next-turn', 0], ['next-step', 0]]);
  const queuesEmptyAt = (end: number) => {
    queues.set('next-turn', 0); queues.set('next-step', 0);
    for (const event of events.slice(0, end + 1)) {
      if (event!.type !== 'agent/inbox/spliced') continue;
      const data = record(event!.data), target = data?.target, start = data?.start, removed = data?.removedCount ?? 0, inserted = data?.inserted;
      if (typeof target !== 'string' || !queues.has(target) || !Number.isSafeInteger(start) || !Number.isSafeInteger(removed) ||
        Number(start) < 0 || Number(removed) < 0 || !Array.isArray(inserted)) return false;
      const length = queues.get(target)!;
      if (Number(start) > length || Number(removed) > length - Number(start)) return false;
      queues.set(target, length - Number(removed) + inserted.length);
    }
    return [...queues.values()].every((length) => length === 0);
  };
  if (!queuesEmptyAt(previous)) return;
  if (mode === 'user') {
    const permitted = new Set(['agent/inbox/spliced', 'turn/start', 'step/start', 'system/message', 'user/message']);
    if (events.slice(anchor.admissionSeq, anchor.userSeq + 1).some((event) => !permitted.has(String(event!.type))) ||
        !queuesEmptyAt(anchor.userSeq)) return;
    return { kind: 'prefix', endSeq: anchor.userSeq };
  }
  if (mode === 'after') return queuesEmptyAt(anchor.endSeq) ? { kind: 'prefix', endSeq: anchor.endSeq } : undefined;
  return previous < 0 ? { kind: 'fresh' } : { kind: 'prefix', endSeq: previous };
}
