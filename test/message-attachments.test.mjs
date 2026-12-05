import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import test from 'node:test';
import { ConversationService } from '../dist/conversation.js';
import { DshHost } from '../dist/dsh-host.js';
import { FileService } from '../dist/files.js';
import { attachmentTool } from '../dist/attachment-tools.js';
import { createLogger } from '../dist/logger.js';
import { PortabilityService } from '../dist/portability.js';
import { StateStore } from '../dist/state.js';
import { apiHandler, startServer } from '../dist/server.js';
import { fixture, request, stdioAllowed, syntheticDshRun } from './helpers.mjs';

const owner = 'a'.repeat(43), toolToken = 'b'.repeat(43);
const auth = { authorization: `Bearer ${owner}` };
const bytes = Buffer.from('attachment evidence: the synthetic number is 24681357');
const uploadBody = (sessionId, name = 'evidence.txt', content = bytes) => ({ sessionId, name, contentBase64: content.toString('base64') });
const chatBody = (sessionId, fileId, text = '请读取附件') => ({
  sonetto_session_id: sessionId, request_id: randomUUID(), stream: true,
  messages: [{ role: 'user', content: text }], attachment_ids: [fileId],
});

async function listen(handler) {
  const server = createServer(handler);
  await new Promise((done, reject) => { server.once('error', reject).listen(0, '127.0.0.1', done); });
  return server;
}

async function apiFixture(t) {
  const { config, store, cleanup } = await fixture(t);
  const runs = [];
  const host = { close: async () => {}, async run(sessionId, message, resume, observe, runtimeId) {
    runs.push({ sessionId, message });
    return syntheticDshRun(runtimeId ?? sessionId, 'synthetic attachment reply');
  } };
  const chat = new ConversationService(store, host, createLogger());
  cleanup(() => chat.close());
  const handler = apiHandler({ ...config, pairingToken: owner, phoneToolToken: toolToken }, chat);
  return { config, store, chat, handler, runs };
}

test('paired upload can be linked to a message and read by the assistant tool', async t => {
  const { store, chat, handler, runs } = await apiFixture(t);
  const server = await listen(handler);
  t.after(() => new Promise((done) => server.close(done)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const session = chat.createSession({});
  const uploadResponse = await fetch(`${base}/v1/files/uploads`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...auth }, body: JSON.stringify(uploadBody(session.id)),
  });
  assert.equal(uploadResponse.status, 201);
  const uploadedBody = await uploadResponse.json();
  assert.equal(uploadedBody.turnId, null, 'upload remains a session file');

  const sent = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...auth }, body: JSON.stringify(chatBody(session.id, uploadedBody.id)),
  });
  assert.equal(sent.status, 200);
  assert.match(await sent.text(), /\[DONE\]/);
  const turn = store.turns(session.id).at(-1);
  assert.equal(turn.status, 'completed');
  assert.match(runs[0].message, /attachment evidence|evidence\.txt/);
  assert.match(runs[0].message, /<本条消息的附件/);

  const missing = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...auth }, body: JSON.stringify({
      ...chatBody(session.id, randomUUID()), messages: [{ role: 'user', content: 'unlinked synthetic attachment' }],
    }),
  });
  assert.equal(missing.status, 404);
  const listed = await request(handler, 'GET', `/v1/sessions/${session.id}/turns/${turn.id}/attachments`, undefined, auth);
  assert.equal(listed.status, 200);
  assert.equal(listed.body.attachments.length, 1);
  assert.equal(listed.body.attachments[0].fileId, uploadedBody.id);
  assert.equal(listed.body.attachments[0].turnId, turn.id);
  assert.equal(listed.body.attachments[0].name, 'evidence.txt');
  assert.match(listed.body.attachments[0].downloadUrl, /^\/v1\/files\/[0-9a-f-]+\/download\?version=/);

  const all = await request(handler, 'GET', `/v1/sessions/${session.id}/attachments`, undefined, auth);
  assert.equal(all.body.attachments.length, 1);

  const files = new FileService(store);
  const tool = attachmentTool(files, (runtimeId) => runtimeId === session.id ? session.id : undefined);
  const exec = { agent: { session: { id: session.id } }, callId: 'call-1' };
  const list = await tool.execute({ action: 'list', turnId: turn.id }, exec);
  assert.equal(list.attachments.length, 1);
  const read = await tool.execute({ action: 'read', turnId: turn.id }, exec);
  assert.equal(read.mode, 'text');
  assert.equal(read.attachment.fileId, uploadedBody.id);
  assert.match(read.text, /24681357/);
  assert.equal(read.truncated, false);
});

