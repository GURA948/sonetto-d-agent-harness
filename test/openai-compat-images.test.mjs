import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { ConversationService } from '../dist/conversation.js';
import { FileService } from '../dist/files.js';
import { createLogger } from '../dist/logger.js';
import { apiHandler } from '../dist/server.js';
import { fixture, syntheticDshRun } from './helpers.mjs';
import { solidWithText } from '../trial/png.mjs';

const encode = (bytes) => bytes.toString('base64');
const png = (text = 'PHONE') => solidWithText(48, 24, [20, 24, 30], text);

function attachmentFor(block, index, bytes) {
  return {
    attachmentId: `sha256:${(index + 1).toString(16).padStart(64, '0')}`,
    mediaType: block.mimeType ?? 'image/png', width: 48, height: 24, bytes, name: block.name ?? `image-${index + 1}.png`,
  };
}

function host(captured) {
  return {
    close: async () => {},
    async run(id, input) {
      captured.push({ id, input });
      if (Array.isArray(input)) {
        const content = input.map((block, index) => block.type === 'image'
          ? { type: 'image', attachment: attachmentFor(block, index, 1_234 + index) }
          : block);
        void content;
      }
      return syntheticDshRun(id, '已收到');
    },
  };
}

function sseResponse() {
  const chunks = [];
  const headers = {};
  return {
    statusCode: 200, destroyed: false,
    setHeader(name, value) { headers[String(name).toLowerCase()] = value; },
    writeHead(status, extra) {
      this.statusCode = status;
      if (extra) for (const [key, value] of Object.entries(extra)) headers[key.toLowerCase()] = value;
    },
    flushHeaders() {},
    write(data, callback) { chunks.push(Buffer.from(data)); callback?.(); return true; },
    end(data) { if (data !== undefined) chunks.push(Buffer.from(data)); },
    once() {}, off() {},
    get headers() { return headers; },
    get body() { return Buffer.concat(chunks).toString('utf8'); },
  };
}

test('OpenAI-compatible entry accepts text plus image_url parts and keeps order', async (t) => {
  const { config, store } = await fixture(t, { MUSE_IMAGE_INPUT: '1' });
  const calls = [];
  const chat = new ConversationService(store, host(calls), createLogger([], () => {}), [], undefined, true);
  const api = apiHandler(config, chat);
  const session = store.createSession({ kind: 'side' });
  const bytes = png('PHONE');
  const body = {
    stream: true, sonetto_session_id: session.id, request_id: randomUUID(),
    messages: [{ role: 'user', content: [
      { type: 'text', text: '这张图里是什么？' },
      { type: 'image_url', image_url: { url: `data:image/png;base64,${encode(bytes)}`, name: 'phone.png' } },
    ] }],
  };
  const result = await (async () => {
    const { Readable } = await import('node:stream');
    const request = Readable.from([Buffer.from(JSON.stringify(body))]);
    Object.assign(request, { method: 'POST', url: '/v1/chat/completions', headers: { host: '127.0.0.1:3000', 'content-type': 'application/json' } });
    const res = sseResponse();
    await api(request, res);
    return res;
  })();
  await chat.settled();
  assert.equal(result.statusCode, 200);
  assert.match(result.headers['content-type'], /text\/event-stream/);
  assert.match(result.body, /\[DONE\]/);

  const input = calls[0].input;
  assert.ok(Array.isArray(input));
  assert.deepEqual(input.map((block) => block.type), ['text', 'image']);
  assert.equal(input[0].text, '这张图里是什么？');
  assert.equal(input[1].data, encode(bytes));
  assert.equal(input[1].name, 'phone.png');

  const turn = store.turn(store.turns(session.id)[0].id);
  assert.equal(turn.status, 'completed');
  await chat.close();
});

test('OpenAI-compatible entry rejects unsupported parts and non-data image URLs before a turn exists', async (t) => {
  const { config, store } = await fixture(t, { MUSE_IMAGE_INPUT: '1' });
  const calls = [];
  const chat = new ConversationService(store, host(calls), createLogger([], () => {}), [], undefined, true);
  const api = apiHandler(config, chat);
  const session = store.createSession({ kind: 'side' });
  const call = async (content) => {
    const { Readable } = await import('node:stream');
    const body = { stream: true, sonetto_session_id: session.id, request_id: randomUUID(), messages: [{ role: 'user', content }] };
    const request = Readable.from([Buffer.from(JSON.stringify(body))]);
    Object.assign(request, { method: 'POST', url: '/v1/chat/completions', headers: { host: '127.0.0.1:3000', 'content-type': 'application/json' } });
    const res = sseResponse();
    await api(request, res);
    return res;
  };

  const malformed = await call([{ type: 'text', text: '图' }, { type: 'image_url', image_url: { url: 'https://example.com/a.png' } }]);
  assert.equal(malformed.statusCode, 400);
  assert.match(malformed.body, /image_corrupt/);

  const unsupported = await call([{ type: 'text', text: '图' }, { type: 'image_url', image_url: { url: 'data:image/bmp;base64,AAAA' } }]);
  assert.equal(unsupported.statusCode, 415);
  assert.match(unsupported.body, /image_type_unsupported/);

  const unknownPart = await call([{ type: 'text', text: '图' }, { type: 'input_audio', input_audio: {} }]);
  assert.equal(unknownPart.statusCode, 400);
  assert.match(unknownPart.body, /invalid_messages/);

  const imagesOnly = await call([{ type: 'image_url', image_url: { url: `data:image/png;base64,${encode(png())}` } }]);
  assert.equal(imagesOnly.statusCode, 400);
  assert.match(imagesOnly.body, /text_message_required/);

  assert.equal(store.turns(session.id).length, 0);
  assert.equal(calls.length, 0);
  await chat.close();
});

