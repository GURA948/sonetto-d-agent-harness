import assert from 'node:assert/strict';
import test from 'node:test';
import { dshForkCut } from '../dist/dsh-fork-boundary.js';

const event = (seq, type, data = {}) => ({ seq, type, data });
const first = [event(0, 'agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [{ id: 'a' }] }),
  event(1, 'turn/start', { turn: 1 }), event(2, 'agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [] }),
  event(3, 'user/message', { id: 'a', source: { kind: 'user' } }),
  event(4, 'assistant/message'), event(5, 'turn/end', { turn: 1, reason: { kind: 'completed' } })];
const second = [event(6, 'agent/inbox/spliced', { inserted: [{ id: 'b' }] }),
  event(7, 'turn/start', { turn: 2 }), event(8, 'user/message', { id: 'b', source: { kind: 'user' } }),
  event(9, 'assistant/message'), event(10, 'turn/end', { turn: 2, reason: { kind: 'completed' } })];
const a = { messageId: 'a', admissionSeq: 0, startSeq: 1, userSeq: 3, endSeq: 5 };
const b = { messageId: 'b', admissionSeq: 6, startSeq: 7, userSeq: 8, endSeq: 10 };

test('a first turn uses a fresh session and a later turn inherits only the preceding completed turn', () => {
  assert.deepEqual(dshForkCut([...first, ...second], a), { kind: 'fresh' });
  assert.deepEqual(dshForkCut([...first, ...second], b), { kind: 'prefix', endSeq: 5 });
});

test('an inclusive cut retains the selected completed turn only after its input queue is drained', () => {
  assert.deepEqual(dshForkCut(first, a, 'after'), { kind: 'prefix', endSeq: 5 });
  const queued = [...first];
  queued[2] = event(2, 'agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [{ id: 'parked' }] });
  assert.equal(dshForkCut(queued, a, 'after'), undefined);
  const badEnd = [...first];
  badEnd[5] = event(5, 'turn/end', { turn: 1, reason: { kind: 'aborted' } });
  assert.equal(dshForkCut(badEnd, a, 'after'), undefined);
  assert.deepEqual(dshForkCut([...first, ...second], a, 'after'), { kind: 'prefix', endSeq: 5 });
});

test('a user-only cut excludes an undrained queue and any earlier assistant event in the same turn', () => {
  assert.deepEqual(dshForkCut(first, a, 'user'), { kind: 'prefix', endSeq: a.userSeq });
  const queued = [...first];
  queued[2] = event(2, 'agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [{ id: 'parked' }] });
  assert.equal(dshForkCut(queued, a, 'user'), undefined);
  const assistant = [...first];
  assistant[2] = event(2, 'assistant/message');
  assert.equal(dshForkCut(assistant, a, 'user'), undefined);
});

test('a stale pointer, truncated log, mismatched messages and uncompleted turns never select a cut', () => {
  const events = [...first, ...second];
  assert.equal(dshForkCut(events, { ...b, messageId: 'wrong' }), undefined);
  assert.equal(dshForkCut(events.slice(0, -1), b), undefined);
  assert.equal(dshForkCut(events.filter((entry) => entry.seq !== 2), b), undefined);
  assert.equal(dshForkCut([...first, ...second.slice(0, -1), event(10, 'turn/end', { turn: 2, reason: { kind: 'aborted' } })], b), undefined);
  assert.equal(dshForkCut([...first.slice(0, -1), event(5, 'turn/end', { turn: 1, reason: { kind: 'aborted' } }), ...second], b), undefined);
  assert.equal(dshForkCut([event(0, 'agent/inbox/spliced', { inserted: [{ id: 'a' }, { id: 'extra' }] }), ...first.slice(1), ...second], a), undefined);
});

test('a pending earlier input or an unfinished turn in the gap makes the cut ambiguous', () => {
  const prior = [...first, event(6, 'agent/inbox/spliced', { inserted: [{ id: 'unrelated' }] })];
  const target = second.map((entry) => ({ ...entry, seq: entry.seq + 1 }));
  assert.equal(dshForkCut([...prior, ...target], { ...b, admissionSeq: 7, startSeq: 8, userSeq: 9, endSeq: 11 }), undefined);
  prior[6] = event(6, 'turn/start', { turn: 9 });
  assert.equal(dshForkCut([...prior, ...target], { ...b, admissionSeq: 7, startSeq: 8, userSeq: 9, endSeq: 11 }), undefined);
});

test('a message still queued at the preceding completed turn cannot leak into the fork', () => {
  const prior = [...first];
  prior[2] = event(2, 'agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [{ id: 'parked' }] });
  assert.equal(dshForkCut([...prior, ...second], b), undefined);
  prior[2] = event(2, 'agent/inbox/spliced', { target: 'unknown', start: 0, removedCount: 1, inserted: [] });
  assert.equal(dshForkCut([...prior, ...second], b), undefined);
});
