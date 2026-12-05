import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { ConversationService } from '../dist/conversation.js';
import { createLogger } from '../dist/logger.js';
import { apiHandler } from '../dist/server.js';
import { fixture, request, syntheticDshRun, until } from './helpers.mjs';
import { makePng, solidWithText } from '../trial/png.mjs';

const encode = (bytes) => bytes.toString('base64');
const png = (text = 'K7H4', width = 48, height = 24) => solidWithText(width, height, [20, 24, 30], text);

function noisyPng(width = 256, height = 256) {
  const image = makePng(width, height, [10, 12, 16]);
  let seed = 0x9e3779b9;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      image.setPixel(x, y, [seed & 255, (seed >>> 8) & 255, (seed >>> 16) & 255]);
    }
  }
  return image.encode();
}

function attachmentFor(block, index, bytes) {
  return {
    attachmentId: `sha256:${(index + 1).toString(16).padStart(64, '0')}`,
    mediaType: block.mimeType ?? 'image/png', width: 48, height: 24, bytes, name: block.name ?? `image-${index + 1}.png`,
  };
}

function host(captured, settled = () => {}) {
  return {
    close: async () => settled(),
    async run(id, input, resume, observe) {
      captured.push({ id, input, resume });
      if (Array.isArray(input)) {
        const content = input.map((block, index) => block.type === 'image'
          ? { type: 'image', attachment: attachmentFor(block, index, 1_234 + index) }
          : block);
        observe?.({ method: 'session.event', params: { sessionId: id, event: {
          type: 'user/message', seq: 1, data: { content, role: 'user', source: { kind: 'user' } },
        } } });
      }
      return syntheticDshRun(id, '已收到图片');
    },
  };
}

test('one message admits two images, keeps text first, and stores metadata without base64', async (t) => {
  const { config, store } = await fixture(t, { MUSE_IMAGE_INPUT: '1' });
  const calls = [];
  let closed = 0;
  const chat = new ConversationService(store, host(calls, () => { closed++; }), createLogger([], () => {}), [], undefined, true);
  const api = apiHandler(config, chat);
  const created = await request(api, 'POST', '/v1/sessions', {});
  const first = png('AAAA');
  const second = png('ZZZZ');
  const sent = await request(api, 'POST', `/v1/sessions/${created.body.id}/messages`, {
    message: '这两张图里分别是什么？', images: [
      { data: encode(first), mimeType: 'image/png', name: 'first.png' },
      { data: encode(second), mimeType: 'image/png', name: 'second.png' },
    ],
  });
  assert.equal(sent.status, 202);
  await chat.settled();
  assert.equal(closed, 0);
  const input = calls[0].input;
  assert.ok(Array.isArray(input));
  assert.deepEqual(input.map((block) => block.type), ['text', 'image', 'image']);
  assert.equal(input[0].text, '这两张图里分别是什么？');
  assert.deepEqual(input.slice(1).map((block) => block.name), ['first.png', 'second.png']);
  assert.equal(input[1].data, encode(first));

  const stored = store.turn(sent.body.id);
  assert.equal(stored.message, '这两张图里分别是什么？');
  const metadata = store.turnAttachments(sent.body.id);
  assert.equal(metadata.length, 2);
  assert.deepEqual(metadata.map((row) => row.name), ['first.png', 'second.png']);
  assert.ok(metadata.every((row) => /^sha256:[a-f0-9]{64}$/.test(row.attachmentId)));
  assert.ok(metadata.every((row) => row.bytes > 0 && row.width > 0 && row.height > 0));
  const sqlite = JSON.stringify([
    store.db.prepare('SELECT * FROM turns WHERE id=?').get(sent.body.id),
    store.db.prepare('SELECT * FROM turn_attachments WHERE turnId=?').all(sent.body.id),
  ]);
  assert.equal(sqlite.includes(encode(first)), false);
  assert.equal(sqlite.includes(encode(second)), false);
  assert.equal(sqlite.includes('"data"'), false);

  const turn = (await request(api, 'GET', `/v1/turns/${sent.body.id}`)).body;
  assert.equal(turn.status, 'completed');
  assert.deepEqual(turn.attachments.map((row) => row.attachmentId), metadata.map((row) => row.attachmentId));
  await chat.close();
});

test('reopening the conversation returns attachment metadata and no image bytes', async (t) => {
  const { config, store } = await fixture(t, { MUSE_IMAGE_INPUT: '1' });
  const bytes = png('REOPEN');
  const chat = new ConversationService(store, host([]), createLogger([], () => {}), [], undefined, true);
  const api = apiHandler(config, chat);
  const session = store.createSession({ kind: 'side' });
  const sent = await request(api, 'POST', `/v1/sessions/${session.id}/messages`, {
    message: '重开前', images: [{ data: encode(bytes), mimeType: 'image/png', name: 'before-restart.png' }],
  });
  await chat.settled();
  await chat.close();

  // A new process/service over the same durable store.
  const reopened = new ConversationService(store, host([]), createLogger([], () => {}), [], undefined, true);
  const next = apiHandler(config, reopened);
  const loaded = (await request(next, 'GET', `/v1/sessions/${session.id}`)).body;
  assert.equal(loaded.turns.length, 1);
  assert.equal(loaded.turns[0].attachments.length, 1);
  assert.equal(loaded.turns[0].attachments[0].name, 'before-restart.png');
  assert.equal(JSON.stringify(loaded).includes(encode(bytes)), false);
  assert.equal(store.turnAttachments(sent.body.id).length, 1);
  await reopened.close();
});

