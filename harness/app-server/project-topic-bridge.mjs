// Project topic bridge: subscription-owned v4 H conversation frame lifecycle for the app-server.
// The caller owns transport, topic/session/client binding and the snapshot reader's network timeout.
// One subscription id per subscribe; ACK precedes frames; cancel/close is final for queued or late reads.
import { randomUUID } from 'node:crypto';

// Current app-server transport serializes frames with wireVersion 3 (server.mjs wireFrame).
// A v4 transport must inject its own value through the factory; never guess it here.
export const PROJECT_TOPIC_WIRE_VERSION = 3;

export function buildTopicWireFrame({ wireVersion, topic, subscriptionId, ordinal, deliveryKind,
  fromSeq, toSeq, sentAt, payload }) {
  return { wireVersion, kind: 'complete', deliveryKind,
    logicalFrameId: subscriptionId + '-lf-' + ordinal, logicalFrameOrdinal: ordinal,
    topic, subscriptionId,
    frame: { topic, subscriptionId, fromSeq, toSeq, sentAt, payload } };
}

const cancelled = (id) => new Error('subscription ' + id + ' is no longer owned');

export function createProjectTopicBridge({ loadSnapshot, publish, intervalMs,
  wireVersion = PROJECT_TOPIC_WIRE_VERSION } = {}) {
  if (typeof loadSnapshot !== 'function') throw new TypeError('loadSnapshot must be a function');
  if (typeof publish !== 'function') throw new TypeError('publish must be a function');
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) throw new TypeError('intervalMs must be positive');
  if (!Number.isInteger(wireVersion) || wireVersion < 1) throw new TypeError('wireVersion must be an integer');

  const subscriptions = new Map(); // id -> live subscription; removal is the ownership tombstone
  let timer = null;
  let closed = false;

  const owned = (sub) => !closed && subscriptions.get(sub.id) === sub;

  function armTimer() {
    if (timer || closed || subscriptions.size === 0) return;
    timer = setInterval(() => { for (const sub of [...subscriptions.values()]) refresh(sub); }, intervalMs);
    timer.unref?.();
  }

  function disarmTimer() {
    if (timer && (closed || subscriptions.size === 0)) { clearInterval(timer); timer = null; }
  }

  // One read through the caller's reader. The subscriptionId inside a loaded snapshot is ignored.
  async function read(sub) {
    const loaded = await loadSnapshot(sub.topic);
    const frame = loaded?.frame;
    const logEpoch = loaded?.ack?.logEpoch;
    if (!frame || frame.topic !== sub.topic || typeof logEpoch !== 'string' || logEpoch === ''
      || frame.payload?.kind !== 'snapshot' || !Number.isInteger(frame.toSeq) || frame.toSeq < 0) {
      throw new Error('loadSnapshot returned no usable snapshot for ' + sub.topic);
    }
    const sentAt = Number.isFinite(frame.sentAt) ? frame.sentAt : Date.now();
    return { logEpoch, toSeq: frame.toSeq, sentAt, payload: frame.payload };
  }

  function emit(sub, deliveryKind, snapshot) {
    if (!owned(sub)) return false;
    const ordinal = sub.ordinal + 1;
    publish(buildTopicWireFrame({
      wireVersion, topic: sub.topic, subscriptionId: sub.id, ordinal, deliveryKind,
      fromSeq: deliveryKind === 'online' ? sub.deliveredSeq : 0,
      toSeq: snapshot.toSeq, sentAt: snapshot.sentAt, payload: snapshot.payload,
    }));
    sub.ordinal = ordinal; // advance only once publish accepted the frame
    sub.deliveredSeq = snapshot.toSeq;
    return true;
  }

  // Per-subscription FIFO: a refresh and a resync never read concurrently.
  function serial(sub, task) {
    const run = sub.lock.then(task);
    sub.lock = run.then(() => undefined, () => undefined);
    return run;
  }

  function refresh(sub) {
    if (!sub.settled || sub.refreshing || !owned(sub)) return;
    sub.refreshing = true;
    serial(sub, async () => {
      const snapshot = await read(sub);
      if (!owned(sub) || snapshot.logEpoch !== sub.logEpoch) return; // new generation waits for resync
      if (snapshot.toSeq <= sub.deliveredSeq) return;                 // no duplicate/backwards online
      emit(sub, 'online', snapshot);
    }).catch(() => { /* keep the last UI state; a later real snapshot change retries */ })
      .finally(() => { sub.refreshing = false; });
  }

  async function subscribe(topic, reply) {
    if (closed) throw new Error('bridge is closed');
    if (typeof topic !== 'string' || topic === '') throw new TypeError('subscribe requires a topic');
    if (typeof reply !== 'function') throw new TypeError('subscribe requires a reply callback');
    const sub = { id: 'sub-' + randomUUID(), topic, ordinal: 0, deliveredSeq: 0, logEpoch: null,
      settled: false, refreshing: false, lock: Promise.resolve() };
    subscriptions.set(sub.id, sub);
    armTimer();
    let snapshot;
    try {
      snapshot = await serial(sub, () => read(sub));
      if (!owned(sub)) throw cancelled(sub.id);
    } catch (error) {
      subscriptions.delete(sub.id); disarmTimer(); throw error;
    }
    sub.logEpoch = snapshot.logEpoch;
    sub.settled = true;
    const ack = { subscriptionId: sub.id, mode: 'snapshot', logEpoch: snapshot.logEpoch };
    reply({ ack });                 // ACK always precedes the initial frame, after a real read
    emit(sub, 'initial', snapshot); // initial frame starts at ordinal 1 with fromSeq 0
    return { subscriptionId: sub.id, ack };
  }

  async function resync(subscriptionId, reply) {
    const sub = subscriptions.get(subscriptionId);
    if (closed || !sub || !sub.settled) throw new Error('unknown subscription ' + subscriptionId);
    if (typeof reply !== 'function') throw new TypeError('resync requires a reply callback');
    return serial(sub, async () => {
      const snapshot = await read(sub);
      if (!owned(sub)) throw cancelled(sub.id);
      sub.logEpoch = snapshot.logEpoch; // a new generation is adopted only by an explicit resync
      const ack = { subscriptionId: sub.id, mode: 'snapshot', logEpoch: snapshot.logEpoch };
      reply({ ack });
      emit(sub, 'recovery', snapshot); // same id, next ordinal, fromSeq 0 even at an equal seq
      return { subscriptionId: sub.id, ack };
    });
  }

  function has(subscriptionId) { return subscriptions.has(subscriptionId); }

  function unsubscribe(subscriptionId) {
    if (!subscriptions.delete(subscriptionId)) return false;
    disarmTimer();
    return true;
  }

  function close() {
    closed = true;
    subscriptions.clear();
    if (timer) { clearInterval(timer); timer = null; }
  }

  return { subscribe, resync, has, unsubscribe, close };
}