test('OpenAI-compatible entry keeps text-only messages unchanged', async (t) => {
  const { config, store } = await fixture(t, { MUSE_IMAGE_INPUT: '1' });
  const calls = [];
  const chat = new ConversationService(store, host(calls), createLogger([], () => {}), [], undefined, true);
  const api = apiHandler(config, chat);
  const session = store.createSession({ kind: 'side' });
  const { Readable } = await import('node:stream');
  const body = { stream: true, sonetto_session_id: session.id, request_id: randomUUID(),
    messages: [{ role: 'user', content: '只发文字' }] };
  const request = Readable.from([Buffer.from(JSON.stringify(body))]);
  Object.assign(request, { method: 'POST', url: '/v1/chat/completions', headers: { host: '127.0.0.1:3000', 'content-type': 'application/json' } });
  const res = sseResponse();
  await api(request, res);
  await chat.settled();
  assert.equal(res.statusCode, 200);
  assert.equal(calls[0].input, '只发文字');
  await chat.close();
});
test('top-level images array supports the existing phone carrier and cannot mix with parts', async (t) => {
  const { config, store } = await fixture(t, { MUSE_IMAGE_INPUT: '1' });
  const calls = [];
  const chat = new ConversationService(store, host(calls), createLogger([], () => {}), [], undefined, true);
  const api = apiHandler(config, chat);
  const session = store.createSession({ kind: 'side' });
  const bytes = png('CARR');
  const post = async (body) => {
    const { Readable } = await import('node:stream');
    const request = Readable.from([Buffer.from(JSON.stringify(body))]);
    Object.assign(request, { method: 'POST', url: '/v1/chat/completions', headers: { host: '127.0.0.1:3000', 'content-type': 'application/json' } });
    const res = sseResponse();
    await api(request, res);
    return res;
  };

  const ok = await post({ stream: true, sonetto_session_id: session.id, request_id: randomUUID(),
    messages: [{ role: 'user', content: '看图' }],
    images: [{ data: encode(bytes), mimeType: 'image/png', name: 'phone.png' }] });
  await chat.settled();
  assert.equal(ok.statusCode, 200);
  assert.deepEqual(calls[0].input.map((block) => block.type), ['text', 'image']);
  assert.equal(calls[0].input[1].data, encode(bytes));
  assert.equal(store.turns(session.id).length, 1);

  const mixed = await post({ stream: true, sonetto_session_id: session.id, request_id: randomUUID(),
    messages: [{ role: 'user', content: [{ type: 'text', text: '图' }, { type: 'image_url', image_url: { url: `data:image/png;base64,${encode(bytes)}` } }] }],
    images: [{ data: encode(bytes), mimeType: 'image/png' }] });
  assert.equal(mixed.statusCode, 400);
  assert.match(mixed.body, /invalid_images/);
  assert.equal(store.turns(session.id).length, 1);

  // The carrier's own `attachment_ids` remains a session-file list and must name a real file.
  const file = new FileService(store).add({ sessionId: session.id, name: 'note.txt', bytes: Buffer.from('phone-file-2468') });
  const fileOnly = await post({ stream: true, sonetto_session_id: session.id, request_id: randomUUID(),
    messages: [{ role: 'user', content: '文件仍然只是文件' }], attachment_ids: [file.id] });
  await chat.settled();
  assert.equal(fileOnly.statusCode, 200);
  assert.match(calls.at(-1).input, /note\.txt/);
  assert.equal(store.turns(session.id).length, 2);
  const missingFile = await post({ stream: true, sonetto_session_id: session.id, request_id: randomUUID(),
    messages: [{ role: 'user', content: '没有这个文件' }], attachment_ids: [randomUUID()] });
  assert.equal(missingFile.statusCode, 404);
  assert.match(missingFile.body, /file_not_found/);
  assert.equal(store.turns(session.id).length, 2);

  // A message-attachment id in that field is a real identity mistake: reject it
  // instead of dropping it silently.
  const misuse = await post({ stream: true, sonetto_session_id: session.id, request_id: randomUUID(),
    messages: [{ role: 'user', content: '错误地把附件 ID 当文件 ID' }], attachment_ids: [`sha256:${'a'.repeat(64)}`] });
  assert.equal(misuse.statusCode, 422);
  assert.match(misuse.body, /attachment_ids_are_files/);
  assert.equal(store.turns(session.id).length, 2);
  await chat.close();
});
