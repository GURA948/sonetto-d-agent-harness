import test from 'node:test';
import assert from 'node:assert/strict';
import { createProjectTopicBridge, PROJECT_TOPIC_WIRE_VERSION } from './project-topic-bridge.mjs';

const TOPIC = 'conversation/session-1';
const deferred = () => { let resolve; const promise = new Promise(res => { resolve = res; }); return { promise, resolve }; };
const snap = (toSeq, logEpoch = 'epoch-A') => ({ ack: { logEpoch },
  frame: { topic: TOPIC, subscriptionId: 'reader-side-id', fromSeq: 0, toSeq, sentAt: 1000 + toSeq,
    payload: { kind: 'snapshot', snapshot: { toSeq } } } });
const waitFor = async (predicate, label, ms = 2000) => {
  const deadline = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timeout: ' + label);
    await new Promise(resolve => setTimeout(resolve, 2));
  }
};

test('two subscriptions on one topic get independent ids, acks and initial frames', async () => {
  const timeline = [];
  const bridge = createProjectTopicBridge({
    loadSnapshot: async () => snap(3),
    publish: wire => timeline.push({ type: 'frame', wire }),
    intervalMs: 1000,
  });
  try {
    const ack = message => timeline.push({ type: 'ack', message });
    const first = await bridge.subscribe(TOPIC, ack);
    const second = await bridge.subscribe(TOPIC, ack);
    assert.notEqual(first.subscriptionId, second.subscriptionId);
    assert.deepEqual(timeline.map(step => step.type), ['ack', 'frame', 'ack', 'frame']);
    assert.equal(timeline[0].message.ack.subscriptionId, first.subscriptionId);
    assert.equal(timeline[2].message.ack.subscriptionId, second.subscriptionId);
    for (const [wire, id] of [[timeline[1].wire, first.subscriptionId], [timeline[3].wire, second.subscriptionId]]) {
      assert.deepEqual(wire, { wireVersion: PROJECT_TOPIC_WIRE_VERSION, kind: 'complete', deliveryKind: 'initial',
        logicalFrameId: id + '-lf-1', logicalFrameOrdinal: 1, topic: TOPIC, subscriptionId: id,
        frame: { topic: TOPIC, subscriptionId: id, fromSeq: 0, toSeq: 3, sentAt: 1003,
          payload: { kind: 'snapshot', snapshot: { toSeq: 3 } } } });
    }
    assert.equal(bridge.has(first.subscriptionId), true);
    bridge.close();
    assert.equal(bridge.has(first.subscriptionId), false);
    assert.equal(bridge.unsubscribe(first.subscriptionId), false);
  } finally { bridge.close(); }
});

test('online frames advance from the delivered seq and skip same or backwards seq', async () => {
  const frames = [];
  let reads = 0;
  let script = [snap(3)];
  const bridge = createProjectTopicBridge({
    loadSnapshot: async () => { reads += 1; return script.length ? script.shift() : snap(3); },
    publish: wire => frames.push(wire),
    intervalMs: 3,
  });
  try {
    await bridge.subscribe(TOPIC, () => {});
    script = [snap(3), snap(2), snap(6)];
    await waitFor(() => frames.length === 2, 'online frame at seq 6');
    await waitFor(() => reads >= 8, 'quiet refreshes at an unchanged seq');
    assert.deepEqual(frames.map(f => [f.deliveryKind, f.logicalFrameOrdinal, f.frame.fromSeq, f.frame.toSeq]),
      [['initial', 1, 0, 3], ['online', 2, 3, 6]]);
  } finally { bridge.close(); }
});

test('resync keeps the id, acks first and sends recovery even at an equal seq', async () => {
  const events = [];
  const frames = [];
  const bridge = createProjectTopicBridge({
    loadSnapshot: async () => snap(6),
    publish: wire => { frames.push(wire); events.push('frame'); },
    intervalMs: 1000,
  });
  try {
    const { subscriptionId } = await bridge.subscribe(TOPIC, () => {});
    events.length = 0;
    let acked;
    const result = await bridge.resync(subscriptionId, message => { acked = message; events.push('ack'); });
    assert.deepEqual(events, ['ack', 'frame']);
    assert.deepEqual(acked.ack, { subscriptionId, mode: 'snapshot', logEpoch: 'epoch-A' });
    assert.deepEqual(result.ack, acked.ack);
    const recovery = frames[1];
    assert.deepEqual([recovery.subscriptionId, recovery.frame.subscriptionId, recovery.deliveryKind,
      recovery.logicalFrameOrdinal, recovery.frame.fromSeq, recovery.frame.toSeq],
      [subscriptionId, subscriptionId, 'recovery', 2, 0, 6]);
  } finally { bridge.close(); }
});