test('attachment linking is paired, session-scoped, idempotent and bounded', async t => {
  const { store, chat, handler } = await apiFixture(t);
  const session = chat.createSession({});
  const other = chat.createSession({ title: 'synthetic other session' });
  const first = chat.send(session.id, 'first synthetic message');
  await chat.settled();

  const uploaded = await request(handler, 'POST', '/v1/files/uploads', uploadBody(session.id), auth);
  const linkPath = `/v1/sessions/${session.id}/turns/${first.id}/attachments`;
  assert.equal((await request(handler, 'POST', linkPath, { fileId: uploaded.body.id })).status, 401);
  assert.equal((await request(handler, 'POST', linkPath, { fileId: 'not-a-file' }, auth)).status, 400);
  const linked = await request(handler, 'POST', linkPath, { fileId: uploaded.body.id }, auth);
  assert.equal(linked.status, 200);
  assert.equal(linked.body.attachment.fileId, uploaded.body.id);
  const repeated = await request(handler, 'POST', linkPath, { fileId: uploaded.body.id }, auth);
  assert.equal(repeated.status, 200);
  assert.equal(repeated.body.attachment.id, linked.body.attachment.id);
  assert.equal((await request(handler, 'GET', linkPath, undefined, auth)).body.attachments.length, 1);

  const foreign = await request(handler, 'POST', '/v1/files/uploads', uploadBody(other.id, 'foreign.txt'), auth);
  assert.equal((await request(handler, 'POST', linkPath, { fileId: foreign.body.id }, auth)).status, 404);

  const second = chat.send(session.id, 'second synthetic message');
  await chat.settled();
  store.db.prepare('INSERT INTO turn_annotations(turnId,version,editedAt,deletedAt) VALUES(?,?,?,?)')
    .run(second.id, randomUUID(), null, Date.now());
  assert.equal((await request(handler, 'POST', `/v1/sessions/${session.id}/turns/${second.id}/attachments`,
    { fileId: uploaded.body.id }, auth)).status, 404);

  const bounded = chat.send(session.id, 'synthetic attachment limit');
  await chat.settled();
  for (let index = 0; index < 11; index += 1) {
    const file = await request(handler, 'POST', '/v1/files/uploads', uploadBody(session.id, `limit-${index}.txt`), auth);
    const result = await request(handler, 'POST', `/v1/sessions/${session.id}/turns/${bounded.id}/attachments`, { fileId: file.body.id }, auth);
    assert.equal(result.status, index < 10 ? 200 : 409);
  }
});

test('a session file not linked to the turn stays unreadable to the tool', async t => {
  const { store, chat, handler } = await apiFixture(t);
  const session = chat.createSession({});
  const turn = chat.send(session.id, 'unlinked synthetic message');
  await chat.settled();
  const uploaded = await request(handler, 'POST', '/v1/files/uploads', uploadBody(session.id, 'unlinked.txt'), auth);
  const tool = attachmentTool(new FileService(store), (runtimeId) => runtimeId === session.id ? session.id : undefined);
  const exec = { agent: { session: { id: session.id } }, callId: 'call-2' };
  await assert.rejects(tool.execute({ action: 'read', turnId: turn.id, fileId: uploaded.body.id }, exec), /attachment_not_found/);
});

test('real DSH mock reads a message attachment during the same isolated turn', { timeout: 60_000 }, async t => {
  if (!await stdioAllowed(t)) return;
  const { config, store, cleanup } = await fixture(t, {
    MUSE_PAIRING_TOKEN: owner, MUSE_MOCK_SCRIPT: resolve('test/fixtures/attachment-mock.json'),
  });
  const host = new DshHost(config);
  const chat = new ConversationService(store, host, createLogger());
  cleanup(() => chat.close());
  await host.start();
  const server = await startServer({ ...config, host: '127.0.0.1', port: 0 }, chat);
  t.after(() => new Promise((done) => { server.closeAllConnections(); server.close(done); }));
  const base = `http://127.0.0.1:${server.address().port}`;
  const session = chat.createSession({});
  const uploadedResponse = await fetch(`${base}/v1/files/uploads`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...auth },
    body: JSON.stringify(uploadBody(session.id, 'real-evidence.txt', Buffer.from('real attachment body 31415926'))),
  });
  assert.equal(uploadedResponse.status, 201);
  const uploaded = await uploadedResponse.json();
  const response = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...auth }, body: JSON.stringify(chatBody(session.id, uploaded.id)),
  });
  assert.equal(response.status, 200);
  const stream = await response.text();
  assert.match(stream, /\[DONE\]/);
  const turn = store.turns(session.id).at(-1);
  assert.equal(turn.status, 'completed');
  assert.match(turn.reply, /31415926/);
  assert.match(turn.reply, /real-evidence\.txt/);
  assert.ok(typeof turn.model === 'string' && turn.model.length > 0, 'the actual route is recorded');
  const read = await fetch(`${base}/v1/sessions/${session.id}/turns/${turn.id}/attachments`, { headers: auth });
  assert.equal(read.status, 200);
  assert.equal((await read.json()).attachments[0].fileId, uploaded.id);
});

test('a backup keeps message attachment links and restores the same original', async t => {
  const { config, store, cleanup } = await fixture(t);
  const chat = new ConversationService(store, { close: async () => {}, async run(sessionId, message, resume, observe, runtimeId) {
    return syntheticDshRun(runtimeId ?? sessionId, 'synthetic backup reply');
  } }, createLogger());
  cleanup(() => chat.close());
  const session = chat.createSession({});
  const turn = chat.send(session.id, 'synthetic backup attachment');
  await chat.settled();
  const files = new FileService(store);
  const uploaded = files.add({ sessionId: session.id, name: 'backup-evidence.txt', bytes: Buffer.from('backup attachment 27182818') });
  const linked = files.linkMessageAttachment(session.id, turn.id, uploaded.id);

  const portability = new PortabilityService(store, config, files);
  const archive = portability.backup();
  const bytes = portability.download(archive.id, archive.version).bytes;
  const receipt = portability.restore({ archiveBase64: bytes.toString('base64'), decision: 'restore_isolated' });
  const recovered = new StateStore(resolve(config.dataDir, receipt.directory));
  cleanup(() => recovered.close());
  const rows = recovered.db.prepare('SELECT * FROM message_attachments').all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].fileId, uploaded.id);
  assert.equal(rows[0].turnId, turn.id);
  assert.equal(rows[0].id, linked.id);
  const restored = new FileService(recovered).get(uploaded.id, uploaded.version);
  assert.equal(restored.bytes.toString('utf8'), 'backup attachment 27182818');
});
