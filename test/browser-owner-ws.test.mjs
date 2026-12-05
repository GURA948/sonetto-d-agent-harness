import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import WebSocket from 'ws';
import { defaultChromiumPath } from '../dist/browser/cdp-chromium.js';
import { loadConfig } from '../dist/config.js';
import { PhoneInstallations } from '../dist/phone-installations.js';
import { StateStore } from '../dist/state.js';
import { prepareDirectories } from '../dist/workspace.js';
import { until } from './helpers.mjs';

const endpoint = '/v1/browser-control/ws';
const executable = process.env.MUSE_TEST_CHROMIUM_PATH ?? defaultChromiumPath();
const decoder = process.env.MUSE_TEST_IMAGE_COMPARE ?? 'compare';
const canRun = process.platform === 'linux' && existsSync(executable) && spawnSync(decoder, ['-version'], { stdio: 'ignore' }).status === 0;

function captureFrame(data) {
  assert.equal(data[0], 1);
  const size = data.readUInt16BE(1);
  assert.ok(size > 0 && size <= 768);
  const meta = JSON.parse(data.subarray(3, 3 + size).toString('utf8'));
  const jpeg = data.subarray(3 + size);
  assert.ok(jpeg.length > 4 && jpeg.length <= 128 * 1024);
  assert.equal(jpeg.readUInt16BE(0), 0xffd8);
  assert.equal(jpeg.readUInt16BE(jpeg.length - 2), 0xffd9);
  return { meta, jpeg };
}

function channel(ws) {
  const queue = [];
  ws.on('message', (raw, binary) => queue.push(binary ? { type: 'frame', ...captureFrame(raw) } : JSON.parse(raw.toString())));
  return {
    ws, queue, closed: once(ws, 'close'),
    send(value) { ws.send(JSON.stringify(value)); },
    take(type) {
      return until(() => {
        const index = queue.findIndex(message => message.type === type);
        return index >= 0 && queue.splice(index, 1)[0];
      }, 10000);
    },
  };
}

