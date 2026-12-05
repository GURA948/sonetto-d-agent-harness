import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import WebSocket from 'ws';
import { defaultChromiumPath } from '../dist/browser/cdp-chromium.js';
import { BROWSER_VERIFY_COMMAND } from '../dist/browser/ordinary-browser-model.js';
import { PhoneInstallations } from '../dist/phone-installations.js';
import { StateStore } from '../dist/state.js';
import { until } from './helpers.mjs';

const chrome = process.env.MUSE_TEST_CHROMIUM_PATH ?? defaultChromiumPath();
const compare = process.env.MUSE_TEST_IMAGE_COMPARE ?? 'compare';
const canRun = process.platform === 'linux' && existsSync(chrome) && spawnSync(compare, ['-version'], { stdio: 'ignore' }).status === 0;
const observer = './test/fixtures/browser-model-verification-observer.mjs';
const callId = 'call_d1_browser_verify';

function messageText(message) {
  return typeof message?.content === 'string' ? message.content : message?.content?.map(block => block.text).join('') ?? '';
}

function isOriginalUser(message) {
  return message.role === 'user' && !messageText(message).startsWith('Current runtime context.');
}

async function fixture(t, { timeout = 30_000, chromium = true, beforeBrowserTool } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'browser-model-resume-'));
  const profiles = join(root, 'profiles');
  await mkdir(profiles);
  const owner = randomUUID();
  const requests = [], children = new Set(), clients = [];
  const model = createServer(async (req, res) => {
    if (req.url !== '/v1/chat/completions' || req.method !== 'POST') return res.writeHead(404).end();
    const input = JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString());
    requests.push(input);
    const lastUser = input.messages.findLastIndex(isOriginalUser);
    const userText = messageText(input.messages[lastUser]);
    const result = input.messages.slice(lastUser + 1).findLast(row => row.role === 'tool');
    const fixtureAction = userText === BROWSER_VERIFY_COMMAND || userText === 'model tool without explicit authorization';
    const duplicate = result && messageText(result).includes('browser_verification_cancelled');
    const tool = fixtureAction && (!result || duplicate);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const emit = (delta, finish_reason = null) => res.write(`data: ${JSON.stringify({ id: 'd1-fixture', object: 'chat.completion.chunk',
      created: 1, model: input.model, choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
    if (tool) {
      await beforeBrowserTool;
      emit({ role: 'assistant', tool_calls: [{ index: 0, id: duplicate ? `${callId}_duplicate` : callId, type: 'function', function: { name: 'muse_browser', arguments: '{"action":"verify"}' } }] });
      emit({}, 'tool_calls');
    } else {
      const outcome = result ? (messageText(result).includes('"clicks":1') ? 'Same model turn observed one confirmation.' : 'No browser verification result.') : 'Ordinary fixture reply.';
      emit({ role: 'assistant', content: outcome });
      emit({}, 'stop');
    }
    res.end('data: [DONE]\n\n');
  });
  await new Promise(resolve => model.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await rm(join(root, 'hold-owner-return'), { force: true });
    for (const client of clients) client.terminate();
    for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    await Promise.all([...children].map(child => child.closed));
    model.closeAllConnections();
    await new Promise(resolve => model.close(resolve));
    await rm(root, { recursive: true, force: true });
  });

  async function start(pairingToken = owner) {
    const child = spawn(process.execPath, ['--import', observer, 'dist/main.js'], { stdio: ['ignore', 'pipe', 'pipe'], env: {
      PATH: process.env.PATH, TMPDIR: profiles, MUSE_TEST_BROWSER_MODEL_OBSERVER: root, MUSE_DATA_DIR: join(root, 'data'),
      MUSE_HOST: '127.0.0.1', MUSE_PORT: '0', MUSE_PAIRING_TOKEN: pairingToken, MUSE_OWNER_ID: 'd1-fixture',
      MUSE_LLM_PROVIDER: 'auto', MUSE_LLM_API_KEY: 'synthetic-loopback-model-key', MUSE_LLM_MODEL: 'deepseek-v4.1-flash',
      MUSE_LLM_BASE_URL: `http://127.0.0.1:${model.address().port}`, MUSE_WEATHER_PROVIDER: 'unavailable', MUSE_TURN_TIMEOUT_MS: String(timeout),
      ...(chromium ? { MUSE_BROWSER_CHROMIUM_PATH: chrome } : {}),
    } });
    child.closed = once(child, 'exit');
    children.add(child);
    let logs = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', bytes => { logs += bytes.toString(); });
    const port = await until(() => {
      assert.equal(child.exitCode, null, logs);
      return /"event":"app.ready","host":"127.0.0.1","port":(\d+)/.exec(logs)?.[1];
    }, 20_000);
    return {
      async close() { child.kill('SIGTERM'); assert.deepEqual(await child.closed, [0, null], logs); },
      async http(path, body, token = pairingToken, headers = {}) {
        const res = await fetch(`http://127.0.0.1:${port}/v1${path}`, { method: body === undefined ? 'GET' : 'POST',
          headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
          body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(15_000) });
        return { status: res.status, data: await res.json() };
      },
      socket(token = pairingToken) {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/browser-control/ws`, { headers: { Authorization: `Bearer ${token}` } });
        ws.on('error', () => {});
        clients.push(ws);
        return ws;
      },
    };
  }

  const events = async () => existsSync(join(root, 'trace')) ? (await readFile(join(root, 'trace'), 'utf8')).split('\n').filter(Boolean).map(JSON.parse) : [];
  const profileNames = async () => (await readdir(profiles)).filter(name => name.startsWith('sonetto-browser-'));
  return { root, start, requests, events, profileNames };
}

async function send(host, message = BROWSER_VERIFY_COMMAND, auth) {
  const session = (await host.http('/sessions', { kind: 'main' })).data;
  assert.ok(session.id);
  const requestId = randomUUID();
  const response = await host.http(`/sessions/${session.id}/messages`, { message, requestId }, auth);
  assert.equal(response.status, 202, JSON.stringify(response.data));
  const task = async () => (await host.http('/browser-tasks')).data.tasks.find(row => row.sourceTurnId === response.data.id);
  const turn = async (service = host) => (await service.http(`/sessions/${session.id}/messages/${requestId}`)).data.turn;
  return { sessionId: session.id, turnId: response.data.id, task, turn };
}

async function control(host, task) {
  const queue = [], socket = host.socket(), closed = once(socket, 'close');
  socket.on('message', (raw, binary) => {
    if (!binary) return queue.push(JSON.parse(raw));
    assert.equal(raw[0], 1);
    const length = raw.readUInt16BE(1);
    queue.push({ type: 'frame', metadata: JSON.parse(raw.subarray(3, 3 + length)), jpeg: raw.subarray(3 + length) });
  });
  await once(socket, 'open');
  const send = value => socket.send(JSON.stringify(value));
  const receive = type => until(() => {
    const i = queue.findIndex(row => row.type === type);
    return i === -1 ? undefined : queue.splice(i, 1)[0];
  }, 8000);
  const { id: taskId, sessionId, sourceTurnId, pageId, version } = task;
  send({ type: 'takeover', taskId, sessionId, sourceTurnId, pageId, version });
  const ready = await receive('ready');
  const before = await receive('frame');
  return { socket, closed, send, receive, ready, before };
}

function frameRef(frame) {
  const { streamId, pageId, frameSequence, viewportGeneration } = frame.metadata;
  return { streamId, pageId, frameSequence, viewportGeneration };
}

async function click(peer) {
  const reference = frameRef(peer.before);
  const { left, right, top, bottom } = peer.before.metadata.button;
  peer.send({ type: 'ack', ...reference });
  peer.send({ type: 'input', ...reference, sequence: 1, x: (left + right) / 2, y: (top + bottom) / 2 });
  assert.equal((await peer.receive('input')).verified, true);
  return until(async () => {
    const frame = await peer.receive('frame');
    if (!frame.metadata.verified) peer.send({ type: 'ack', ...frameRef(frame) });
    return frame.metadata.verified && frame;
  }, 8000);
}

const preferred = { skip: !canRun, timeout: 90_000 };

test('ordinary paired model run resumes its single native tool on a fresh read of the same returned Chromium page', preferred, async t => {
  const toolGate = Promise.withResolvers();
  t.after(toolGate.resolve);
  const f = await fixture(t, { beforeBrowserTool: toolGate.promise }), host = await f.start();
  const other = (await host.http('/sessions', { kind: 'side' })).data;
  const run = await send(host);
  await until(() => f.requests.length === 1);
  const empty = { version: 1, pending: null };
  const initial = await sync(host, run.sessionId);
  const legacy = await sync(host, run.sessionId, { optedIn: false });
  assert.equal(initial.status, 200);
  assert.deepEqual(initial.data.browserHandoff, empty);
  assert.equal(initial.data.session.turns.find(turn => turn.id === run.turnId).status, 'running');
  assert.equal('browserHandoff' in legacy.data, false);
  toolGate.resolve();
  const task = await until(async () => {
    const task = await run.task();
    if (!task && (await run.turn()).status === 'completed') {
      assert.fail(JSON.stringify({ messages: f.requests[0]?.messages.filter(row => row.role === 'user'), turn: await run.turn() }));
    }
    return task?.status === 'waiting_user' && task;
  }, 20_000);
  assert.equal(task.sessionId, run.sessionId);
  assert.equal(task.sourceTurnId, run.turnId);
  assert.equal(task.synthetic, false);
  const published = (await sync(host, run.sessionId, { previous: initial.data })).data;
  const marker = { sourceTurnId: run.turnId, taskId: task.id, version: task.version };
  assert.deepEqual(published.browserHandoff, { version: 1, pending: marker });
  assert.deepEqual([published.cursor, published.reset, published.changes], [initial.data.cursor, false, []]);
  assert.notEqual(published.snapshotToken, initial.data.snapshotToken);
  assert.deepEqual(published.session, initial.data.session);
  const unchanged = (await sync(host, run.sessionId, { previous: published })).data;
  assert.deepEqual(Object.keys(unchanged).sort(), ['cursor', 'snapshotToken', 'syncedAt', 'unchanged']);
  assert.equal(unchanged.unchanged, true);
  assert.equal((await sync(host, run.sessionId, { previous: legacy.data, optedIn: false })).data.unchanged, true);
  assert.equal('browserHandoff' in (await sync(host, run.sessionId, { scoped: false })).data, false);
  assert.deepEqual((await sync(host, other.id)).data.browserHandoff, empty);
  assert.equal('browserHandoff' in (await sync(host, run.sessionId, { token: null })).data, false);
  const mismatched = await sync(host, run.sessionId, { token: randomUUID() });
  assert.equal(mismatched.status, 401);
  assert.equal('browserHandoff' in mismatched.data, false);
  const store = new StateStore(join(f.root, 'data'));
  let installation;
  try { installation = new PhoneInstallations(store).provision(); }
  finally { store.close(); }
  const installed = await sync(host, run.sessionId, { token: installation.credential });
  assert.equal(installed.status, 200);
  assert.equal('browserHandoff' in installed.data, false);
  assert.equal(f.requests.length, 1);
  assert.deepEqual(f.requests[0].tools.find(tool => tool.function.name === 'muse_browser').function.parameters.properties.action.enum, ['list', 'demo', 'verify']);
  assert.deepEqual((await f.events()).filter(x => x.type === 'model-run'), [
    { type: 'model-run', sessionId: run.sessionId, runtimeId: run.sessionId, turnId: run.turnId },
  ]);
  const wrong = host.socket(randomUUID());
  const [, forbidden] = await once(wrong, 'unexpected-response');
  assert.equal(forbidden.statusCode, 401);
  forbidden.resume();
  wrong.terminate();
  assert.equal((await host.http('/browser-tasks', { decision: 'open_real', sessionId: run.sessionId, sourceTurnId: run.turnId })).status, 409);
  const peer = await control(host, task);
  const withdrawn = (await sync(host, run.sessionId, { previous: published })).data;
  assert.deepEqual(withdrawn.browserHandoff, empty);
  assert.deepEqual([withdrawn.cursor, withdrawn.reset, withdrawn.changes], [published.cursor, false, []]);
  assert.notEqual(withdrawn.snapshotToken, published.snapshotToken);
  assert.equal(peer.before.metadata.pageId, task.pageId);
  const second = await click(peer);
  assert.equal(second.metadata.documentId, peer.before.metadata.documentId);
  assert.equal(second.metadata.pageId, task.pageId);
  assert.equal(f.requests.length, 1);
  assert.equal((await run.turn()).status, 'running');
  const during = (await f.events()).filter(x => x.type === 'cdp-read');
  assert.deepEqual(during.map(x => x.phase), ['agent-initial']);
  await Promise.all([writeFile(join(f.root, 'before.jpg'), peer.before.jpeg), writeFile(join(f.root, 'after.jpg'), second.jpeg)]);
  const changed = spawnSync(compare, ['-metric', 'AE', join(f.root, 'before.jpg'), join(f.root, 'after.jpg'), 'null:'], { encoding: 'utf8' });
  assert.equal(changed.status, 1, changed.stderr);
  assert.ok(Number.parseInt(changed.stderr, 10) > 0, changed.stderr);
  t.diagnostic(`actual JPEG changed pixels: ${Number.parseInt(changed.stderr, 10)}`);
  peer.socket.terminate();
  await peer.closed;
  const parked = await waiting(run);
  assert.deepEqual([parked.id, parked.pageId, parked.verified], [task.id, task.pageId, false]);
  const reopened = (await sync(host, run.sessionId, { previous: withdrawn })).data;
  assert.deepEqual(reopened.browserHandoff, { version: 1, pending: { ...marker, version: parked.version } });
  assert.notEqual(parked.version, task.version);
  assert.equal(reopened.cursor, withdrawn.cursor);
  assert.equal((await run.turn()).status, 'running');
  assert.equal(f.requests.length, 1);
  assert.deepEqual((await f.events()).filter(event => event.type === 'cdp-read').map(event => event.phase), ['agent-initial']);
  const resumed = await control(host, parked);
  assert.notEqual(resumed.ready.streamId, peer.ready.streamId);
  assert.equal(resumed.before.metadata.documentId, second.metadata.documentId);
  assert.equal(resumed.before.metadata.verified, true);
  resumed.send({ type: 'ack', ...frameRef(resumed.before) });
  resumed.send({ type: 'hand-back', streamId: resumed.ready.streamId });
  const returned = (await resumed.receive('hand_back')).task;
  assert.deepEqual([returned.id, returned.status, returned.pageId, returned.verifiedDocumentId], [task.id, 'running', task.pageId, second.metadata.documentId]);
  assert.equal((await resumed.closed)[0], 1000);
  const completed = await until(async () => { const turn = await run.turn(); return turn.status !== 'running' && turn; }, 10_000);
  assert.equal(completed.id, run.turnId);
  assert.equal(completed.status, 'completed', JSON.stringify(completed));
  assert.equal(completed.reply, 'Same model turn observed one confirmation.');
  assert.deepEqual((await sync(host, run.sessionId, { previous: reopened })).data.browserHandoff, empty);
  assert.equal(f.requests.length, 2);
  const messages = f.requests[1].messages;
  assert.deepEqual(messages.filter(isOriginalUser).map(messageText), [BROWSER_VERIFY_COMMAND]);
  assert.equal(messages.find(row => row.role === 'assistant' && row.tool_calls).tool_calls[0].id, callId);
  const result = messages.find(row => row.role === 'tool');
  assert.equal(result.tool_call_id, callId);
  assert.deepEqual(JSON.parse(result.content), { verified: true, clicks: 1, message: '已在交还后的同一页面核验一次确认。' });
  const start = await f.events();
  assert.deepEqual(start.filter(event => event.type === 'resume-commit'), [
    { type: 'resume-commit', status: 'running', version: returned.version, documentId: second.metadata.documentId },
  ]);
  const results = start.filter(event => event.type === 'cdp-result');
  assert.deepEqual(results.map(event => [event.phase, event.taskId, event.pageId, event.documentId, event.clicks]), [
    ['agent-initial', task.id, task.pageId, second.metadata.documentId, 0],
    ['owner-return', task.id, task.pageId, second.metadata.documentId, 1],
    ['agent-returned', task.id, task.pageId, second.metadata.documentId, 1],
  ]);
  assert.equal(results[0].epoch, results[2].epoch);
  assert.ok(results[2].controlEpoch > results[0].controlEpoch);
  assert.equal(start.filter(event => event.type === 'owner-click').length, 1);
  assert.equal(start.filter(event => event.type === 'model-run').length, 1);
  assert.equal((await f.profileNames()).length, 1);
  await host.close();
  assert.deepEqual(await f.profileNames(), []);
});

async function settled(run) {
  return until(async () => {
    const turn = await run.turn();
    return !['running', 'queued'].includes(turn.status) && turn;
  }, 15_000);
}

async function waiting(run) {
  return until(async () => {
    const task = await run.task();
    return task?.status === 'waiting_user' && task;
  }, 15_000);
}

async function sync(host, sessionId, { previous, optedIn = true, scoped = true, token } = {}) {
  const query = new URLSearchParams({ sessionId });
  if (scoped) query.set('limit', '100');
  if (optedIn) query.set('browserHandoff', '1');
  if (previous) query.set('cursor', previous.cursor);
  return host.http(`/sync?${query}`, undefined, token, { 'x-sonetto-sync': previous?.snapshotToken ?? '1' });
}

async function assertNoAgentReturn(f) {
  assert.equal((await f.events()).filter(x => x.type === 'cdp-read' && x.phase === 'agent-returned').length, 0);
  await until(async () => !(await f.profileNames()).length, 8000);
}

test('ordinary model browser requires the original explicit paired message and stays absent without Chromium opt-in', { timeout: 60_000 }, async t => {
  const f = await fixture(t), host = await f.start();
  const unpaired = await send(host, BROWSER_VERIFY_COMMAND, null);
  assert.equal((await settled(unpaired)).reply, 'No browser verification result.');
  const implicit = await send(host, 'model tool without explicit authorization');
  assert.equal((await settled(implicit)).reply, 'No browser verification result.');
  assert.deepEqual((await host.http('/browser-tasks')).data.tasks, []);
  assert.equal((await f.events()).filter(x => x.type === 'cdp-read').length, 0);
  assert.ok(f.requests.some(request => request.messages.some(message => message.role === 'tool' && /explicit_browser_request_required/.test(messageText(message)))));
  await host.close();

  const disabled = await fixture(t, { chromium: false }), basic = await disabled.start();
  const inactive = await send(basic);
  await settled(inactive);
  assert.deepEqual((await basic.http('/browser-tasks')).data, { tasks: [] });
  assert.equal('browserHandoff' in (await sync(basic, inactive.sessionId)).data, false);
  const tool = disabled.requests[0].tools.find(entry => entry.function.name === 'muse_browser').function;
  assert.deepEqual(tool.parameters.properties.action.enum, ['list', 'demo']);
});

test('revoking the original browser permission during the owner lease stops the original model before any resumed read', preferred, async t => {
  const f = await fixture(t), host = await f.start();
  const run = await send(host), task = await waiting(run), peer = await control(host, task);
  const permission = (await host.http('/permissions')).data.permissions.find(row => row.scope === 'site:browser-demo');
  assert.equal((await host.http('/permissions/site:browser-demo', { version: permission.version, decision: 'revoke' })).status, 200);
  await peer.closed;
  const turn = await settled(run);
  assert.equal(turn.status, 'interrupted');
  assert.ok(['cancelled', 'session_lost'].includes((await run.task()).status));
  assert.equal((await run.task()).verified, false);
  await assertNoAgentReturn(f);
});

test('ordinary paired browser discovery withdraws a waiting task on permission revocation', preferred, async t => {
  const f = await fixture(t), host = await f.start();
  const run = await send(host), task = await waiting(run);
  const initial = (await sync(host, run.sessionId)).data;
  assert.equal(initial.browserHandoff.pending.taskId, task.id);
  const permission = (await host.http('/permissions')).data.permissions.find(row => row.scope === 'site:browser-demo');
  assert.equal((await host.http('/permissions/site:browser-demo', { version: permission.version, decision: 'revoke' })).status, 200);
  const retired = (await sync(host, run.sessionId, { previous: initial })).data;
  assert.deepEqual(retired.browserHandoff, { version: 1, pending: null });
  assert.notEqual(retired.snapshotToken, initial.snapshotToken);
  assert.equal((await settled(run)).status, 'interrupted');
  assert.ok(['cancelled', 'session_lost'].includes((await run.task()).status));
  await assertNoAgentReturn(f);
});

test('cancelling the original model turn during a real owner return discards the late observation', preferred, async t => {
  const f = await fixture(t), host = await f.start();
  const run = await send(host), task = await waiting(run), peer = await control(host, task);
  const frame = await click(peer);
  const hold = join(f.root, 'hold-owner-return');
  await writeFile(hold, 'hold already-sent real owner DOM observation');
  peer.send({ type: 'hand-back', streamId: frame.metadata.streamId });
  await until(async () => (await f.events()).some(event => event.type === 'owner-return-held'));
  assert.equal((await run.task()).status, 'rechecking');
  assert.equal((await host.http(`/turns/${run.turnId}/cancel`, {})).status, 200);
  await rm(hold);
  await peer.closed;
  await until(async () => (await f.events()).some(event => event.type === 'owner-return-released'));
  assert.equal((await settled(run)).status, 'cancelled');
  assert.equal((await run.task()).verified, false);
  assert.equal(f.requests.length, 1);
  await assertNoAgentReturn(f);
});

test('owner cancellation and the ordinary turn budget each retire one pending browser without replay', preferred, async t => {
  const f = await fixture(t, { timeout: 10_000 }), host = await f.start();
  const denied = await send(host), task = await waiting(denied);
  const beforeCancel = (await sync(host, denied.sessionId)).data;
  assert.equal(beforeCancel.browserHandoff.pending.taskId, task.id);
  assert.equal((await host.http(`/browser-tasks/${task.id}/cancel`, { version: task.version, decision: 'cancel' })).status, 200);
  assert.deepEqual((await sync(host, denied.sessionId, { previous: beforeCancel })).data.browserHandoff, { version: 1, pending: null });
  assert.equal((await settled(denied)).reply, 'No browser verification result.');
  assert.equal((await denied.task()).status, 'cancelled');
  assert.equal((await host.http('/browser-tasks')).data.tasks.length, 1);
  assert.ok(f.requests.some(request => request.messages.some(message => message.role === 'tool' && /browser_call_already_used/.test(messageText(message)))));
  await assertNoAgentReturn(f);

  const expired = await send(host);
  await waiting(expired);
  assert.equal((await settled(expired)).reply, 'No browser verification result.');
  assert.equal((await expired.task()).status, 'cancelled');
  assert.ok(f.requests.some(request => request.messages.some(message => message.role === 'tool' && /browser_wait_expired/.test(messageText(message)))));
  assert.equal((await settled(await send(host, 'plain request after browser timeout'))).reply, 'Ordinary fixture reply.');
  await assertNoAgentReturn(f);
});

test('ordinary H restart makes an unreturned browser task unavailable without restarting its model turn', preferred, async t => {
  const owner = randomUUID(), f = await fixture(t), first = await f.start(owner);
  const run = await send(first), task = await waiting(run);
  const beforeRestart = (await sync(first, run.sessionId)).data;
  assert.equal(beforeRestart.browserHandoff.pending.taskId, task.id);
  const peer = await control(first, task);
  await first.close();
  await peer.closed;
  assert.deepEqual(await f.profileNames(), []);
  const next = await f.start(randomUUID());
  assert.equal((await sync(next, run.sessionId, { token: owner, previous: beforeRestart })).status, 401);
  assert.equal((await run.turn(next)).status, 'interrupted');
  const recovered = (await next.http('/browser-tasks')).data.tasks.find(row => row.id === task.id);
  assert.deepEqual([recovered.status, recovered.sessionValid, recovered.verified], ['session_lost', false, false]);
  assert.deepEqual((await sync(next, run.sessionId)).data.browserHandoff, { version: 1, pending: null });
  assert.equal(f.requests.length, 1);
  assert.equal((await f.events()).filter(x => x.type === 'model-run').length, 1);
  await assertNoAgentReturn(f);
});