test('resync of an unknown id rejects without a fake ack', async () => {
  const bridge = createProjectTopicBridge({ loadSnapshot: async () => snap(1), publish: () => {}, intervalMs: 1000 });
  try {
    let replied = false;
    await assert.rejects(bridge.resync('sub-missing', () => { replied = true; }), /unknown subscription/);
    assert.equal(replied, false);
  } finally { bridge.close(); }
});

test('unsubscribe during an in-flight refresh publishes nothing', async () => {
  const gate = deferred();
  const frames = [];
  let reads = 0;
  const bridge = createProjectTopicBridge({
    loadSnapshot: async () => { reads += 1; return reads === 1 ? snap(3) : gate.promise; },
    publish: wire => frames.push(wire),
    intervalMs: 3,
  });
  try {
    const { subscriptionId } = await bridge.subscribe(TOPIC, () => {});
    await waitFor(() => reads >= 2, 'refresh in flight');
    assert.equal(bridge.unsubscribe(subscriptionId), true);
    assert.equal(bridge.unsubscribe(subscriptionId), false);
    gate.resolve(snap(9));
    await new Promise(resolve => setTimeout(resolve, 15)); // let the late read settle
    assert.equal(frames.length, 1);
    await assert.rejects(bridge.resync(subscriptionId, () => {}), /unknown subscription/);
  } finally { bridge.close(); }
});

test('close cancels a pending initial load and refuses further work', async () => {
  const gate = deferred();
  const acks = [];
  const frames = [];
  const bridge = createProjectTopicBridge({ loadSnapshot: () => gate.promise, publish: wire => frames.push(wire), intervalMs: 1000 });
  const pending = bridge.subscribe(TOPIC, message => acks.push(message));
  bridge.close();
  gate.resolve(snap(1));
  await assert.rejects(pending, /no longer owned/);
  assert.deepEqual(acks, []);
  assert.equal(frames.length, 0);
  await assert.rejects(bridge.subscribe(TOPIC, () => {}), /bridge is closed/);
});

test('a failed refresh keeps the subscription and a real change resumes', async () => {
  const frames = [];
  const script = [snap(3), new Error('read failed'), snap(5)];
  const bridge = createProjectTopicBridge({
    loadSnapshot: async () => { const next = script.length ? script.shift() : snap(5); if (next instanceof Error) throw next; return next; },
    publish: wire => frames.push(wire),
    intervalMs: 3,
  });
  try {
    await bridge.subscribe(TOPIC, () => {});
    await waitFor(() => frames.length === 2, 'online frame after the failed read');
    assert.deepEqual(frames.map(f => [f.deliveryKind, f.frame.fromSeq, f.frame.toSeq]),
      [['initial', 0, 3], ['online', 3, 5]]);
  } finally { bridge.close(); }
});

test('a new logEpoch is suppressed as online and adopted only by resync', async () => {
  const frames = [];
  const script = [snap(3, 'epoch-A'), snap(9, 'epoch-B')];
  let reads = 0;
  const bridge = createProjectTopicBridge({
    loadSnapshot: async () => { reads += 1; return script.length ? script.shift() : snap(9, 'epoch-B'); },
    publish: wire => frames.push(wire),
    intervalMs: 3,
  });
  try {
    const { subscriptionId } = await bridge.subscribe(TOPIC, () => {});
    await waitFor(() => reads >= 8, 'refreshes across the epoch switch');
    assert.equal(frames.length, 1); // never deliver a new generation as an old online frame
    let acked;
    await bridge.resync(subscriptionId, message => { acked = message; });
    assert.deepEqual(acked.ack, { subscriptionId, mode: 'snapshot', logEpoch: 'epoch-B' });
    assert.deepEqual(frames.map(f => [f.deliveryKind, f.logicalFrameOrdinal, f.frame.fromSeq, f.frame.toSeq]),
      [['initial', 1, 0, 3], ['recovery', 2, 0, 9]]);
    script.push(snap(10, 'epoch-B'));
    await waitFor(() => frames.length === 3, 'online inside the adopted generation');
    assert.deepEqual([frames[2].deliveryKind, frames[2].logicalFrameOrdinal, frames[2].frame.fromSeq,
      frames[2].frame.toSeq], ['online', 3, 9, 10]);
  } finally { bridge.close(); }
});