async function app(t, mode) {
  const root = await mkdtemp(join(tmpdir(), 'browser-owner-ws-'));
  const profiles = join(root, 'profiles'), data = join(root, 'data');
  await mkdir(profiles);
  const cfg = loadConfig({ MUSE_DATA_DIR: data, MUSE_LLM_PROVIDER: 'mock' });
  await prepareDirectories(cfg);
  const store = new StateStore(data);
  const installation = new PhoneInstallations(store).provision();
  store.close();
  const owner = randomUUID();
  const child = spawn(process.execPath, ['--import', './test/fixtures/browser-owner-ws-observer.mjs', 'dist/main.js'], {
    env: {
      PATH: process.env.PATH, TMPDIR: profiles, MUSE_TEST_BROWSER_OBSERVER: root, MUSE_DATA_DIR: data,
      MUSE_HOST: '127.0.0.1', MUSE_PORT: '0', MUSE_PAIRING_TOKEN: owner, MUSE_OWNER_ID: 'ws-fixture',
      MUSE_LLM_PROVIDER: 'mock', MUSE_WEATHER_PROVIDER: 'unavailable',
      ...(mode !== 'disabled' ? { MUSE_BROWSER_CHROMIUM_PATH: executable } : {}),
      ...(mode === 'nodes' ? { MUSE_PHONE_NODE_READ_PILOT: '1' } : {}),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', bytes => { logs += String(bytes); });
  child.stderr.on('data', bytes => { logs += String(bytes); });
  const exit = once(child, 'exit');
  const clients = [];
  const close = async () => {
    await rm(join(root, 'hold-capture'), { force: true });
    await rm(join(root, 'hold-phone-status'), { force: true });
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    return exit;
  };
  t.after(async () => {
    for (const ws of clients) ws.terminate();
    await close();
    await rm(root, { recursive: true, force: true });
  });
  const port = await until(() => {
    assert.equal(child.exitCode, null, logs);
    return /"event":"app.ready","host":"127.0.0.1","port":(\d+)/.exec(logs)?.[1];
  }, 20000);
  async function http(path, body, token = owner) {
    const response = await fetch('http://127.0.0.1:' + port + '/v1' + path, {
      method: body === undefined ? 'GET' : 'POST', signal: AbortSignal.timeout(15000),
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, data: await response.json() };
  }
  function socket(path = endpoint, token = owner, extras = {}) {
    const ws = new WebSocket('ws://127.0.0.1:' + port + path, { headers: { ...(token ? { Authorization: 'Bearer ' + token } : {}), ...extras } });
    ws.on('error', () => {});
    clients.push(ws);
    return ws;
  }
  const trace = async () => existsSync(join(root, 'trace')) ? await readFile(join(root, 'trace'), 'utf8') : '';
  const count = async name => (await trace()).split('\n').filter(value => value === name).length;
  const profileNames = async () => (await readdir(profiles)).filter(name => name.startsWith('sonetto-browser-'));
  async function source() {
    const session = (await http('/sessions', { kind: 'side', title: 'fixed browser task' })).data;
    const requestId = randomUUID();
    const submitted = await http(`/sessions/${session.id}/messages`, { requestId, message: 'Prepare an isolated browser task.' });
    assert.equal(submitted.status, 202);
    await until(async () => (await http(`/sessions/${session.id}/messages/${requestId}`)).data.turn?.status === 'completed', 20000);
    const result = await http('/browser-tasks', { sessionId: session.id, sourceTurnId: submitted.data.id, decision: 'open_real' });
    assert.equal(result.status, 201, JSON.stringify(result.data));
    return result.data;
  }
  const taskStatus = async id => (await http('/browser-tasks')).data.tasks.find(task => task.id === id);
  return { root, owner, socket, close, http, count, trace, profileNames, source, taskStatus, installation, logs: () => logs };
}

async function peer(app, path, key, headers) {
  const ws = app.socket(path, key, headers);
  await once(ws, 'open');
  return channel(ws);
}

async function denied(app, path, key, headers, status) {
  const ws = app.socket(path, key, headers);
  const [, response] = await once(ws, 'unexpected-response');
  response.resume();
  assert.equal(response.statusCode, status);
  ws.terminate();
}

function bind(stream, task, overrides = {}) {
  const { id: taskId, sessionId, sourceTurnId, pageId, version } = task;
  stream.send({ type: 'takeover', taskId, sessionId, sourceTurnId, pageId, version, ...overrides });
}

function frameMessage(frame) {
  const { streamId, pageId, frameSequence, viewportGeneration } = frame.meta;
  return { streamId, pageId, frameSequence, viewportGeneration };
}

async function phonePeer(app, modern) {
  const phone = await peer(app, '/phone/ws', app.installation.credential);
  phone.send(modern ? { type: 'hello', proto: 'sonetto-node/1', manifestRevision: 'r1', capabilities: [{ id: 'display.status', revision: 'r1' }] }
    : { type: 'hello', device: { model: 'synthetic device' }, capabilities: ['screen.read'] });
  const accepted = await phone.take('hello_ack');
  if (modern) assert.equal(accepted.nodeId, app.installation.id);
  return phone;
}

test('ordinary H carries the real JPEG and fixed input on one paired foreground lease while the legacy phone reads', {
  skip: !canRun, timeout: 120000,
}, async t => {
  const host = await app(t, 'legacy');
  assert.deepEqual(await host.http('/browser-tasks'), { status: 200, data: { tasks: [], ownerStreamVersion: 1 } });
  const phone = await phonePeer(host, false);
  await denied(host, '/phone/ws', host.owner, undefined, 401);
  await denied(host, '/phone/ws?ignored=1', host.installation.credential, undefined, 401);
  await denied(host, endpoint, null, undefined, 401);
  await denied(host, endpoint, host.installation.credential, undefined, 401);
  await denied(host, endpoint, host.owner, { Host: 'outside.test' }, 403);
  await denied(host, endpoint, host.owner, { Origin: 'https://outside.test' }, 403);
  await denied(host, endpoint + '?anything=1', host.owner, undefined, 400);
  const task = await host.source();
  const start = `/${task.id}`;
  const invalidSource = await peer(host);
  bind(invalidSource, task, { sourceTurnId: randomUUID() });
  assert.equal((await invalidSource.take('error')).code, 'browser_task_not_found');
  await invalidSource.closed;
  const httpLease = await host.http('/browser-tasks' + start + '/acquire', { version: task.version, decision: 'takeover' });
  assert.equal(httpLease.status, 200);
  const competing = await peer(host);
  bind(competing, httpLease.data.task);
  assert.equal((await competing.take('error')).code, 'browser_stale');
  assert.equal(await host.count('capture-command'), 0);
  const { token, grantId, deviceId, pageId } = httpLease.data.control;
  const paused = await host.http('/browser-tasks' + start + '/disconnect', { token, grantId, deviceId, pageId });
  assert.equal(paused.status, 200);

  const first = await peer(host);
  bind(first, paused.data);
  const ready = await first.take('ready'), initial = await first.take('frame');
  assert.equal(ready.pageId, task.pageId);
  assert.ok(!Object.hasOwn(ready, 'token'));
  assert.equal(initial.meta.pageId, task.pageId);
  const initialCount = await host.count('capture-command');
  const other = await peer(host);
  bind(other, { ...task, version: ready.version });
  assert.equal((await other.take('error')).code, 'browser_stale');
  assert.equal((await host.http('/browser-tasks' + start + '/acquire', { version: ready.version, decision: 'takeover' })).status, 409);
  assert.equal((await host.http('/browser-tasks' + start + '/input', { token, grantId, deviceId, pageId, sequence: 1, action: 'complete_demo' })).status, 403);
  await delay(400);
  assert.equal(await host.count('capture-command'), initialCount);
  assert.equal(first.queue.some(value => value.type === 'frame'), false);

  const heldCapture = join(host.root, 'hold-capture');
  await writeFile(heldCapture, 'hold');
  first.send({ type: 'ack', ...frameMessage(initial) });
  await until(async () => (await host.count('capture-held')) === 1);
  first.ws.terminate();
  await first.closed;
  const waiting = await until(async () => {
    const current = await host.taskStatus(task.id);
    return current.status === 'waiting_user' && current;
  });
  assert.equal(waiting.pageId, task.pageId);
  await rm(heldCapture);
  await until(async () => (await host.count('capture-released')) === 1);
  assert.equal(await host.count('capture-command'), initialCount);
  assert.equal((await host.profileNames()).length, 1);

  const slow = await peer(host);
  bind(slow, waiting);
  const slowFrame = await slow.take('frame');
  assert.equal(slowFrame.meta.documentId, initial.meta.documentId);
  const slowCount = await host.count('capture-command');
  assert.deepEqual((await slow.closed).map(value => Buffer.isBuffer(value) ? value.toString() : value), [1008, 'browser_frame_ack_timeout']);
  assert.equal(await host.count('capture-command'), slowCount);
  const resumed = await peer(host);
  bind(resumed, await host.taskStatus(task.id));
  const before = await resumed.take('frame');
  assert.equal(before.meta.documentId, initial.meta.documentId);
  assert.notEqual(before.meta.viewportGeneration, initial.meta.viewportGeneration);
  assert.equal((await host.profileNames()).length, 1);

  const { button } = before.meta;
  const direction = { type: 'input', ...frameMessage(before), sequence: 1, x: (button.left + button.right) / 2, y: (button.top + button.bottom) / 2 };
  resumed.send(direction);
  assert.equal((await resumed.take('error')).code, 'browser_frame_stale');
  assert.equal(await host.count('point-command'), 0);
  resumed.send({ type: 'ack', ...frameMessage(before) });
  resumed.send({ ...direction, pageId: randomUUID() });
  resumed.send({ ...direction, frameSequence: initial.meta.frameSequence, viewportGeneration: initial.meta.viewportGeneration });
  resumed.send(direction);
  assert.equal((await resumed.take('error')).code, 'browser_frame_stale');
  assert.equal((await resumed.take('error')).code, 'browser_frame_stale');
  assert.equal((await resumed.take('input')).verified, true);
  const after = await resumed.take('frame');
  assert.equal(after.meta.documentId, before.meta.documentId);
  assert.equal(after.meta.pageId, before.meta.pageId);
  assert.equal(after.meta.verified, true);
  assert.equal(await host.count('point-command'), 1);
  resumed.send({ type: 'ack', ...frameMessage(after) });
  resumed.send({ ...direction, ...frameMessage(after) });
  assert.equal((await resumed.take('error')).code, 'invalid_browser_input');
  assert.equal(await host.count('point-command'), 1);
  await writeFile(join(host.root, 'before.jpg'), before.jpeg);
  await writeFile(join(host.root, 'after.jpg'), after.jpeg);
  const delta = spawnSync(decoder, ['-metric', 'AE', 'before.jpg', 'after.jpg', 'null:'], { cwd: host.root, encoding: 'utf8' });
  assert.equal(delta.status, 1, delta.stderr);
  assert.ok(Number(delta.stderr) > 0, delta.stderr);
  t.diagnostic(`paired WS true JPEG ${before.meta.width}x${before.meta.height}, decoded ${Number(delta.stderr)} changed pixels`);

  const tool = await readFile(join(host.root, 'fixture-tool-key'), 'utf8');
  const reading = host.http('/phone/execute', { action: 'screen.read' }, tool);
  const command = await phone.take('command');
  assert.equal(command.action, 'screen.read');
  phone.send({ type: 'result', id: command.id, ok: true, data: { fixture: 'phone-only' } });
  assert.deepEqual(await reading, { status: 200, data: { fixture: 'phone-only' } });
  resumed.send({ type: 'hand-back', streamId: after.meta.streamId });
  const returned = await resumed.take('hand_back');
  assert.equal(returned.task.pageId, task.pageId);
  assert.equal(returned.task.verifiedDocumentId, before.meta.documentId);
  assert.equal(returned.task.status, 'running');
  assert.equal((await resumed.closed)[0], 1000);
  assert.ok(!host.logs().includes(host.owner) && !host.logs().includes(tool) && !host.logs().includes(host.installation.credential));
  assert.equal(phone.ws.readyState, WebSocket.OPEN);
  assert.ok(await host.count('upgrade-listeners 1') > 2);
  assert.doesNotMatch(await host.trace(), /upgrade-listeners (?!1\n)\d+/);
  assert.deepEqual(await host.close(), [0, null]);
  assert.equal((await phone.closed)[0], 1001);
  assert.deepEqual(await host.profileNames(), []);
});

test('ordinary H without Chromium opt-in keeps the paired browser list without stream capability', { timeout: 30000 }, async t => {
  const host = await app(t, 'disabled');
  assert.deepEqual(await host.http('/browser-tasks'), { status: 200, data: { tasks: [] } });
  const socket = host.socket();
  assert.equal(await new Promise(resolve => socket.once('close', resolve)), 1006);
  assert.deepEqual(await host.profileNames(), []);
  assert.deepEqual(await host.close(), [0, null]);
});

test('ordinary H keeps D2 reads beside absolute browser expiry and revocation, then closes both transports', {
  skip: !canRun, timeout: 90000,
}, async t => {
  const host = await app(t, 'nodes');
  const phone = await phonePeer(host, true);
  await denied(host, '/phone/ws?ignored=1', host.installation.credential, undefined, 400);
  const task = await host.source();
  const first = await peer(host);
  bind(first, task, { ttlSeconds: 15 });
  const ready = await first.take('ready');
  const firstFrame = await first.take('frame');
  const keepAlive = (async () => {
    let frame = firstFrame, seen = 0;
    while (frame && first.ws.readyState === WebSocket.OPEN) {
      first.send({ type: 'ack', ...frameMessage(frame) });
      seen++;
      frame = await until(() => {
        const index = first.queue.findIndex(message => message.type === 'frame');
        if (index >= 0) return first.queue.splice(index, 1)[0];
        if (first.ws.readyState === WebSocket.CLOSED) return { done: true };
      }, 17000);
      if (frame.done) break;
    }
    return seen;
  })();
  const session = (await host.http('/sessions', { kind: 'side', title: 'device read scope' })).data;
  const blocker = join(host.root, 'hold-phone-status');
  await writeFile(blocker, 'hold');
  const turn = await host.http(`/sessions/${session.id}/messages`, { message: 'test-hold-phone-status' });
  assert.equal(turn.status, 202);
  await until(async () => (await host.count('phone-status-held')) === 1);
  const status = await host.http(`/sessions/${session.id}/turns/${turn.data.id}/phone/status?installationId=${host.installation.id}`);
  assert.equal(status.status, 200);
  assert.equal(status.data.state, 'online');
  await rm(blocker);
  assert.deepEqual((await first.closed).map(value => Buffer.isBuffer(value) ? value.toString() : value), [1008, 'browser_control_invalid']);
  assert.ok(Date.now() >= ready.expiresAt && await keepAlive > 2);
  const expired = await host.taskStatus(task.id);
  assert.equal(expired.status, 'waiting_user');
  assert.equal(expired.pageId, task.pageId);
  const afterExpiry = await peer(host);
  bind(afterExpiry, expired);
  assert.equal((await afterExpiry.take('frame')).meta.documentId, firstFrame.meta.documentId);
  const permission = (await host.http('/permissions')).data.permissions.find(entry => entry.scope === 'site:browser-demo');
  const captures = await host.count('capture-command');
  const revoked = await host.http('/permissions/site:browser-demo', { version: permission.version, decision: 'revoke' });
  assert.equal(revoked.status, 200);
  assert.equal((await afterExpiry.closed)[0], 1008);
  assert.equal(await host.count('capture-command'), captures);
  assert.equal((await host.taskStatus(task.id)).status, 'session_lost');
  await until(async () => (await host.profileNames()).length === 0, 10000);
  assert.equal(phone.ws.readyState, WebSocket.OPEN);

  assert.equal((await host.http('/permissions/site:browser-demo', { version: revoked.data.version, decision: 'grant' })).status, 200);
  const second = await peer(host);
  bind(second, await host.source());
  await second.take('frame');
  assert.ok(await host.count('upgrade-listeners 1') > 2);
  assert.doesNotMatch(await host.trace(), /upgrade-listeners (?!1\n)\d+/);
  assert.deepEqual(await host.close(), [0, null]);
  assert.equal((await second.closed)[0], 1001);
  assert.equal((await phone.closed)[0], 1001);
  assert.deepEqual(await host.profileNames(), []);
});
