import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { portabilityFixture } from './p4a-helpers.mjs';
import { request, rawRequest } from './helpers.mjs';
import { startServer } from '../dist/server.js';

const owner = 'a'.repeat(43), tool = 'b'.repeat(43);
const auth = { authorization: `Bearer ${owner}` };
const upload = (sessionId, bytes = Buffer.from('session file evidence')) => ({ sessionId, name: 'evidence.txt', contentBase64: bytes.toString('base64') });

test('paired client uploads session bytes and reads the same version back', async (t) => {
  const f = await portabilityFixture(t);
  f.config.pairingToken = owner; f.config.phoneToolToken = tool;
  const session = f.store.createSession(), bytes = Buffer.from('session file evidence');
  const result = await request(f.api, 'POST', '/v1/files/uploads', upload(session.id, bytes), auth);
  assert.equal(result.status, 201);
  assert.equal(result.body.sessionId, session.id);
  assert.equal(result.body.turnId, null);
  assert.equal(result.body.version, createHash('sha256').update(bytes).digest('hex'));
  const list = await request(f.api, 'GET', `/v1/files?sessionId=${session.id}`);
  assert.ok(list.body.files.some(file => file.id === result.body.id));
  const content = await rawRequest(f.api, 'GET', `/v1/files/${result.body.id}/download?version=${result.body.version}`);
  assert.deepEqual(content.bytes, bytes);
  const repeated = await request(f.api, 'POST', '/v1/files/uploads', upload(session.id, bytes), auth);
  assert.equal(repeated.body.id, result.body.id);
  const other = f.store.createSession();
  const separate = await request(f.api, 'POST', '/v1/files/uploads', upload(other.id, bytes), auth);
  assert.notEqual(separate.body.id, result.body.id);
  assert.equal(separate.body.sessionId, other.id);
});

test('real HTTP listener accepts only the paired upload credential', async (t) => {
  const f = await portabilityFixture(t), session = f.store.createSession();
  const server = await startServer({ ...f.config, host: '127.0.0.1', port: 0, pairingToken: owner, phoneToolToken: tool }, f.chat);
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/v1/files/uploads`;
  const send = token => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(upload(session.id)) });
  assert.equal((await send(tool)).status, 401);
  const accepted = await send(owner);
  assert.equal(accepted.status, 201);
  assert.equal((await accepted.json()).sessionId, session.id);
});

test('upload rejects absent, wrong, internal, and ambiguous credentials before writing', async (t) => {
  const f = await portabilityFixture(t);
  f.config.pairingToken = owner; f.config.phoneToolToken = tool;
  const session = f.store.createSession(), data = upload(session.id);
  for (const headers of [{}, { authorization: `Bearer ${tool}` }, { authorization: `Bearer ${'c'.repeat(43)}` }]) {
    assert.equal((await request(f.api, 'POST', '/v1/files/uploads', data, headers)).status, 401);
  }
  f.config.pairingToken = tool;
  assert.equal((await request(f.api, 'POST', '/v1/files/uploads', data, { authorization: `Bearer ${tool}` })).status, 401);
  f.config.pairingToken = undefined;
  assert.equal((await request(f.api, 'POST', '/v1/files/uploads', data, auth)).status, 401);
  assert.deepEqual((await request(f.api, 'GET', `/v1/files?sessionId=${session.id}`)).body.files, []);
});

test('upload validates fields and size without recording rejected bytes', async (t) => {
  const f = await portabilityFixture(t);
  f.config.pairingToken = owner; f.config.phoneToolToken = tool;
  const session = f.store.createSession(), good = upload(session.id);
  for (const data of [{ ...good, turnId: 'extra' }, { ...good, contentBase64: 'bad!!' }, { sessionId: session.id, name: 'a.txt' }, { ...good, name: '../escape.txt' }, upload(session.id, Buffer.alloc(4 * 1024 * 1024 + 1, 97))]) {
    assert.equal((await request(f.api, 'POST', '/v1/files/uploads', data, auth)).status, 400);
  }
  assert.equal((await request(f.api, 'POST', '/v1/files/uploads', upload(session.id, Buffer.alloc(Math.floor(4.6 * 1024 * 1024), 97)), auth)).status, 413);
  assert.equal((await request(f.api, 'POST', '/v1/files/uploads?x=1', good, auth)).status, 404);
  assert.deepEqual((await request(f.api, 'GET', `/v1/files?sessionId=${session.id}`)).body.files, []);
});