test('image input rejects invalid, oversized, disabled and temporary requests before a turn exists', async (t) => {
  const { config, store } = await fixture(t, { MUSE_IMAGE_INPUT: '1' });
  const calls = [];
  const chat = new ConversationService(store, host(calls), createLogger([], () => {}), [], undefined, true);
  const api = apiHandler(config, chat);
  const session = store.createSession({ kind: 'side' });
  const path = `/v1/sessions/${session.id}/messages`;

  const corrupt = await request(api, 'POST', path, { message: '坏图', images: [{ data: 'AAAA', mimeType: 'image/png' }] });
  assert.equal(corrupt.status, 400);
  assert.equal(corrupt.body.error, 'image_corrupt');
  assert.equal(store.turns(session.id).length, 0);

  const wrongType = await request(api, 'POST', path, {
    message: '类型不符', images: [{ data: encode(png()), mimeType: 'image/jpeg' }],
  });
  assert.equal(wrongType.status, 415);
  assert.equal(wrongType.body.error, 'image_type_mismatch');
  assert.equal(store.turns(session.id).length, 0);

  const tooMany = await request(api, 'POST', path, {
    message: '太多图', images: Array.from({ length: 21 }, () => ({ data: encode(png()), mimeType: 'image/png' })),
  });
  assert.equal(tooMany.status, 413);
  assert.equal(tooMany.body.error, 'too_many_images');
  assert.equal(store.turns(session.id).length, 0);

  // A >32 KiB JSON body now reaches image validation; a corrupt payload still leaves no turn.
  const large = await request(api, 'POST', path, {
    message: '大图', images: [{ data: Buffer.alloc(40_000, 7).toString('base64'), mimeType: 'image/png', name: 'noise.png' }],
  });
  assert.equal(large.status, 400);
  assert.equal(large.body.error, 'image_corrupt');
  assert.equal(store.turns(session.id).length, 0);

  const disabledChat = new ConversationService(store, host(calls), createLogger([], () => {}));
  const disabledApi = apiHandler(config, disabledChat);
  const disabled = await request(disabledApi, 'POST', `/v1/sessions/${store.createSession({ kind: 'side' }).id}/messages`, {
    message: '关闭时', images: [{ data: encode(png()), mimeType: 'image/png' }],
  });
  assert.equal(disabled.status, 403);
  assert.equal(disabled.body.error, 'images_disabled');
  const emptyImages = await request(disabledApi, 'POST', `/v1/sessions/${disabledChat.createSession({ kind: 'side' }).id}/messages`, {
    message: '显式空附件数组仍按无图处理', images: [],
  });
  assert.equal(emptyImages.status, 202);
  await disabledChat.settled();

  const temporary = chat.createSession({ kind: 'temporary' });
  const temp = await request(api, 'POST', `/v1/sessions/${temporary.id}/messages`, {
    message: '临时聊天', images: [{ data: encode(png()), mimeType: 'image/png' }],
  });
  assert.equal(temp.status, 400);
  assert.equal(temp.body.error, 'images_unsupported');
  assert.equal(chat.session(temporary.id).turns.length, 0);
  await disabledChat.close();
  await chat.close();
});

test('a large but valid image body above the text-only limit is accepted', async (t) => {
  const { config, store } = await fixture(t, { MUSE_IMAGE_INPUT: '1' });
  const calls = [];
  const chat = new ConversationService(store, host(calls), createLogger([], () => {}), [], undefined, true);
  const api = apiHandler(config, chat);
  const session = store.createSession({ kind: 'side' });
  const bytes = noisyPng(320, 320);
  const body = JSON.stringify({ message: '真实尺寸的截图', images: [{ data: encode(bytes), mimeType: 'image/png', name: 'noise.png' }] });
  assert.ok(Buffer.byteLength(body) > 32 * 1024);
  const sent = await request(api, 'POST', `/v1/sessions/${session.id}/messages`, JSON.parse(body));
  assert.equal(sent.status, 202);
  await chat.settled();
  assert.equal(store.turnAttachments(sent.body.id).length, 1);
  await chat.close();
});

test('request idempotency binds the same image bytes but conflicts on different images', async (t) => {
  const { config, store } = await fixture(t, { MUSE_IMAGE_INPUT: '1' });
  const calls = [];
  const chat = new ConversationService(store, host(calls), createLogger([], () => {}), [], undefined, true);
  const api = apiHandler(config, chat);
  const session = store.createSession({ kind: 'side' });
  const requestId = randomUUID();
  const image = { data: encode(png('IDEM')), mimeType: 'image/png', name: 'same.png' };
  const first = await request(api, 'POST', `/v1/sessions/${session.id}/messages`, { message: '同一条', requestId, images: [image] });
  const replay = await request(api, 'POST', `/v1/sessions/${session.id}/messages`, { message: '同一条', requestId, images: [image] });
  assert.equal(first.status, 202);
  assert.equal(replay.status, 202);
  assert.equal(replay.body.id, first.body.id);
  const conflict = await request(api, 'POST', `/v1/sessions/${session.id}/messages`, {
    message: '同一条', requestId, images: [{ ...image, data: encode(png('OTHER')) }],
  });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.error, 'message_request_conflict');
  await chat.settled();
  assert.equal(calls.length, 1);
  await until(async () => store.turn(first.body.id).status === 'completed');
  await chat.close();
});