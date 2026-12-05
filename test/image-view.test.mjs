import assert from 'node:assert/strict';
import test from 'node:test';
import { imageViewTool } from '../dist/image-view.js';

const attachment = {
  attachmentId: `sha256:${'d4bac0a0'.repeat(8)}`, mediaType: 'image/png', width: 2048, height: 1536, bytes: 1_803_008, name: 'old-shot.png',
};

function event(seq, turn, value = attachment) {
  return {
    type: 'user/message', seq, data: {
      role: 'user', source: { kind: 'user' }, content: [
        { type: 'text', text: 'history image' },
        { type: 'image', attachment: value },
      ],
    },
  };
}

function fakeSession(events, id = 'runtime-1') {
  return {
    id,
    snapshotEvents: () => events,
    eventAt: (seq) => events.find((item) => item.seq === seq),
    deriveEventMessage: (item) => item.data,
  };
}

function tool({ session, attachments, conversation = () => 'session-1' }) {
  const ctx = { get: (name) => name === 'attachments' ? attachments : undefined };
  return imageViewTool(ctx, conversation);
}

function exec(session) {
  return { signal: new AbortController().signal, agent: { session }, callId: 'call-1' };
}

const reader = (bytes = attachment.bytes) => ({ readImage: async () => ({ data: Buffer.alloc(bytes, 9) }) });

test('retrieval scans the append-only log after compaction hides the surface', async () => {
  const session = fakeSession([
    { type: 'turn/start', seq: 1, data: { turn: 1 } },
    event(4, 1),
    { type: 'compaction/applied', seq: 9, data: { summary: 'old turns folded' } },
  ]);
  // Surface-based reads would fail here: compaction replaced the model-visible surface.
  Object.defineProperty(session, 'surface', { get() { throw new Error('surface must not be read'); } });
  const result = await tool({ session, attachments: reader() }).execute({ image_id: attachment.attachmentId }, exec(session));
  assert.equal(result.found, true);
  assert.equal(result.image_id, attachment.attachmentId);
  assert.equal(result.name, 'old-shot.png');
  assert.deepEqual([result.width, result.height, result.bytes], [2048, 1536, 1_803_008]);
  assert.equal(result.source_turn, 1);
  assert.deepEqual(result.ref, attachment);
});

test('another session cannot resolve the id and the error stays model-readable', async () => {
  const session = fakeSession([event(2, 1)]);
  const other = fakeSession([], 'runtime-2');
  const missing = await tool({ session: other, attachments: reader() }).execute({ image_id: attachment.attachmentId }, exec(other));
  assert.equal(missing.found, false);
  assert.equal(missing.error, 'image_not_in_session');
  // Session ownership is checked before any attachment read, so a forged runtime id fails closed.
  await assert.rejects(tool({ session, attachments: reader(), conversation: () => undefined })
    .execute({ image_id: attachment.attachmentId }, exec(session)), (error) => error.code === 'no_active_session');
});

test('missing attachment service and byte mismatch are explicit failures', async () => {
  const session = fakeSession([event(2, 1)]);
  const unavailable = await tool({ session, attachments: undefined }).execute({ image_id: attachment.attachmentId }, exec(session));
  assert.equal(unavailable.error, 'attachments_unavailable');
  const mismatch = await tool({ session, attachments: reader(attachment.bytes - 1) }).execute({ image_id: attachment.attachmentId }, exec(session));
  assert.equal(mismatch.error, 'image_verification_failed');
  await assert.rejects(tool({ session, attachments: reader() }).execute({ image_id: '' }, exec(session)),
    (error) => error.code === 'invalid_image_id');
});

test('tool result renders the original-resolution image block after the header text', () => {
  const definition = tool({ session: fakeSession([]), attachments: reader() });
  const value = {
    found: true, image_id: attachment.attachmentId, name: attachment.name, media_type: attachment.mediaType,
    width: attachment.width, height: attachment.height, bytes: attachment.bytes, source_seq: 4, source_turn: 1, ref: attachment,
  };
  const blocks = definition.output.render({}, value);
  assert.equal(blocks[0].type, 'text');
  assert.match(blocks[0].text, /来源轮次 1/);
  assert.match(blocks[0].text, /历史状态，不是当前状态/);
  assert.equal(blocks[1].type, 'image');
  assert.deepEqual(blocks[1].attachment, attachment);
});