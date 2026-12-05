// Managed project-bound stdio gate: an exclusive copied runtime fixture (server.mjs + app-server
// sources + existing native-catalog.mjs), a fixed sibling bundle built into that fixture, a separate
// profile directory for binding JSON, and a real loopback stub HTTP for H (never the real H).
// Covers conversation lifecycle, workspace binding, v4/command sendText + H POST ack, lost-receipt
// v4/commands/query read-back by the same id, unknown/queryUnavailable, the model-selection CAS,
// and fixed failures.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createRequire,stripTypeScriptTypes } from 'node:module';
import { promisify } from 'node:util';
import { createServer } from 'node:http';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { confirmInstalledPairing, installedBindingRevision, resolveInstalledGateway } from './installed-gateway.mjs';
import { stageInstalledGateway, stageAppServer } from './stage-app-server.mjs';

const repo = import.meta.dirname;
const CHECKOUT = process.env.SONETTO_V4_CHECKOUT
  ?? 'D:/MovedData/codex-worktrees/vertin-b1-native-20261128';
const dir = mkdtempSync(join(tmpdir(), 'pb-stdio-'));
const workspace = join(dir, 'workspace');
const otherWorkspace = join(dir, 'other-workspace');
const profile = join(dir, 'profile');
mkdirSync(workspace);
mkdirSync(otherWorkspace);
mkdirSync(profile);
const sentinel = join(dir, 'legacy-state-sentinel.json');
const BASE_ENV = {
  HOME: join(dir, 'home'), USERPROFILE: join(dir, 'home'),
  ZCODE_HOME: join(dir, 'zcode-home'), ZCODE_DATA_BASE_DIR: join(dir, 'data'),
  ZCODE_SESSION_DB_PATH: join(dir, 'prepare-storage.db'),
  SONETTO_APP_SERVER_STATE: sentinel, SONETTO_APP_SERVER_TRACE: '0',
  SONETTO_PROJECT_DEBUG: '1', SONETTO_FUSED_STDIO: '1',
};

// Standard runtime is staged by the shared helper, never copied by hand per test.
const stageRuntime = async (name) => {
  const app = join(mkdtempSync(join(tmpdir(), 'pb-runtime-')), name);
  await stageAppServer({ source: repo, destination: app, checkout: CHECKOUT });
  return { app };
};
const runtime = await stageRuntime('app-server');
assert.deepEqual(readdirSync(runtime.app).sort(), ['managed-closures.mjs', 'native-catalog.mjs',
  'project-bound-stdio.mjs', 'project-gateway.bundle.mjs', 'project-topic-bridge.mjs', 'server.mjs',
  'template-create.json', 'template-frame.json']);
const noBundleRuntime = { app: join(mkdtempSync(join(tmpdir(), 'pb-runtime-')), 'app-server') };
cpSync(runtime.app, noBundleRuntime.app, { recursive: true });
unlinkSync(join(noBundleRuntime.app, 'project-gateway.bundle.mjs'));
const brokenBundleRuntime = { app: join(mkdtempSync(join(tmpdir(), 'pb-runtime-')), 'app-server') };
cpSync(runtime.app, brokenBundleRuntime.app, { recursive: true });
writeFileSync(join(brokenBundleRuntime.app, 'project-gateway.bundle.mjs'), 'export const broken = true;\n');

// Valid 1x1 RGBA PNG (filter 0, pixel 11 22 33 ff); IHDR, IDAT and IEND CRCs verified.
const fixturePng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mMQVDL+DwACFAFm277MbwAAAABJRU5ErkJggg==', 'base64');
const session = randomUUID();
const turn = { id: randomUUID(), position: 1, createdAt: 1, updatedAt: 2, message: 'hello', reply: 'ok',
  assistant: 'Vertin', status: 'completed', requestId: null, final: 'ok', owned: 1, activity: [] };
const workbench = { session, project: 'stub project', role: 'Vertin', turns: [turn],
  pendingInteractions: [], plans: [] };
const workspaceRef = (path = workspace) => ({ workspacePath: path, workspaceKey: 'stub-workspace-key' });
const subscribeParams = (topic, path = workspace) => ({ topic, connectionId: 'conn-stub',
  clientMode: 'desktop-continuous', workspace: workspaceRef(path) });
const sendTextEnvelope = (commandId, text, overrides = {}) => ({ workspace: workspaceRef(),
  commandId, clientId: 'stub-client', sessionId: 'sess_' + session, type: 'sendText',
  payload: { text, mode: 'build', planEnabled: false }, issuedAt: Date.now(), ...overrides });
const commandEnvelope = (commandId, type, payload) => ({
  ...sendTextEnvelope(commandId, ''), type, payload,
});

async function startStub(options = {}) {
  const posts = [];
  const gets = [];
  const messages = new Map();
  const lose = new Set();
  const failGet = new Set();
  const counters = { requests: 0, workbenchGets: 0, childWorkbenchGets: 0, sessionsGets: 0 };
  const childWorkbenchGetsById = new Map();
  const originals = { rows: new Map(), gets: 0 };
  const model = options.model ?? { version: '1', choice: null };
  const editReceipts = new Map();
  const modelPosts = [];
  const modelFailures = [];
  const approvals = { rows: options.approvals ?? [], summaries: [], malformed: false, unavailable: false, lists: [], reads: [],
    details: new Map(), replies: new Map() };
  const team = { snapshot: undefined, details: [], reads: 0 };
  const decisions = [];
  const approvalPosts = [];
  const cancels = [];
  const turnActions = [];
  const turnFeedback = new Map();
  const planSettled = { value: false };
  const sessionsMode = { error: false, hideBound: false, row: options.sessionRow ?? {} };
  const foreignSession = randomUUID();
  const server = createServer((request, response) => {
    counters.requests++;
    const url = new URL(request.url, 'http://127.0.0.1');
    const send = (status, body) => { response.writeHead(status, { 'content-type': 'application/json' }); response.end(JSON.stringify(body)); };
    if (request.method === 'POST' && url.pathname === `/v1/sessions/${session}/messages`) {
      let body = '';
      request.on('data', (chunk) => { body += chunk; });
      request.on('end', () => {
        const payload = JSON.parse(body);
        posts.push(payload);
        if (options.rejectImages && payload.images?.length) return send(415, { error: 'image_corrupt' });
        const created = { id: randomUUID(), sessionId: session, position: posts.length + 1, createdAt: Date.now(), updatedAt: Date.now(),
          message: payload.message, reply: null, assistant: 'Vertin', status: 'running',
          requestId: payload.requestId, owned: 1, activity: [] };
        messages.set(payload.requestId, created);
        if (lose.has(payload.requestId)) return request.socket.destroy();
        send(202, created);
      });
      return;
    }
    const prefix = `/v1/sessions/${session}/messages/`;
    if (request.method === 'GET' && url.pathname.startsWith(prefix)) {
      const commandId = decodeURIComponent(url.pathname.slice(prefix.length));
      gets.push(commandId);
      if (failGet.has(commandId)) return send(500, { error: 'query_failed' });
      return send(200, { requestId: commandId, turn: messages.get(commandId) ?? null, managedEdit: editReceipts.get(commandId) });
    }
    const attachmentPrefix = `/v1/sessions/${session}/attachments/`;
    if (request.method === 'GET' && url.pathname.startsWith(attachmentPrefix)) {
      originals.gets += 1;
      const ref = decodeURIComponent(url.pathname.slice(attachmentPrefix.length));
      const row = originals.rows.get(ref);
      if (!row) return send(404, { error: 'attachment_not_in_session' });
      response.on('error', () => {}); // an oversized declared length may be cut before the body is read
      response.writeHead(200, { 'content-type': row.mediaType,
        'content-length': String(row.contentLength ?? row.bytes.length) });
      response.end(row.bytes); return;
    }
    if (url.pathname === '/v1/sessions') {
      counters.sessionsGets += 1;
      if (options.owner && request.headers.authorization!=='Bearer '+options.owner) return send(401,{error:'pairing_required'});
      if (sessionsMode.error) return send(500, { error: 'sessions_failed' });
      return send(200, { ...(url.searchParams.has("directory") ? {directoryVersion:1,nextCursor:null}:{}), sessions: [
        ...(sessionsMode.hideBound ? [] : [{ id: session, createdAt: 111, hasHistory: 1, kind: 'main',
          title: 'H authority title', ...sessionsMode.row }]),
        { id: foreignSession, createdAt: 222, hasHistory: 0, kind: 'side', title: 'other-session-title' },
      ] });
    }
    if (url.pathname === '/v1/models') return send(200, { data: [
      { id: 'stub-model', owned_by: 'sonetto', provider: 'sonetto', reasoning_levels: ['high'], default_reasoning_level: 'high' },
      { id: 'stub-model-alt', owned_by: 'sonetto', provider: 'sonetto', reasoning_levels: ['high'], default_reasoning_level: 'high' },
    ] });
    if (url.pathname === '/v1/approvals') {
      approvals.lists.push(Object.fromEntries(url.searchParams));
      if (approvals.unavailable) return send(503, { error: 'unavailable' });
      return send(200, approvals.malformed ? {} : { approvals: approvals.rows });
    }
    if (request.method === 'GET' && url.pathname.startsWith('/v1/approvals/')) {
      const id = decodeURIComponent(url.pathname.slice('/v1/approvals/'.length));
      const scope = Object.fromEntries(url.searchParams);
      approvals.reads.push({ id, ...scope });
      const detail = approvals.details.get(id) ?? approvals.rows.find(row => row.id === id);
      return detail ? send(200, { approval: detail }) : send(404, { error: 'approval_not_found' });
    }
    if (request.method === 'POST' && url.pathname.endsWith('/plan/decision')) {
      let body = '';
      request.on('data', (chunk) => { body += chunk; });
      request.on('end', () => {
        const payload = JSON.parse(body);
        decisions.push(payload);
        if (planSettled.value) return send(409, { error: 'plan_not_pending' });
        planSettled.value = true;
        send(200, { plan: { ...options.plans[0], status: 'approved', decision: payload.decision } });
      });
      return;
    }
    if (request.method === 'POST' && url.pathname.startsWith('/v1/approvals/')) {
      const approvalId = url.pathname.slice('/v1/approvals/'.length);
      let body = '';
      request.on('data', (chunk) => { body += chunk; });
      request.on('end', () => {
        const input = JSON.parse(body);
        approvalPosts.push({ id: approvalId, body: input });
        if (approvalId === 'preview-approval') return send(409, { error: 'approval_preview_unavailable' });
        if (approvalId === 'stale-approval') return send(409, { error: 'approval_stale' });
        const reply = approvals.replies.get(approvalId);
        if (reply?.detail) approvals.details.set(approvalId, reply.detail);
        if (reply?.remove) approvals.rows = approvals.rows.filter(row => row.id !== approvalId);
        if (reply?.lost) return request.socket.destroy();
        if (reply?.error) return send(reply.status, { error: reply.error });
        send(200, reply?.body ?? { id: approvalId, sessionId: input.sessionId, version: input.version,
          status: input.decision === 'approve' ? 'approved' : 'denied' });
      });
      return;
    }
    if (request.method === 'POST' && url.pathname.startsWith('/v1/turns/') && url.pathname.endsWith('/cancel')) {
      const target = decodeURIComponent(url.pathname.slice('/v1/turns/'.length, -'/cancel'.length));
      cancels.push(target);
      return send(200, options.cancelReceipt ?? { id: target, sessionId: session, status: 'cancelled' });
    }
    const turnAction = /^\/v1\/turns\/([0-9a-f-]{36})\/(retry|feedback|rerun-edited)$/.exec(url.pathname);
    if (request.method === 'POST' && turnAction) {
      let body = '';
      request.on('data', chunk => { body += chunk; });
      request.on('end', () => {
        const [, source, operation] = turnAction;
        const input = JSON.parse(body);
        turnActions.push({ source, operation, input });
        if (input.sessionId !== session || !options.turns?.some(row => row.id === source))
          return send(404, { error: 'workbench_turn_not_found' });
        if (operation === 'feedback') {
          turnFeedback.set(source, input.feedback);
          return send(200, { turnId: source, feedback: input.feedback });
        }
        const retried = { id: randomUUID(), sessionId: session, requestId: input.requestId };
        messages.set(input.requestId, retried);
        if (operation === 'rerun-edited') editReceipts.set(input.requestId,{source,intent:input.managed.intent});
        if (lose.has(input.requestId)) return request.socket.destroy();
        return send(202, { sessionId: session, requestId: input.requestId, turnId: retried.id, replayed: false, filesRewound:false, managedEdit:editReceipts.get(input.requestId) });
      });
      return;
    }
    if (request.method === 'POST' && url.pathname === `/v1/sessions/${session}/workbench/model`) {
      let body = '';
      request.on('data', (chunk) => { body += chunk; });
      request.on('end', () => {
        const payload = JSON.parse(body);
        modelPosts.push(payload);
        const failure = modelFailures.shift();
        if (failure?.receipt === 'same-version') return send(200,
          { version: payload.expectedVersion, choice: { provider: 'sonetto', model: payload.choice?.model,
            level: payload.choice?.level } });
        if (failure) return send(failure.status, { error: failure.code });
        if (payload.expectedVersion !== model.version) return send(409, { error: 'model_selection_stale' });
        const picked = payload.choice ?? {};
        const known = picked.model === 'stub-model' || picked.model === 'stub-model-alt';
        if (picked.provider !== 'sonetto' || !known || picked.level !== 'high')
          return send(409, { error: 'model_unavailable' });
        model.version = randomUUID(); // H 每次成功 CAS 都轮换版本，下一次提交必须用新版本
        model.choice = { provider: picked.provider, model: picked.model, level: picked.level };
        send(200, { version: model.version, choice: model.choice });
      });
      return;
    }
    if (request.method === 'GET' && options.compactionReceipt &&
      url.pathname === `/v1/sessions/${session}/workbench/compact-commands/${options.compactionReceipt.commandId}`)
      return send(200,options.compactionReceipt);
    if (url.pathname === `/v1/sessions/${session}/workbench`) {
      counters.workbenchGets += 1;
      const child = url.searchParams.get('child');
      if (child) {
        // Real H child read: parent-bound workbench?child=; a foreign child is a hard 404.
        counters.childWorkbenchGets += 1;
        childWorkbenchGetsById.set(child, (childWorkbenchGetsById.get(child) ?? 0) + 1);
        if (child !== options.childId) return send(404, { error: 'not_found' });
        const childTurn = { id: child, position: 1, createdAt: 3, updatedAt: 4, message: 'child task',
          reply: 'child done', assistant: 'Vertin', status: 'completed', requestId: null, final: 'child done',
          activity: [...(options.childSummaries??[]),{ id: 'child-tool-1', seq: 1, kind: 'tool', name: 'read',
            input: JSON.stringify({ path: 'a.txt' }), output: 'read ok', failed: 0,
            started: 3, ended: 4, duration: 1 }] };
        const reply = () => send(200, { ...workbench, backgroundWorks:options.backgroundWorks,
          turns: [{...childTurn,...options.childState}], plans: [], modelSelection: model });
        if (options.initialChildRead && childWorkbenchGetsById.get(child) === 1) {
          void options.initialChildRead.then(reply);
          return;
        }
        return reply();
      }
      return send(200, { ...workbench, ...options.guideState, backgroundWorks:options.backgroundWorks, turns: (options.turns ?? [turn]).map(row => turnFeedback.has(row.id) ?
        { ...row, feedback: turnFeedback.get(row.id) } : row), plans: options.plans ?? [], queue: options.queue,
        capabilities:options.capabilities, pendingInteractions: approvals.summaries, team: team.snapshot, modelSelection: model });
    }
    if (url.pathname === `/v1/sessions/${session}/workbench/team/roles`) return send(200, { roles: [] });
    if (url.pathname === `/v1/sessions/${session}/workbench/team/tasks`) {
      team.reads++;
      return send(200, { tasks: team.details });
    }
    return send(404, { error: 'not_found' });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, posts, gets, messages, lose, failGet, counters, foreignSession, originals, childWorkbenchGetsById,
    decisions, approvalPosts, cancels, sessionsMode, modelPosts, modelFailures, approvals, team, turnActions };
}
const closeStub = (stub) => new Promise((resolve) => { stub.server.close(resolve); stub.server.closeAllConnections?.(); });
const writeBinding = (name, origin) => {
  const file = join(profile, name + '.json');
  writeFileSync(file, JSON.stringify({ origin, session, project: 'stub project', workspace, model: 'stub-model', pairingToken: 'synthetic_'.repeat(4) }));
  return file;
};

function startAppServer(env, args = [], runtimeFixture = runtime) {
  const child = spawn(process.execPath, [join(runtimeFixture.app, 'server.mjs'), ...args], { cwd: dir,
    env: { ...BASE_ENV, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  const messages = [];
  const waiters = [];
  let buffer = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    for (let index; (index = buffer.indexOf('\n')) >= 0;) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (!line.trim()) continue;
      const message = JSON.parse(line);
      messages.push(message);
      for (const waiter of [...waiters]) {
        if (!waiter.match(message)) continue;
        waiters.splice(waiters.indexOf(waiter), 1);
        waiter.done(message);
      }
    }
  });
  const waitFor = (match, label, ms = 15000) => new Promise((resolve, reject) => {
    const found = messages.find(match);
    if (found) return resolve(found);
    const timer = setTimeout(() => {
      const index = waiters.findIndex((waiter) => waiter.timer === timer);
      if (index >= 0) waiters.splice(index, 1);
      reject(new Error('timeout waiting for ' + label + '; stderr=' + stderr.slice(0, 300)));
    }, ms);
    waiters.push({ match, timer, done: (message) => { clearTimeout(timer); resolve(message); } });
  });
  let nextId = 0;
  const request = (method, params) => {
    const id = ++nextId;
    child.stdin.write(JSON.stringify({ id, method, params }) + '\n');
    return waitFor((message) => message.id === id && (message.result !== undefined || message.error !== undefined), method);
  };
  const stop = async () => {
    if (child.exitCode !== null) return;
    child.stdin.end();
    await new Promise((resolve) => {
      const timer = setTimeout(() => { child.kill('SIGKILL'); resolve(); }, 3000);
      child.once('exit', () => { clearTimeout(timer); resolve(); });
    });
  };
  return { child, messages, waitFor, request, stop, stderr: () => stderr };
}

function runToExit(env, runtimeFixture = runtime) {
  const child = spawn(process.execPath, [join(runtimeFixture.app, 'server.mjs')], { cwd: dir,
    env: { ...BASE_ENV, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const exited = new Promise((resolve, reject) => {
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('child did not exit')); }, 15000);
    child.once('exit', (code) => { clearTimeout(timer); resolve(code); });
  });
  return { exited, stdout: () => stdout, stderr: () => stderr };
}
async function failRun(env, runtimeFixture = runtime) {
  const run = runToExit(env, runtimeFixture);
  return { code: await run.exited, stdout: run.stdout(), stderr: run.stderr() };
}

test('matching conversation: startup ready, ACK/initial/recovery/cancel; workspace and foreign topic fail closed', async () => {
  const stub = await startStub({ sessionRow: { kind: 'side', sourceSessionId: null } });
  const app = startAppServer({ SONETTO_FUSED_PROJECT: writeBinding('bound', `http://127.0.0.1:${stub.server.address().port}`) });
  try {
    const ready = await app.waitFor((m) => m.method === 'startup/storageState' && m.params?.phase === 'ready', 'startup ready');
    assert.equal(ready.params.schemaVersion, 1);
    assert.equal(ready.params.databaseKind, 'session');
    assert.match(ready.params.databaseId, /^[0-9a-f]{64}$/);
    const caps = await app.request('runtime/capabilities',
      { hostCapabilities: { sessionDirectorySource: false } });
    assert.deepEqual(caps.result, {});
    const listed = await app.request('session/list', { workspace: workspaceRef() });
    const [info] = listed.result.sessions;
    assert.equal(info.sessionId, 'sess_' + session); // existing ZCode id, one-to-one with the raw H UUID
    assert.equal(info.sessionKind, 'interactive', 'H side storage is not a ZCode auxiliary session without a parent');
    assert.equal(info.parentSessionId, undefined);
    assert.equal(info.title, 'H authority title');
    assert.deepEqual(info.workspace, workspaceRef());
    assert.equal(info.status, 'completed');
    assert.equal(info.model?.modelId, 'stub-model');
    assert.equal(info.createdAt, 111);
    assert.equal(info.updatedAt, 111);
    assert.equal(stub.counters.sessionsGets, 1);
    assert.ok(!JSON.stringify(app.messages).includes('other-session-title'));
    const targeted = await app.request('session/list',
      { workspace: workspaceRef(), sessionIds: [info.sessionId] });
    assert.deepEqual(targeted.result.sessions.map((row) => row.sessionId), [info.sessionId]);
    assert.equal(stub.counters.sessionsGets, 2);
    const readsBefore = stub.counters.sessionsGets;
    assert.equal((await app.request('session/list',
      { workspace: workspaceRef(otherWorkspace) })).error?.code, -32602);
    assert.equal(stub.counters.sessionsGets, readsBefore);
    assert.deepEqual((await app.request('session/list',
      { workspace: workspaceRef(), sessionIds: [stub.foreignSession] })).result.sessions, []);
    assert.equal(stub.counters.sessionsGets, readsBefore);
    assert.deepEqual((await app.request('session/list',
      { workspace: workspaceRef(), sessionIds: [session] })).result.sessions, []); // raw H UUID is not a ZCode id
    assert.equal(stub.counters.sessionsGets, readsBefore);
    stub.sessionsMode.row.sourceSessionId = stub.foreignSession;
    assert.equal((await app.request('session/list',
      { workspace: workspaceRef(), sessionIds: [info.sessionId] })).error?.code, -32603);
    stub.sessionsMode.row.sourceSessionId = null;
    assert.equal((await app.request('v4/conversation/subscribe',
      subscribeParams('conversation/' + session))).error?.code, -32602);
    const topic = 'conversation/' + info.sessionId; // from the list result, no rewritten fallback
    const sub = await app.request('v4/conversation/subscribe', subscribeParams(topic));
    const id = sub.result?.ack?.subscriptionId;
    assert.ok(typeof id === 'string' && typeof sub.result.ack.logEpoch === 'string');
    const initial = await app.waitFor((m) => m.method === 'v4/conversation/frame' && m.params?.subscriptionId === id, 'initial');
    assert.deepEqual([initial.params.wireVersion, initial.params.kind, initial.params.deliveryKind], [3, 'complete', 'initial']);
    assert.equal(initial.params.logicalFrameOrdinal, 1);
    assert.deepEqual([initial.params.topic, initial.params.frame.topic], [topic, topic]);
    assert.equal(initial.params.frame.fromSeq, 0);
    assert.ok(Number.isInteger(initial.params.frame.toSeq) && initial.params.frame.toSeq >= 0);
    assert.equal(initial.params.frame.payload.kind, 'snapshot');
    assert.ok(initial.params.frame.payload.snapshot.rows.totalCount > 0);
    const resync = await app.request('v4/conversation/resync', { topic, subscriptionId: id,
      connectionId: 'conn-stub', base: null });
    assert.equal(resync.result.ack.subscriptionId, id);
    const recovery = await app.waitFor((m) => m.method === 'v4/conversation/frame'
      && m.params?.subscriptionId === id && m.params?.deliveryKind === 'recovery', 'recovery');
    assert.equal(recovery.params.logicalFrameOrdinal, 2);
    assert.equal(recovery.params.frame.fromSeq, 0);
    assert.ok(app.messages.indexOf(resync) < app.messages.indexOf(recovery));
    assert.deepEqual((await app.request('v4/conversation/unsubscribe', { topic, subscriptionId: id,
      connectionId: 'conn-stub' })).result, {});
    assert.equal((await app.request('v4/conversation/resync', { topic, subscriptionId: id,
      connectionId: 'conn-stub', base: null })).error?.code, -32602);
    const rejects = [
      ['wrong workspace', subscribeParams(topic, otherWorkspace)],
      ['remote workspace', { ...subscribeParams(topic), workspace: { ...workspaceRef(), remoteSessionId: 'remote-1' } }],
      ['missing workspace', { topic, connectionId: 'conn-stub', clientMode: 'desktop-continuous' }],
      ['foreign session', subscribeParams('conversation/sess_' + randomUUID())],
    ];
    for (const [label, params] of rejects) {
      assert.equal((await app.request('v4/conversation/subscribe', params)).error?.code, -32602, label);
    }
    assert.equal(app.messages.filter((m) => m.method === 'v4/conversation/frame' && m.params?.topic !== topic).length, 0);
    assert.ok(app.messages.every((m) => typeof m.method === 'string' || m.id !== undefined), 'stdout protocol only');
    assert.equal(stub.posts.length, 0);
  } finally { await app.stop(); await closeStub(stub); }
  assert.equal(existsSync(sentinel), false);
});

const until = async (predicate, label, ms = 5000) => {
  const deadline = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timeout waiting for ' + label);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};

test('child timeline separates model replies from delegation receipts across cold readers',async t=>{
  const childId=randomUUID();
  const summary='第 1 层子代理回报（error）';
  const options={childId,childState:{status:'running',reply:null,final:undefined}};
  const stub=await startStub(options);
  t.after(()=>closeStub(stub));
  const binding=writeBinding('child-body','http://127.0.0.1:'+stub.server.address().port);
  const {openProjectHost}=await import(pathToFileURL(join(runtime.app,'project-gateway.bundle.mjs')).href);
  const reader=async()=> (await openProjectHost(binding,{managed:true})).childReader('sess_'+childId);
  const live=await reader();
  const running=(await live()).snapshot;
  assert.equal(running.control.phase,'running');
  assert.equal(running.control.sessionEnded,false);
  assert.equal(running.control.canStop,false);
  assert.equal(running.inputRouting.mode,'reject');
  const text='child answer '.repeat(230);
  const assistant={id:childId+'/text/14',seq:4,kind:'assistant',name:null,input:null,
    output:text,failed:0,started:3,ended:4,duration:1};
  for (const [state,expected] of [
    [{status:'completed',final:text.slice(0,2400),activity:[assistant]},[text]],
    [{status:'failed',final:summary,activity:[]},[]],
    [{status:'completed',final:'legacy short',activity:[]},[]],
    [{status:'completed',final:'',activity:[]},[]],
    [{status:'completed',final:'legacy short',modelText:summary,activity:[]},[summary]],
    [{status:'completed',modelText:summary,activity:[{...assistant,output:summary}]},[summary]],
  ]) {
    options.childState=state;
    for(const read of [live,await reader()]) {
      const {snapshot}=await read();
      assert.deepEqual(snapshot.rows.window.filter(r=>r.kind==='assistantText').map(r=>r.text),expected);
      assert.equal(snapshot.control.phase,state.status==='failed'?'error':'completedSuccess');
      assert.equal(snapshot.control.sessionEnded,true);
      assert.equal(snapshot.inputRouting.mode,'reject');
    }
  }
});

test('W15 child detail: parent-bound child ACK/initial/recovery keeps epoch, parent untouched, unknown child no ACK, reader released', async () => {
  const childId = randomUUID();
  const parentTurn = { ...turn, activity: [
    { id: 'child/' + childId, seq: 1, kind: 'subagent', name: 'Employee',
      input: JSON.stringify({ title: 'Child task', instruction: 'Do the child work', parentToolCallId: 'call-parent-1' }),
      output: null, failed: null, started: 3, ended: null, duration: null }] };
  const backgroundWorks=['running','completed','failed','interrupted','unexpected'].map((status,i)=>({
    id:'child/'+(i===0?childId:randomUUID()),kind:'subagent',title:'Delegated task',status,
    started:1,ended:status==='running'?null:3,output:null}));
  backgroundWorks.push({id:'shell',kind:'bash',title:'Job',status:'resultPending',started:1,ended:3,output:null});
  const nestedId=randomUUID();
  const childSummaries=[parentTurn.activity[0],{...parentTurn.activity[0],id:'child/'+nestedId,seq:2,
    input:JSON.stringify({title:'Nested',instruction:'Nested work',parentToolCallId:childId+'/nested'})}];
  const initialChildRead = Promise.withResolvers();
  const stub = await startStub({sessionRow:{kind:'main',sourceSessionId:null},turns:[parentTurn],childId,backgroundWorks,
    childSummaries,initialChildRead:initialChildRead.promise});
  const app = startAppServer({ SONETTO_FUSED_PROJECT: writeBinding('child', `http://127.0.0.1:${stub.server.address().port}`) });
  try {
    await app.waitFor((m) => m.method === 'startup/storageState' && m.params?.phase === 'ready', 'startup ready');
    const parentTopic = 'conversation/sess_' + session;
    const parentSub = await app.request('v4/conversation/subscribe', subscribeParams(parentTopic));
    const parentId = parentSub.result.ack.subscriptionId;
    const parentInitial = await app.waitFor((m) => m.method === 'v4/conversation/frame'
      && m.params?.subscriptionId === parentId && m.params?.deliveryKind === 'initial', 'parent initial');
    const works=parentInitial.params.frame.payload.snapshot.backgroundWorks;
    assert.deepEqual(works.map(item=>[item.kind,item.status]),[
      ['subagent','running'],['subagent','failed'],['subagent','cancelled'],['bash','resultPending']]);
    assert.equal(works[0].childSessionId,'sess_'+childId);
    const parentSeq = parentInitial.params.frame.toSeq;
    const parentFrameCount = () => app.messages.filter((m) => m.method === 'v4/conversation/frame'
      && m.params?.subscriptionId === parentId).length;
    assert.ok(parentFrameCount() === 1);
    // The existing native parent Agent row already names the same child id the detail subscribes to.
    assert.ok(JSON.stringify(parentInitial.params.frame.payload).includes('sess_' + childId));
    assert.equal(parentInitial.params.frame.payload.snapshot.rows.window
      .find((row) => row.kind === 'subagent' && row.childSessionId === 'sess_' + childId)?.childSessionId,
    'sess_' + childId);

    const childTopic = 'conversation/sess_' + childId;
    const wrongWorkspaceReads = stub.counters.childWorkbenchGets;
    assert.equal((await app.request('v4/conversation/subscribe',
      subscribeParams(childTopic, otherWorkspace))).error?.code, -32602);
    assert.equal(stub.counters.childWorkbenchGets, wrongWorkspaceReads, 'no H read without a bound workspace');

    let replies = 0;
    const subscribeChild = () => app.request('v4/conversation/subscribe', subscribeParams(childTopic))
      .then(reply => { replies++; return reply; });
    const pending = Promise.all([subscribeChild(), subscribeChild()]);
    void pending.catch(() => {});
    try {
      await until(() => stub.childWorkbenchGetsById.has(childId), 'first child lookup');
      // The wrong-scope reply crosses the same stdio input after both requests enter.
      // With the first H read held, neither valid subscriber can ACK or start polling.
      assert.equal((await app.request('v4/conversation/subscribe',
        subscribeParams(childTopic, otherWorkspace))).error?.code, -32602);
      assert.equal(replies, 0);
      assert.equal(stub.childWorkbenchGetsById.get(childId), 1);
    } finally {
      initialChildRead.resolve();
    }
    const [childSub, peerSub] = await pending;
    assert.ok(childSub.result?.ack?.subscriptionId);
    const peerId = peerSub.result?.ack?.subscriptionId;
    assert.ok(peerId);
    assert.notEqual(peerId, childSub.result.ack.subscriptionId);
    assert.equal(peerSub.result.ack.logEpoch, childSub.result.ack.logEpoch);
    assert.ok(childSub.result.ack.logEpoch); // ACK only after the bound H child read
    const childSubscriptionId = childSub.result.ack.subscriptionId;
    const ackIndex = app.messages.findIndex((m) => m.id === childSub.id);
    const childInitial = await app.waitFor((m) => m.method === 'v4/conversation/frame'
      && m.params?.subscriptionId === childSubscriptionId && m.params?.deliveryKind === 'initial', 'child initial');
    const frameIndex = app.messages.findIndex((m) => m === childInitial);
    assert.ok(ackIndex >= 0 && ackIndex < frameIndex, 'ACK precedes the child initial frame');
    assert.equal(childInitial.params.topic, childTopic);
    assert.equal(childInitial.params.logicalFrameOrdinal, 1);
    assert.equal(childInitial.params.frame.fromSeq, 0);
    assert.deepEqual(childInitial.params.frame.payload.snapshot.backgroundWorks,[]);
    const childWindow = childInitial.params.frame.payload.snapshot.rows.window;
    assert.deepEqual(childInitial.params.frame.payload.snapshot.subagents.childSessionIds,['sess_'+nestedId]);
    assert.deepEqual(childWindow.filter(row=>row.kind==='subagent').map(row=>row.childSessionId),['sess_'+nestedId]);
    assert.equal(childWindow.find((row) => row.kind === 'turnHeader')?.entityId, childId);
    const toolRow = childWindow.find((row) => row.kind === 'toolCall' && row.toolCallId === 'child-tool-1');
    assert.ok(toolRow?.toolName);
    assert.equal(toolRow?.output?.text, 'read ok');
    // A live child poll must not push or advance the parent subscription.
    await until(() => stub.counters.childWorkbenchGets >= 2, 'child poll');
    await new Promise((resolve) => setTimeout(resolve, 350));
    assert.equal(parentFrameCount(), 1, 'child poll never emits on the parent topic');
    const parentResync = await app.request('v4/conversation/resync',
      { topic: parentTopic, subscriptionId: parentId, connectionId: 'conn-stub', base: null });
    assert.equal(parentResync.result.ack.logEpoch, parentSub.result.ack.logEpoch);
    const parentRecovery = await app.waitFor((m) => m.method === 'v4/conversation/frame'
      && m.params?.subscriptionId === parentId && m.params?.deliveryKind === 'recovery', 'parent recovery');
    assert.equal(parentRecovery.params.frame.toSeq, parentSeq, 'child poll did not change parent revision');
    assert.equal(parentFrameCount(), 2);

    // Recovery reuses the same child reader, so the epoch stays stable.
    const childResync = await app.request('v4/conversation/resync',
      { topic: childTopic, subscriptionId: childSubscriptionId, connectionId: 'conn-stub', base: null });
    assert.equal(childResync.result.ack.logEpoch, childSub.result.ack.logEpoch);
    const childRecovery = await app.waitFor((m) => m.method === 'v4/conversation/frame'
      && m.params?.subscriptionId === childSubscriptionId && m.params?.deliveryKind === 'recovery', 'child recovery');
    assert.equal(childRecovery.params.logicalFrameOrdinal, 2);
    assert.equal(childRecovery.params.frame.fromSeq, 0);

    // Unknown/foreign child: the H parent-bound read is attempted, refused, and never ACKed.
    const foreignChild = randomUUID();
    const foreignTopic = 'conversation/sess_' + foreignChild;
    const readsBefore = stub.childWorkbenchGetsById.get(foreignChild) ?? 0;
    const foreign = await app.request('v4/conversation/subscribe', subscribeParams(foreignTopic));
    assert.equal(foreign.result, undefined);
    assert.equal(foreign.error?.code, -32602);
    assert.equal(stub.childWorkbenchGetsById.get(foreignChild), readsBefore + 1);
    assert.equal(app.messages.filter((m) => m.method === 'v4/conversation/frame'
      && m.params?.topic === foreignTopic).length, 0);

    // No child write routes: any command bound to the child session is refused before H.
    const childWrite = await app.request('v4/command', { workspace: workspaceRef(), commandId: randomUUID(),
      clientId: 'stub-client', sessionId: 'sess_' + childId, type: 'sendText',
      payload: { text: 'write', mode: 'build', planEnabled: false }, issuedAt: Date.now() });
    assert.equal(childWrite.error?.code, -32602);
    assert.equal(stub.posts.length, 0);

    // Cancel is final: no late child frame and the reader is released (polling stops).
    await app.request('v4/conversation/unsubscribe', { topic: childTopic, subscriptionId: peerId, connectionId: 'conn-stub' });
    const remaining = await app.request('v4/conversation/resync',
      { topic: childTopic, subscriptionId: childSubscriptionId, connectionId: 'conn-stub', base: null });
    assert.equal(remaining.result?.ack?.logEpoch, childSub.result.ack.logEpoch, 'one subscriber closing cannot reset the other');
    await app.waitFor((m) => m.method === 'v4/conversation/frame' && m.params?.subscriptionId === childSubscriptionId
      && m.params?.deliveryKind === 'recovery' && m.params?.logicalFrameOrdinal === 3, 'remaining recovery before cancellation');
    const framesBeforeCancel = app.messages.filter((m) => m.method === 'v4/conversation/frame'
      && m.params?.subscriptionId === childSubscriptionId).length;
    await app.request('v4/conversation/unsubscribe', { topic: childTopic, subscriptionId: childSubscriptionId,
      connectionId: 'conn-stub' });
    const late = await app.request('v4/conversation/resync',
      { topic: childTopic, subscriptionId: childSubscriptionId, connectionId: 'conn-stub', base: null });
    assert.equal(late.error?.code, -32602);
    await new Promise((resolve) => setTimeout(resolve, 400));
    const settledReads = stub.counters.childWorkbenchGets;
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(stub.counters.childWorkbenchGets, settledReads, 'released child reader polls no more');
    assert.equal(app.messages.filter((m) => m.method === 'v4/conversation/frame'
      && m.params?.subscriptionId === childSubscriptionId).length, framesBeforeCancel);
    assert.equal(parentFrameCount(), 2); // child cancel/release never touches the parent subscription
  } finally { await app.stop(); await closeStub(stub); }
  assert.equal(existsSync(sentinel), false);
});

test('H loss fails the subscription without degrading and without legacy state', async () => {
  const stub = await startStub();
  const app = startAppServer({ SONETTO_FUSED_PROJECT: writeBinding('lost', `http://127.0.0.1:${stub.server.address().port}`) });
  try {
    await app.waitFor((m) => m.method === 'startup/storageState' && m.params?.phase === 'ready', 'startup ready');
    // Older H has no task directory. The managed index can still bootstrap its canonical root.
    const index=await app.request('v4/conversation/subscribe',{topic:'sessions-index/'+workspace,
      connectionId:'legacy-root-index',clientMode:'desktop-continuous'});
    assert.ok(index.result?.ack?.subscriptionId);
    const frame=await app.waitFor(m=>m.params?.subscriptionId===index.result.ack.subscriptionId && m.params?.deliveryKind==='initial','legacy index');
    assert.deepEqual(frame.params.frame.payload.snapshot.sessions.map(row=>row.sessionId),['sess_'+session]);
    await app.request('v4/conversation/unsubscribe',{subscriptionId:index.result.ack.subscriptionId});
    const frameCount=()=>app.messages.filter(m=>m.method==='v4/conversation/frame').length;
    const beforeLoss=frameCount();
    await closeStub(stub);
    const offline = await app.request('session/list', { workspace: workspaceRef() });
    assert.equal(offline.error?.code, -32603);
    assert.equal(offline.error.message, 'bound session metadata unavailable');
    const sub = await app.request('v4/conversation/subscribe', subscribeParams('conversation/sess_' + session));
    assert.equal(sub.result, undefined);
    assert.equal(sub.error?.code, -32602);
    assert.equal(sub.error.message, 'conversation snapshot unavailable');
    assert.equal(frameCount(),beforeLoss);
    assert.equal(app.child.exitCode, null);
  } finally { await app.stop(); }
  assert.equal(existsSync(sentinel), false);
});

test('managed send rejects selected text and annotations before H or attachment resolution, including retry',async()=>{
  const stub=await startStub();
  const app=startAppServer({SONETTO_FUSED_PROJECT:writeBinding('selection',`http://127.0.0.1:${stub.server.address().port}`)});
  try {
    await app.waitFor(m=>m.params?.phase==='ready','startup');
    const commandId=randomUUID(),input=sendTextEnvelope(commandId,'Explain this selection.');
    const requests=stub.counters.requests;
    for(const item of [{text:'selected'}, {text:'selected',comment:'review this line'}]) {
      const quote={...input,payload:{...input.payload,conversationQuotes:[item]}};
      for(const attachments of [undefined,[{ref:'sonetto:staged:'+randomUUID(),fileName:'missing.png',mime:'image/png',bytes:4}]]) {
        const reply=await app.request('v4/command',{...quote,payload:{...quote.payload,attachments}});
        assert.equal(reply.result?.commandId,commandId,JSON.stringify(reply));
        assert.equal(reply.result.status,'rejected');
        assert.equal(reply.result.reasonCode,'sonetto.workbench.conversation_quotes_unsupported');
      }
    }
    const {openProjectHost}=await import(pathToFileURL(join(runtime.app,'project-gateway.bundle.mjs')).href);
    const reader=await openProjectHost(writeBinding('selection-direct','http://127.0.0.1:'+stub.server.address().port),{managed:true});
    const afterOpen=stub.counters.requests;
    for(const conversationQuotes of [null,{},'selected',[{text:'selected',unexpected:true}]]) {
      const malformed={...input,payload:{...input.payload,conversationQuotes}};
      const direct=await reader.action(malformed);
      assert.equal(direct.reasonCode,'sonetto.workbench.conversation_quotes_unsupported');
      const reply=await app.request('v4/command',malformed);
      assert.ok(reply.error?.code===-32602 || reply.result?.status==='rejected',JSON.stringify(reply));
    }
    assert.equal(stub.counters.requests,afterOpen);
    assert.ok(afterOpen>=requests);
    assert.equal(stub.posts.length,0);
    assert.equal(stub.messages.has(commandId),false);
    for(const extra of [{},{conversationQuotes:[]}]) {
      const plain=sendTextEnvelope(randomUUID(),'Plain message');
      assert.equal((await app.request('v4/command',{...plain,payload:{...plain.payload,...extra}})).result?.status,'accepted');
    }
    assert.deepEqual(stub.posts.map(post=>post.message),['Plain message','Plain message']);
  } finally {await app.stop();await closeStub(stub);}
});

test('v4/command sendText: upstream validation, one H POST, trusted ack; other commands fail closed', async () => {
  const stub = await startStub();
  const app = startAppServer({ SONETTO_FUSED_PROJECT: writeBinding('send', `http://127.0.0.1:${stub.server.address().port}`) });
  try {
    await app.waitFor((m) => m.method === 'startup/storageState' && m.params?.phase === 'ready', 'startup ready');
    const commandId = randomUUID();
    const text = 'managed-send-text-payload';
    const ack = await app.request('v4/command', sendTextEnvelope(commandId, text));
    assert.equal(ack.result?.commandId, commandId);
    assert.equal(ack.result?.status, 'accepted');
    assert.equal(typeof ack.result.revisionAtDecision, 'number');
    assert.ok(stub.counters.workbenchGets >= 1); // action() read the bound snapshot before the POST
    assert.deepEqual(stub.posts.map((post) => post.requestId), [commandId]);
    assert.equal(stub.posts[0].message, text);
    const unsupported = await app.request('v4/command', { ...sendTextEnvelope(randomUUID(), 'nope'),
      type: 'pauseGoal', payload: {} });
    assert.equal(unsupported.error?.code, -32602);
    const wrongWorkspace = await app.request('v4/command', { ...sendTextEnvelope(randomUUID(), 'nope'),
      workspace: workspaceRef(otherWorkspace) });
    assert.equal(wrongWorkspace.error?.code, -32602);
    const wrongSession = await app.request('v4/command', { ...sendTextEnvelope(randomUUID(), 'nope'),
      sessionId: 'sess_' + randomUUID() });
    assert.equal(wrongSession.error?.code, -32602);
    const missingWorkspace = await app.request('v4/command', { ...sendTextEnvelope(randomUUID(), 'nope'),
      workspace: undefined });
    assert.equal(missingWorkspace.error?.code, -32602);
    const invalidEnvelope = await app.request('v4/command', { ...sendTextEnvelope(randomUUID(), 'nope'),
      issuedAt: 'not-a-number' });
    assert.equal(invalidEnvelope.error?.code, -32602);
    const unsupportedMode = await app.request('v4/command', sendTextEnvelope(randomUUID(), 'nope', {
      payload: { text: 'nope', mode: 'yolo' },
    }));
    assert.equal(unsupportedMode.result?.status, 'rejected');
    assert.equal(unsupportedMode.result?.reasonCode, 'sonetto.workbench.execution_mode_unsupported');
    assert.equal(stub.posts.length, 1);
    assert.ok(!app.messages.some((message) => JSON.stringify(message).includes(text)), 'no business payload on stdout');
  } finally { await app.stop(); await closeStub(stub); }
  assert.equal(existsSync(sentinel), false);
});

test('bound image staging: ownership, retry integrity, bounded chunks, and one original image on the same H message', async () => {
  const options = { rejectImages: false }, stub = await startStub(options);
  const binding = writeBinding('image', `http://127.0.0.1:${stub.server.address().port}`);
  const app = startAppServer({ SONETTO_FUSED_PROJECT: binding });
  try {
    await app.waitFor((m) => m.params?.phase === 'ready', 'ready');
    const initialCounters = { ...stub.counters };
    const png = fixturePng;
    const bytes = png.length, fileName = 'staged.png', mime = 'image/png';
    const checksum = 'sha256:' + createHash('sha256').update(png).digest('hex');
    const owner = { connectionId: 'trusted-host-connection', uploadId: randomUUID(), sessionId: 'sess_' + session };
    const meta = { workspace: workspaceRef(), fileName, mime, totalBytes: bytes, totalChunks: 2, checksum };
    const rpc = (op, fields = {}) => app.request('v4/attachment/' + op, { ...owner, ...fields });
    const begin = (fields = {}) => rpc('begin', { ...meta, ...fields });
    const chunk = (index, data, fields = {}) => rpc('chunk', { chunkIndex: index, dataBase64: data.toString('base64'), ...fields });
    const refuse = async (request) => { const reply = await request; assert.ok(reply.error); assert.equal(reply.result, undefined); };
    const send = (attachments, extra = {}) => app.request('v4/command', commandEnvelope(randomUUID(), 'sendText', {
      text: 'same-message', attachments, ...extra })); // renderer clientId differs from upload connectionId
    for (const fields of [{ workspace: workspaceRef(otherWorkspace) }, { sessionId: stub.foreignSession }, { mime: 'text/plain' },
      { fileName: 'x'.repeat(161) }, { totalBytes: 20 * 1024 * 1024 + 1 }, { totalChunks: 65 },
      { connectionId: 'x'.repeat(1024 * 1024) }]) await refuse(begin(fields));
    assert.equal((await begin()).result?.nextChunkIndex, 0);
    for (const fields of [{ mime: 'image/gif' }, { totalChunks: 1 }, { chk: 'not-in-schema' }]) await refuse(begin(fields));
    for (const fields of [{ connectionId: 'foreign' }, { sessionId: stub.foreignSession }]) {
      await refuse(chunk(0, png, fields)); await refuse(rpc('commit', fields)); await refuse(rpc('abort', fields));
    }
    await refuse(chunk(1, png)); await refuse(chunk(0, Buffer.alloc(512 * 1024 + 1))); await refuse(chunk(0, Buffer.alloc(bytes + 1)));
    await refuse(rpc('commit')); await refuse(rpc('chunk', { chunkIndex: 0, dataBase64: '!?==' }));
    const first = png.subarray(0, 8), rest = png.subarray(8);
    assert.equal((await chunk(0, first)).result?.nextChunkIndex, 1);
    const collision = { connectionId: 'separate-owner' }; // same uploadId, not the same transaction
    assert.equal((await begin(collision)).result?.nextChunkIndex, 0); await refuse(chunk(1, rest, collision));
    assert.deepEqual((await rpc('abort', collision)).result, {});
    assert.equal((await begin()).result?.nextChunkIndex, 1); assert.equal((await chunk(0, first)).result?.nextChunkIndex, 1);
    await refuse(chunk(0, rest)); assert.equal((await chunk(1, rest)).result?.nextChunkIndex, 2);
    const [commit, duplicate] = await Promise.all([rpc('commit'), rpc('commit')]);
    const ref = commit.result?.ref; assert.ok(ref); assert.equal(duplicate.result?.ref, ref); assert.equal((await begin()).result.ref, ref);
    const bad = { uploadId: randomUUID() }; assert.equal((await begin({ ...bad, checksum: 'sha256:' + '0'.repeat(64) })).result.state, 'staging');
    await chunk(0, first, bad); await chunk(1, rest, bad); await refuse(rpc('commit', bad));
    assert.deepEqual((await rpc('abort', bad)).result, {}); await refuse(rpc('commit', bad));
    const item = { ref, fileName, mime, bytes };
    const local = join(workspace, 'local-only.png'); writeFileSync(local, png); // synthetic and readable if the old path leaks through
    mkdirSync(join(profile, 'attachments'), { recursive: true }); writeFileSync(join(profile, 'attachments', checksum.slice(7)), png);
    for (const invalid of [{ ref: local }, { ref: 'sonetto:' + checksum }, { ref: 'https://invalid.invalid/image' }, { bytes: bytes + 1 },
      { mime: 'image/gif' }, { fileName: 'not-staged.png' }]) await refuse(send([{ ...item, ...invalid }]));
    for (const fields of [{ workspace: workspaceRef(otherWorkspace) }, { sessionId: stub.foreignSession }])
      await refuse(app.request('v4/command', { ...commandEnvelope(randomUUID(), 'sendText', { text: 'foreign', attachments: [item] }), ...fields }));
    await refuse(send(undefined, { images: [{ data: png.toString('base64'), mimeType: mime }] }));
    const wrongType = { uploadId: randomUUID() };
    await begin({ ...wrongType, mime: 'image/jpeg', totalChunks: 1 }); await chunk(0, png, wrongType); await refuse(rpc('commit', wrongType));
    assert.deepEqual((await rpc('abort', wrongType)).result, {});
    const slots = Array.from({ length: 16 }, () => ({ uploadId: randomUUID() }));
    for (const slot of slots) assert.equal((await begin(slot)).result?.state, 'staging');
    await refuse(begin({ uploadId: randomUUID() }));
    for (const slot of slots) assert.deepEqual((await rpc('abort', slot)).result, {});
    assert.deepEqual((await rpc('abort')).result, {}); // abort after commit cannot retract an issued ref
    for (const op of ['stat', 'put']) assert.equal((await rpc(op)).error?.code, -32601);
    assert.equal((await rpc('read')).error?.code, -32602); // read exists, but this request is not the bound read shape
    const reserved=await app.request('v4/command',commandEnvelope(randomUUID(),'sendText',{
      text:'/compress\n\nwith a staged image',attachments:[item],
    }));
    assert.equal(reserved.result?.status,'rejected');
    assert.equal(reserved.result?.reasonCode,'compactUnsupported');
    assert.deepEqual(stub.counters, initialCounters); assert.equal(stub.posts.length, 0);
    const ack = await send([item]); assert.equal(ack.result?.status, 'accepted'); assert.equal(stub.posts.length, 1);
    assert.equal(stub.posts[0].requestId, ack.result.commandId); assert.equal(stub.posts[0].message, 'same-message');
    assert.deepEqual(stub.posts[0].images, [{ data: png.toString('base64'), mimeType: mime, name: fileName }]);
    options.rejectImages = true; await refuse(send([item])); assert.equal(stub.messages.size, 1); // H rejection isn't an accepted receipt
    const fresh = startAppServer({ SONETTO_FUSED_PROJECT: binding });
    try {
      await fresh.waitFor((m) => m.params?.phase === 'ready', 'fresh ready');
      const requests = stub.counters.requests;
      await refuse(fresh.request('v4/command', commandEnvelope(randomUUID(), 'sendText', { text: 'stale ref', attachments: [item] })));
      assert.equal(stub.counters.requests, requests);
    } finally { await fresh.stop(); }
  } finally { await app.stop(); await closeStub(stub); }
});

test('old Host gateway still supports its local image and persisted hash ref without v4 connection metadata', async () => {
  const stub = await startStub();
  try {
    const { openProjectHost } = await import(pathToFileURL(join(runtime.app, 'project-gateway.bundle.mjs')).href);
    const host = await openProjectHost(writeBinding('legacy-image', `http://127.0.0.1:${stub.server.address().port}`));
    const bytes = fixturePng;
    const owner = { uploadId: randomUUID(), sessionId: host.sessionId };
    const fileName = 'legacy-only.png', mime = 'image/png', checksum = 'sha256:' + createHash('sha256').update(bytes).digest('hex');
    const local = join(workspace, fileName); writeFileSync(local, bytes);
    await host.attachmentBegin({ ...owner, fileName, mime, checksum, totalBytes: bytes.length, totalChunks: 1 });
    await host.attachmentChunk({ ...owner, chunkIndex: 0, dataBase64: bytes.toString('base64') });
    assert.deepEqual(await host.attachmentCommit(owner), { ref: 'sonetto:' + checksum });
    const images = [local, 'sonetto:' + checksum].map(ref => ({ ref, fileName, mime, bytes: bytes.length }));
    const ack = await host.action({ type: 'sendText', sessionId: host.sessionId, commandId: randomUUID(), payload: { text: 'legacy', attachments: images } });
    assert.equal(ack.status, 'accepted'); assert.deepEqual(stub.posts[0].images,
      images.map(() => ({ data: bytes.toString('base64'), mimeType: mime, name: fileName })));
    // Only the new managed route restricts ref shape and row targets.
    stub.originals.rows.set('legacy-original', { bytes, mediaType: 'image/png' });
    const params = { sessionId: host.sessionId, ref: 'legacy-original', offset: 0, limit: 4 };
    const read = await host.attachmentRead(params);
    assert.equal(read.mediaType, 'image/png'); assert.equal(read.totalBytes, bytes.length);
    assert.deepEqual(Buffer.from(read.dataBase64, 'base64'), bytes.subarray(0, 4));
    assert.deepEqual(await host.attachmentRead({ ...params, target: { rowId: 1, entityId: 'legacy-row' }, attachmentIndex: 0 }), read);
  } finally { await closeStub(stub); }
});

test('managed v4/attachment/read: sha256 original chunks reassemble, cold reopen re-reads H, scope and media fail closed', async () => {
  const stub = await startStub();
  const ref = 'sha256:' + createHash('sha256').update(fixturePng).digest('hex');
  stub.originals.rows.set(ref, { bytes: fixturePng, mediaType: 'image/png' });
  const binding = writeBinding('read', `http://127.0.0.1:${stub.server.address().port}`);
  const readParams = (fields = {}) => ({ workspace: workspaceRef(), sessionId: 'sess_' + session,
    ref, offset: 0, limit: 8, ...fields });
  const app = startAppServer({ SONETTO_FUSED_PROJECT: binding });
  try {
    await app.waitFor((m) => m.params?.phase === 'ready', 'ready');
    const chunks = [];
    let offset = 0;
    for (;;) {
      const reply = await app.request('v4/attachment/read', readParams({ offset }));
      assert.equal(reply.error, undefined);
      assert.equal(reply.result.mediaType, 'image/png');
      assert.equal(reply.result.totalBytes, fixturePng.length);
      chunks.push(Buffer.from(reply.result.dataBase64, 'base64'));
      if (reply.result.nextOffset === null) break;
      assert.equal(reply.result.nextOffset, offset + chunks.at(-1).length);
      offset = reply.result.nextOffset;
    }
    assert.deepEqual(Buffer.concat(chunks), fixturePng); // every chunk reassembles the H original
    assert.equal(stub.originals.gets, 1); // one bounded GET served all chunks from the short cache
    const requests = stub.counters.requests;
    const originals = stub.originals.gets;
    const refused = async (fields) => {
      const reply = await app.request('v4/attachment/read', readParams(fields));
      assert.ok(reply.error, JSON.stringify(fields)); assert.equal(reply.result, undefined);
    };
    await refused({ target: { rowId: 1, entityId: 'row-row' }, attachmentIndex: 0 }); // unsupported pair is refused, not ignored
    await refused({ sessionId: 'sess_' + stub.foreignSession });
    await refused({ workspace: workspaceRef(otherWorkspace) });
    await refused({ ref: 'sonetto:staged:' + randomUUID() }); // staged refs never authorize a sent-image preview
    await refused({ ref: 'sha256:' + '0'.repeat(64) }); // well-formed ref not admitted to this session (H 404)
    await refused({ limit: 512 * 1024 + 1 });
    stub.originals.rows.set('sha256:' + '1'.repeat(64), { bytes: fixturePng, mediaType: 'text/plain' });
    await refused({ ref: 'sha256:' + '1'.repeat(64) }); // non-image originals are not previewed
    stub.originals.rows.set('sha256:' + '2'.repeat(64),
      { bytes: Buffer.alloc(0), contentLength: 20 * 1024 * 1024 + 1, mediaType: 'image/png' });
    await refused({ ref: 'sha256:' + '2'.repeat(64) }); // declared bytes exceed the upstream image preview cap
    assert.equal(stub.originals.gets, originals + 3); // only malformed originals in the bound root reach H's original-file endpoint
    assert.equal(stub.counters.requests, requests + 5); // the foreign UUID checks both the ordinary-task and branch directories
    stub.originals.rows.delete(ref);
    await refused({}); // H no longer authorizes opening this original
    await refused({ offset: 8 }); // a rejected new read cannot expose the earlier continuation
    stub.originals.rows.set(ref, { bytes: fixturePng, mediaType: 'image/png' });
  } finally { await app.stop(); }
  const fresh = startAppServer({ SONETTO_FUSED_PROJECT: binding });
  try {
    await fresh.waitFor((m) => m.params?.phase === 'ready', 'fresh ready');
    const stale = await fresh.request('v4/attachment/read', readParams({ offset: 8 }));
    assert.equal(stale.error?.code, -32602); // a continuation cannot reuse a previous process's buffer
    const before = stub.originals.gets;
    const reply = await fresh.request('v4/attachment/read', readParams());
    assert.equal(reply.error, undefined);
    assert.deepEqual(Buffer.from(reply.result.dataBase64, 'base64'), fixturePng.subarray(0, 8));
    assert.equal(stub.originals.gets, before + 1); // cold reopen reads the H original again
  } finally { await fresh.stop(); await closeStub(stub); }
});

test('v4/command switchModelConfig: one H CAS POST, next frame follows the H version, stale/invalid/H 409 stay no false accept', async () => {
  const stub = await startStub();
  const app = startAppServer({ SONETTO_FUSED_PROJECT: writeBinding('model', `http://127.0.0.1:${stub.server.address().port}`) });
  try {
    await app.waitFor((m) => m.method === 'startup/storageState' && m.params?.phase === 'ready', 'startup ready');
    const sub = await app.request('v4/conversation/subscribe', subscribeParams('conversation/sess_' + session));
    const frames = (matches) => app.waitFor((m) => m.method === 'v4/conversation/frame'
      && m.params?.subscriptionId === sub.result.ack.subscriptionId && matches(m.params), 'model frame');
    const first = (await frames(() => true)).params.frame.payload.snapshot;
    assert.equal(first.config.modelSelection.providerId, 'project-gateway'); // native-visible provider, not H's catalog provider
    assert.equal(first.config.modelSelection.modelId, 'stub-model');
    assert.equal(first.availability.switchModelConfig.allowed, true);
    const choice = (model, thought = 'high', provider = 'project-gateway') => ({ provider, model, thought });
    const command = (baseRevision, payload = choice('stub-model-alt')) =>
      ({ ...commandEnvelope(randomUUID(), 'switchModelConfig', payload), baseRevision });
    const switched = await app.request('v4/command', command(first.revision));
    assert.equal(switched.result?.status, 'accepted');
    assert.equal(stub.modelPosts.length, 1); // the bound command submits exactly once
    assert.deepEqual(Object.keys(stub.modelPosts[0]).sort(), ['choice', 'expectedVersion']);
    assert.equal(stub.modelPosts[0].expectedVersion, '1');
    assert.deepEqual(stub.modelPosts[0].choice, { provider: 'sonetto', model: 'stub-model-alt', level: 'high' });
    const alt = await frames((params) => params.deliveryKind === 'online'
      && params.frame?.payload?.snapshot?.config?.modelSelection?.modelId === 'stub-model-alt');
    assert.ok(alt.params.frame.payload.snapshot.revision > first.revision); // next seq comes from the H object, not local optimism
    const altRevision = alt.params.frame.payload.snapshot.revision;
    const back = await app.request('v4/command', command(altRevision, choice('stub-model')));
    assert.equal(back.result?.status, 'accepted');
    assert.equal(stub.modelPosts.length, 2);
    assert.notEqual(stub.modelPosts[1].expectedVersion, stub.modelPosts[0].expectedVersion); // CAS version follows the rotated H version
    const restored = await frames((params) => params.deliveryKind === 'online'
      && params.frame?.payload?.snapshot?.config?.modelSelection?.modelId === 'stub-model');
    const current = restored.params.frame.payload.snapshot.revision;
    const old = await app.request('v4/command', command(first.revision));
    assert.equal(old.result?.status, 'stale'); // stale window: no write attempt
    assert.equal(stub.modelPosts.length, 2);
    for (const payload of [choice('unknown-model'), choice('stub-model-alt', 'max'), choice('stub-model-alt', 'high', 'other-provider')]) {
      const invalid = await app.request('v4/command', command(current, payload));
      assert.equal(invalid.result?.status, 'rejected');
    }
    assert.equal(stub.modelPosts.length, 2); // invalid selections never reach H
    stub.modelFailures.push({ status: 409, code: 'model_selection_stale' });
    const hStale = await app.request('v4/command', command(current));
    assert.equal(hStale.result?.status, 'stale'); // H CAS 409 is the stale window, not a false accept
    stub.modelFailures.push({ status: 409, code: 'model_unavailable' });
    const unavailable = await app.request('v4/command', command(current));
    assert.equal(unavailable.result?.status, 'rejected');
    assert.equal(unavailable.result?.reasonCode, 'model_unavailable');
    stub.modelFailures.push({ status: 200, receipt: 'same-version' });
    const unconfirmed = await app.request('v4/command', command(current));
    assert.equal(unconfirmed.result, undefined);
    assert.equal(unconfirmed.error?.code, -32603); // a 200 without a rotated receipt is not accepted
    assert.equal(stub.modelPosts.length, 5); // both H errors and the bad receipt took one POST each, never a retry loop
    const unsupported = await app.request('v4/command', commandEnvelope(randomUUID(), 'pauseGoal', {}));
    assert.equal(unsupported.error?.code, -32602); // every other command type still fails closed
    assert.equal(stub.modelPosts.length, 5);
    assert.equal(stub.posts.length, 0); // model selection never becomes a chat message
  } finally { await app.stop(); await closeStub(stub); }
  assert.equal(existsSync(sentinel), false);
});

test('plan decisions distinguish the native selected option, typed literal and legacy single answer',async()=>{
  for(const [content,decision] of [
    [{answer:'approve',answer_0:'approve',answers:{question:'approve'},selectedOption:'approve'},'approve'],
    [{answer:'approve',answer_0:'approve',answers:{question:'approve'}},'reject'],
    [{answer:'approve'},'approve'],
  ]) {
    const plan={turnId:turn.id,activityId:'fixture-plan',name:'ExitPlanMode',plan:'# Current',status:'pending_review'};
    const stub=await startStub({plans:[plan]});
    const app=startAppServer({SONETTO_FUSED_PROJECT:writeBinding('decision-source',`http://127.0.0.1:${stub.server.address().port}`)});
    try {
      await app.waitFor(m=>m.params?.phase==='ready','startup');
      const result=await app.request('v4/command',commandEnvelope(randomUUID(),'resolveInteraction',{
        interactionId:'plan:'+plan.activityId,answer:{action:'accept',content}}));
      assert.equal(result.result?.status,'accepted');
      assert.equal(stub.decisions.length,1);
      assert.equal(stub.decisions[0].decision,decision);
      assert.equal(stub.decisions[0].feedback,decision==='reject'?'approve':undefined);
    } finally {await app.stop();await closeStub(stub);}
  }
});

test('v4/command resolveInteraction: plan/approval hit one H POST; preview 409, stale 409 and settled plan stay distinct', async () => {
  const plan = { turnId: turn.id, activityId: 'activity-stub-plan', name: 'stub plan',
    plan: 'step 1', status: 'pending_review' };
  const approval = (id) => ({ id, sessionId: session, turnId: turn.id, version: 'v1', status: 'pending',
    kind: 'command', command: 'npm test', explanation: 'run tests', createdAt: 1 });
  const stub = await startStub({ plans: [plan],
    approvals: ['allow-approval', 'preview-approval', 'stale-approval'].map(approval) });
  const app = startAppServer({ SONETTO_FUSED_PROJECT: writeBinding('resolve', `http://127.0.0.1:${stub.server.address().port}`) });
  try {
    await app.waitFor((m) => m.method === 'startup/storageState' && m.params?.phase === 'ready', 'startup ready');
    const sub = await app.request('v4/conversation/subscribe', subscribeParams('conversation/sess_' + session));
    const initial = await app.waitFor((m) => m.method === 'v4/conversation/frame'
      && m.params?.subscriptionId === sub.result.ack.subscriptionId, 'initial');
    const pending = initial.params.frame.payload.snapshot.pendingInteractions.map((item) => item.interactionId);
    const planId = pending.find((id) => id.startsWith('plan:'));
    const [allowId, previewId, staleId] = pending.filter((id) => id.startsWith('approval:')).sort();
    assert.equal(planId, 'plan:' + plan.activityId); // id comes from the projection, not the window
    const planCommandId = randomUUID();
    const feedback='approve only after every failing test passes';
    const planAck = await app.request('v4/command', commandEnvelope(planCommandId, 'resolveInteraction',
      { interactionId: planId, answer: { action: 'accept', content: { answers:{question:feedback},answer_0:feedback,answer:feedback } } }));
    assert.equal(planAck.result?.status, 'accepted');
    assert.deepEqual(stub.decisions, [{ requestId: planCommandId, decision: 'reject',feedback,
      expectedStatus: 'pending_review' }]);
    const allowAck = await app.request('v4/command', commandEnvelope(randomUUID(), 'resolveInteraction',
      { interactionId: allowId, answer: { optionId: 'allowOnce' } }));
    assert.equal(allowAck.result?.status, 'accepted');
    assert.deepEqual(stub.approvalPosts, [{ id: allowId.slice('approval:'.length),
      body: { sessionId: session, version: 'v1', decision: 'approve' } }]);
    const previewAck = await app.request('v4/command', commandEnvelope(randomUUID(), 'resolveInteraction',
      { interactionId: previewId, answer: { optionId: 'allowOnce' } }));
    assert.equal(previewAck.result?.status, 'rejected');
    assert.equal(previewAck.result?.reasonCode, 'approval_preview_unavailable'); // H preview 409, not stale
    const staleAck = await app.request('v4/command', commandEnvelope(randomUUID(), 'resolveInteraction',
      { interactionId: staleId, answer: { optionId: 'deny' } }));
    assert.equal(staleAck.result?.status, 'stale'); // H version/already-handled 409 stays stale
    const settled = await app.request('v4/command', commandEnvelope(randomUUID(), 'resolveInteraction',
      { interactionId: planId, answer: { action: 'accept', content: { answer: 'approve' } } }));
    assert.equal(settled.result?.status, 'stale'); // decided elsewhere: H refused, no local fallback
    assert.equal(stub.decisions.length, 2);
    const unknown = await app.request('v4/command', commandEnvelope(randomUUID(), 'resolveInteraction',
      { interactionId: 'plan:not-in-projection', answer: { action: 'accept', content: { answer: 'approve' } } }));
    assert.equal(unknown.result?.status, 'stale');
    assert.equal(stub.decisions.length, 2);
    const wrongWorkspace = await app.request('v4/command', { ...commandEnvelope(randomUUID(), 'resolveInteraction',
      { interactionId: allowId, answer: { optionId: 'allowOnce' } }), workspace: workspaceRef(otherWorkspace) });
    assert.equal(wrongWorkspace.error?.code, -32602);
    const wrongSession = await app.request('v4/command', { ...commandEnvelope(randomUUID(), 'resolveInteraction',
      { interactionId: allowId, answer: { optionId: 'allowOnce' } }), sessionId: 'sess_' + randomUUID() });
    assert.equal(wrongSession.error?.code, -32602);
    assert.equal(stub.approvalPosts.length, 3); // allow + preview + stale only: no POST from wrong bindings
    assert.equal(stub.posts.length, 0); // no decision path turns into a chat message
  } finally { await app.stop(); await closeStub(stub); }
  assert.equal(existsSync(sentinel), false);
});

test('ordinary approval: approval-only changes drive online, preview gates approve, disappearance clears binding', async () => {
  const approvalRow = (id, overrides = {}) => ({ id, sessionId: session, turnId: turn.id, version: 'v1',
    status: 'pending', kind: 'command', command: 'npm test', workdir: '.', explanation: '运行测试',
    active: true, createdAt: 500, ...overrides });
  const stub = await startStub({ approvals: [approvalRow(randomUUID(), { canApprove: false, canDeny: false })] });
  const app = startAppServer({ SONETTO_FUSED_PROJECT: writeBinding('ordinary', `http://127.0.0.1:${stub.server.address().port}`) });
  try {
    await app.waitFor((m) => m.method === 'startup/storageState' && m.params?.phase === 'ready', 'startup ready');
    const sub = await app.request('v4/conversation/subscribe', subscribeParams('conversation/sess_' + session));
    const frames = (matches) => app.waitFor((m) => m.method === 'v4/conversation/frame'
      && m.params?.subscriptionId === sub.result.ack.subscriptionId && matches(m.params), 'approval frame');
    const optionsOf = (snapshot, id) => snapshot.pendingInteractions
      .find((item) => item.interactionId === 'approval:' + id)?.payload.options.map((option) => option.optionId);
    const initial = (await frames((params) => params.deliveryKind === 'initial')).params.frame.payload.snapshot;
    assert.deepEqual(initial.pendingInteractions, []); // both decisions unavailable: no empty card
    const noPreview = approvalRow(randomUUID(), { canApprove: false, canDeny: true });
    const ordinary = approvalRow(randomUUID(), { canApprove: true, canDeny: true });
    stub.approvals.rows.push(noPreview, ordinary);
    const appeared = (await frames((params) => params.deliveryKind === 'online'
      && params.frame.payload.snapshot.pendingInteractions.length === 2)).params.frame.payload.snapshot;
    assert.equal(appeared.revision, initial.revision + 1); // the approval list alone moved the revision
    assert.deepEqual(appeared.rows, initial.rows); // the existing turn projection is untouched
    assert.deepEqual(optionsOf(appeared, noPreview.id), ['deny']); // no preview: approve is not offered
    assert.deepEqual(optionsOf(appeared, ordinary.id), ['allowOnce', 'deny']); // other ordinary approvals unchanged
    const denied = await app.request('v4/command', commandEnvelope(randomUUID(), 'resolveInteraction',
      { interactionId: 'approval:' + noPreview.id, answer: { optionId: 'deny' } }));
    assert.equal(denied.result?.status, 'accepted');
    assert.deepEqual(stub.approvalPosts.at(-1), { id: noPreview.id,
      body: { sessionId: session, version: 'v1', decision: 'deny' } });
    const regained = approvalRow(noPreview.id, { version: 'v2', canApprove: true, canDeny: true });
    stub.approvals.rows = stub.approvals.rows.map((row) => row.id === noPreview.id ? regained : row);
    const upgraded = (await frames((params) => params.deliveryKind === 'online'
      && params.frame.payload.snapshot.pendingInteractions.some((item) => item.interactionId === 'approval:' + noPreview.id
        && item.payload.options.length === 2))).params.frame.payload.snapshot;
    assert.deepEqual(optionsOf(upgraded, ordinary.id), ['allowOnce', 'deny']); // permission changes stay scoped
    const allowed = await app.request('v4/command', commandEnvelope(randomUUID(), 'resolveInteraction',
      { interactionId: 'approval:' + noPreview.id, answer: { optionId: 'allowOnce' } }));
    assert.equal(allowed.result?.status, 'accepted');
    assert.deepEqual(stub.approvalPosts.at(-1), { id: noPreview.id,
      body: { sessionId: session, version: 'v2', decision: 'approve' } }); // binding/version match the online frame
    stub.approvals.malformed = true; // malformed payload is not an authoritative empty list
    await new Promise((resolve) => setTimeout(resolve, 1300)); // cross the 1s approval cache window
    assert.equal(app.messages.some((message) => message.method === 'v4/conversation/frame'
      && message.params?.deliveryKind === 'online'
      && message.params.frame.payload.snapshot.pendingInteractions.every((item) => item.interactionId !== 'approval:' + noPreview.id)), false);
    stub.approvals.malformed = false;
    stub.approvals.rows = stub.approvals.rows.filter((row) => row.id !== noPreview.id);
    const removed = (await frames((params) => params.deliveryKind === 'online'
      && params.frame.payload.snapshot.pendingInteractions.every((item) => item.interactionId !== 'approval:' + noPreview.id)))
      .params.frame.payload.snapshot;
    assert.deepEqual(optionsOf(removed, ordinary.id), ['allowOnce', 'deny']);
    const vanished = await app.request('v4/command', commandEnvelope(randomUUID(), 'resolveInteraction',
      { interactionId: 'approval:' + noPreview.id, answer: { optionId: 'deny' } }));
    assert.equal(vanished.result?.status, 'stale'); // a removed card has no clickable binding
    assert.equal(stub.approvalPosts.length, 2);
    assert.equal(stub.posts.length, 0);
  } finally { await app.stop(); await closeStub(stub); }
  assert.equal(existsSync(sentinel), false);
});

function approvalFixture(overrides = {}) {
  return { id: randomUUID(), sessionId: session, turnId: turn.id, version: randomUUID(), status: 'pending',
    risk: 'overwrite', command: 'synthetic approval', canApprove: true, canDeny: true, ...overrides };
}

const approvalEnvelope = (approval, optionId, commandId = randomUUID()) =>
  commandEnvelope(commandId, 'resolveInteraction', { interactionId: 'approval:' + approval.id, answer: { optionId } });

async function approvalFrame(app) {
  await app.waitFor(m => m.method === 'startup/storageState' && m.params?.phase === 'ready', 'startup ready');
  const sub = await app.request('v4/conversation/subscribe', subscribeParams('conversation/sess_' + session));
  const initial = await app.waitFor(m => m.method === 'v4/conversation/frame'
    && m.params?.subscriptionId === sub.result.ack.subscriptionId, 'initial');
  return initial.params.frame.payload.snapshot;
}

async function approvalQuery(app, commandId) {
  const response = await app.request('v4/commands/query', { commands: [{ sessionId: 'sess_' + session, commandId }] });
  return response.result.results[0].result;
}

test('ordinary approval: a summary arriving before the scoped list stays non-interactive', async () => {
  const approval = approvalFixture({ canApprove: false });
  const stub = await startStub();
  const app = startAppServer({ SONETTO_FUSED_PROJECT: writeBinding('approval-summary-first', `http://127.0.0.1:${stub.server.address().port}`) });
  try {
    const initial = await approvalFrame(app);
    stub.approvals.summaries.push({ id: approval.id, job: approval.turnId, name: approval.risk,
      summary: 'summary before list', created: 1, sessionId: session, version: approval.version, canApprove: false, canDeny: true });
    stub.approvals.unavailable = true;
    const readOnline = (matches) => app.waitFor(m => m.method === 'v4/conversation/frame' &&
      m.params?.deliveryKind === 'online' && matches(m.params.frame.payload.snapshot), 'approval snapshot');
    const summary = await readOnline(view => view.revision > initial.revision);
    assert.deepEqual(summary.params.frame.payload.snapshot.pendingInteractions, []);
    const reads = stub.approvals.lists.length;
    // Drive the actual stdio reader until it has observed one failed scoped request.
    for (let retry = 0; stub.approvals.lists.length === reads && retry < 30; retry++) {
      const result = await app.request('v4/conversation/resync', { subscriptionId: summary.params.subscriptionId });
      assert.ok(result.result);
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.ok(stub.approvals.lists.length > reads);
    const bare = await app.request('v4/command', commandEnvelope(randomUUID(), 'resolveInteraction',
      { interactionId: approval.id, answer: { optionId: 'deny' } }));
    assert.equal(bare.result?.status, 'stale');
    assert.deepEqual(stub.approvalPosts, []);
    stub.approvals.rows = [approval];
    stub.approvals.unavailable = false;
    const ready = await readOnline(view => view.pendingInteractions.length > 0);
    const [card, ...rest] = ready.params.frame.payload.snapshot.pendingInteractions;
    assert.deepEqual(rest, []);
    assert.equal(card.interactionId, 'approval:' + approval.id);
    assert.deepEqual(card.payload.options.map(option => option.optionId), ['deny']);
    assert.ok(app.messages.every(m => m.method !== 'v4/conversation/frame' ||
      m.params.frame.payload.snapshot.pendingInteractions.every(item => item.interactionId !== approval.id)));
    assert.equal((await app.request('v4/command', approvalEnvelope(approval, 'allowOnce'))).result?.status, 'rejected');
    const deny = approvalEnvelope(approval, 'deny');
    assert.equal((await app.request('v4/command', deny)).result?.status, 'accepted');
    assert.equal((await app.request('v4/command', deny)).result?.status, 'accepted');
    assert.deepEqual(stub.approvalPosts, [{ id: approval.id,
      body: { sessionId: session, version: approval.version, decision: 'deny' } }]);
  } finally { await app.stop(); await closeStub(stub); }
});

test('ordinary approval: one POST after a concurrent replay, scoped recovery of a lost reply, and cold reopen', async () => {
  const approval = approvalFixture();
  const foreign = approvalFixture({ sessionId: randomUUID() });
  const phone = approvalFixture({ kind: 'phone_approval' });
  const phoneRisk = approvalFixture({ risk: 'phone_guarded_click' });
  const stub = await startStub({ approvals: [approval, foreign, phone, phoneRisk] });
  const binding = writeBinding('approval-cold-open', `http://127.0.0.1:${stub.server.address().port}`);
  const launch = () => startAppServer({ SONETTO_FUSED_PROJECT: binding });
  let app = launch();
  try {
    const initial = await approvalFrame(app);
    assert.deepEqual(initial.pendingInteractions.map(item => item.interactionId), ['approval:' + approval.id]);
    assert.ok(stub.approvals.lists.length > 0);
    for (const scope of stub.approvals.lists) assert.deepEqual(scope, { sessionId: session, includePhone: 'false' });

    stub.approvals.replies.set(approval.id, { lost: true, remove: true, detail: { ...approval, status: 'consumed' } });
    const envelope = approvalEnvelope(approval, 'allowOnce');
    const [first, replay] = await Promise.all([
      app.request('v4/command', envelope), app.request('v4/command', envelope),
    ]);
    assert.equal(first.result?.status, 'accepted');
    assert.deepEqual(replay.result, first.result);
    assert.deepEqual(await approvalQuery(app, envelope.commandId), first.result);
    assert.deepEqual(stub.approvalPosts, [{ id: approval.id,
      body: { sessionId: approval.sessionId, version: approval.version, decision: 'approve' } }]);
    assert.deepEqual(stub.approvals.reads, [{ id: approval.id, sessionId: approval.sessionId, turnId: approval.turnId }]);
    const changed = await app.request('v4/command', approvalEnvelope(approval, 'deny', envelope.commandId));
    assert.equal(changed.result?.status, 'stale');
    assert.equal(changed.result?.reasonCode, 'approval_identity_mismatch');
    assert.equal(stub.approvalPosts.length, 1);
    assert.deepEqual(stub.gets, []);
    assert.deepEqual(stub.posts, []);

    await app.stop();
    app = launch();
    const reopened = await approvalFrame(app);
    assert.equal(reopened.sessionId, initial.sessionId);
    assert.ok(reopened.rows.window.some(row => row.turnId === turn.id));
    assert.deepEqual(reopened.pendingInteractions, []);
    assert.equal((await app.request('v4/command', envelope)).result?.status, 'stale');
    assert.equal(stub.approvalPosts.length, 1);
  } finally { await app.stop(); await closeStub(stub); }
});

test('ordinary approval: a pending or unreadable result stays unknown until the original decline is recorded', async () => {
  const approval = approvalFixture({ canApprove: false });
  const stub = await startStub({ approvals: [approval] });
  const app = startAppServer({ SONETTO_FUSED_PROJECT: writeBinding('approval-unknown', `http://127.0.0.1:${stub.server.address().port}`) });
  try {
    await approvalFrame(app);
    const unavailable = await app.request('v4/command', approvalEnvelope(approval, 'allowOnce'));
    assert.equal(unavailable.result?.status, 'rejected');
    assert.equal(unavailable.result?.reasonCode, 'approval_preview_unavailable');
    assert.deepEqual(stub.approvalPosts, []);

    stub.approvals.replies.set(approval.id, { lost: true });
    const envelope = approvalEnvelope(approval, 'deny');
    // An unrelated message with the same command ID must never serve as approval proof.
    stub.messages.set(envelope.commandId, { ...turn, sessionId: session, requestId: envelope.commandId });
    const original = await app.request('v4/command', envelope);
    assert.equal(original.error?.code, -32603);
    assert.equal(await approvalQuery(app, envelope.commandId), 'unknown');
    stub.approvals.details.set(approval.id, { status: 'unreadable' });
    assert.equal((await app.request('v4/command', envelope)).error?.code, -32603);
    stub.approvals.details.set(approval.id, { ...approval, status: 'denied' });
    const recovered = await approvalQuery(app, envelope.commandId);
    assert.equal(recovered.status, 'accepted');
    assert.equal(recovered.commandId, envelope.commandId);
    assert.deepEqual(stub.approvalPosts, [{ id: approval.id,
      body: { sessionId: session, version: approval.version, decision: 'deny' } }]);
    assert.equal(stub.approvals.reads.length, 4);
    for (const scope of stub.approvals.reads) assert.deepEqual(scope, { id: approval.id, sessionId: session, turnId: turn.id });
    assert.deepEqual(stub.gets, []);
    assert.deepEqual(stub.posts, []);
  } finally { await app.stop(); await closeStub(stub); }
});

test('ordinary approval: stale, opposite, expired, and mismatched details cannot confirm a decision', async () => {
  const cases = [
    { result: { status: 'denied' }, reply: { status: 409, error: 'approval_stale' }, option: 'deny', reason: 'approval_stale' },
    { result: { status: 'denied' }, option: 'allowOnce', reason: 'approval_stale' },
    { result: { status: 'expired' }, option: 'allowOnce', reason: 'approval_stale' },
    { result: { status: 'approved', version: 'different-version' }, option: 'allowOnce', reason: 'approval_identity_mismatch' },
    { result: { status: 'approved', sessionId: randomUUID() }, option: 'allowOnce', reason: 'approval_identity_mismatch' },
    { result: { status: 'approved', turnId: randomUUID() }, option: 'allowOnce', reason: 'approval_identity_mismatch' },
    { result: { status: 'approved', id: randomUUID() }, option: 'allowOnce', reason: 'approval_identity_mismatch' },
    { result: { status: 'approved', kind: 'phone_approval' }, option: 'allowOnce', reason: 'approval_identity_mismatch' },
  ].map(item => ({ ...item, approval: approvalFixture() }));
  const stub = await startStub({ approvals: cases.map(item => item.approval) });
  const app = startAppServer({ SONETTO_FUSED_PROJECT: writeBinding('approval-exact', `http://127.0.0.1:${stub.server.address().port}`) });
  try {
    await approvalFrame(app);
    for (const { approval, result, reply = { lost: true }, option, reason } of cases) {
      stub.approvals.replies.set(approval.id, { ...reply, detail: { ...approval, ...result } });
      const envelope = approvalEnvelope(approval, option);
      const resultAck = (await app.request('v4/command', envelope)).result;
      assert.equal(resultAck?.status, 'stale');
      assert.equal(resultAck?.reasonCode, reason);
      assert.deepEqual(await approvalQuery(app, envelope.commandId), resultAck);
    }
    const invalidAck = approvalFixture();
    stub.approvals.rows.push(invalidAck);
    await app.waitFor(m => m.method === 'v4/conversation/frame'
      && m.params.frame.payload.snapshot.pendingInteractions.some(item => item.interactionId === 'approval:' + invalidAck.id),
      'approval with malformed success response');
    stub.approvals.replies.set(invalidAck.id, { body: { ...invalidAck, status: 'approved', version: 'wrong' } });
    const command = approvalEnvelope(invalidAck, 'allowOnce');
    assert.equal((await app.request('v4/command', command)).error?.code, -32603);
    assert.equal(await approvalQuery(app, command.commandId), 'unknown');
    assert.deepEqual(stub.approvalPosts.map(item => item.id), [...cases.map(item => item.approval.id), invalidAck.id]);
    const goodReads = [...cases.map(item => item.approval), invalidAck, invalidAck].map(row =>
      ({ id: row.id, sessionId: session, turnId: turn.id }));
    assert.deepEqual(stub.approvals.reads, goodReads);
    assert.deepEqual(stub.gets, []);
    assert.deepEqual(stub.posts, []);
  } finally { await app.stop(); await closeStub(stub); }
});

test('team resource wait: the same task follows a late source anchor and cold reopen', { timeout: 35000 }, async () => {
  const requestId = randomUUID();
  const stub = await startStub();
  const task = { title: 'Focus Summary', employee: 'gura', requestId, review: 'blocked',
    resourceWait: { stages: ['implement'] } };
  stub.team.snapshot = { tasks: [task] };
  const binding = writeBinding('team-wait', `http://127.0.0.1:${stub.server.address().port}`);
  const launch = () => startAppServer({ SONETTO_FUSED_PROJECT: binding });
  let app = launch();
  const waitingRows = view => view.rows.window.filter(row => row.kind === 'assistantText' && row.text.includes('等待资源'));
  const online = (matches, label, ms) => app.waitFor(m => m.method === 'v4/conversation/frame'
    && m.params?.deliveryKind === 'online' && matches(m.params.frame.payload.snapshot), label, ms);
  try {
    const initial = await approvalFrame(app);
    assert.equal(stub.team.reads, 1);
    assert.deepEqual(waitingRows(initial).map(row => row.turnId), ['team-surface']);
    stub.team.details = [{ sourceSessionId: session, sonetto: {
      taskId: randomUUID(), generation: 7, requestId, sourceTurnId: turn.id,
    } }];
    // No change to the workbench payload. The real detail cache expires and the recovered anchor alone updates the frame.
    const moved = (await online(view => waitingRows(view).some(row => row.turnId === turn.id),
      'late resource wait anchor', 22000)).params.frame.payload.snapshot;
    assert.ok(moved.revision > initial.revision);
    const [anchored, ...duplicates] = waitingRows(moved);
    assert.deepEqual(duplicates, []);
    assert.equal(anchored.productTurnId, turn.id);
    await app.stop();
    app = launch();
    const reopened = await approvalFrame(app);
    assert.equal(reopened.sessionId, initial.sessionId);
    assert.deepEqual(waitingRows(reopened), [anchored]);

    stub.team.snapshot = { tasks: [{ ...task, resourceWait: undefined }] };
    const resumed = (await online(view => waitingRows(view).length === 0, 'resource wait cleared')).params.frame.payload.snapshot;
    assert.equal(resumed.rows.window.find(row => row.rowId === anchored.rowId)?.text, 'Focus Summary · gura · blocked');
    assert.deepEqual(stub.posts, []);
    assert.deepEqual(stub.approvalPosts, []);
  } finally { await app.stop(); await closeStub(stub); }
});

test('team resource wait: invalid fields and terminal tasks keep their ordinary status', async () => {
  const stub = await startStub();
  const task = (title, resourceWait, review = 'blocked') => ({ title, resourceWait, employee: 'gura', review, requestId: randomUUID() });
  stub.team.snapshot = { tasks: [
    task('old', undefined),
    task('empty', { stages: [] }),
    task('unknown', { stages: ['unsupported'] }),
    task('duplicate', { stages: ['implement', 'implement'] }),
    task('incompatible', { stages: ['plan', 'implement'] }),
    task('unrecognised shape', { stages: ['plan'], reason: 'unexpected' }),
    task('terminal', { stages: ['replan'] }, 'cancelled'),
    task('state conflict', { stages: ['implement'] }, 'in_progress'),
    task('active', { stages: ['replan'] }, 'in_progress'),
  ] };
  const app = startAppServer({ SONETTO_FUSED_PROJECT: writeBinding('team-wait-invalid', `http://127.0.0.1:${stub.server.address().port}`) });
  try {
    const view = await approvalFrame(app);
    const summary = view.rows.window.find(row => row.turnId === 'team-surface').text;
    assert.deepEqual(summary.split('\n'), [
      'old · gura · blocked', 'empty · gura · blocked', 'unknown · gura · blocked', 'duplicate · gura · blocked',
      'incompatible · gura · blocked', 'unrecognised shape · gura · blocked', 'terminal · gura · cancelled',
      'state conflict · gura · in_progress', 'active · gura · in_progress · 等待资源',
    ]);
  } finally { await app.stop(); await closeStub(stub); }
});

test('v4/command stop: one H cancel for the bound active turn; wrong target or binding has no side effect', async () => {
  const runningTurn = { ...turn, id: randomUUID(), position: 2, message: 'run', reply: null, final: undefined,
    status: 'running' };
  const stub = await startStub({ turns: [runningTurn] });
  const app = startAppServer({ SONETTO_FUSED_PROJECT: writeBinding('stopcmd', `http://127.0.0.1:${stub.server.address().port}`) });
  try {
    await app.waitFor((m) => m.method === 'startup/storageState' && m.params?.phase === 'ready', 'startup ready');
    const sub = await app.request('v4/conversation/subscribe', subscribeParams('conversation/sess_' + session));
    const initial = await app.waitFor((m) => m.method === 'v4/conversation/frame'
      && m.params?.subscriptionId === sub.result.ack.subscriptionId, 'initial');
    const activeId = initial.params.frame.payload.snapshot.control.activeWorks[0]?.foregroundExecutionId;
    assert.equal(activeId, runningTurn.id); // target from the projection, not a guessed id
    const ack = await app.request('v4/command', commandEnvelope(randomUUID(), 'stop',
      { expectedForegroundExecutionId: activeId }));
    assert.equal(ack.result?.status, 'accepted');
    assert.deepEqual(stub.cancels, [activeId]); // exactly one cancel POST
    const wrongTarget = await app.request('v4/command', commandEnvelope(randomUUID(), 'stop',
      { expectedForegroundExecutionId: randomUUID() }));
    assert.equal(wrongTarget.result?.status, 'stale'); // no second cancel for a foreign or old target
    assert.deepEqual(stub.cancels, [activeId]);
    const wrongWorkspace = await app.request('v4/command', { ...commandEnvelope(randomUUID(), 'stop',
      { expectedForegroundExecutionId: activeId }), workspace: workspaceRef(otherWorkspace) });
    assert.equal(wrongWorkspace.error?.code, -32602);
    assert.deepEqual(stub.cancels, [activeId]);
    assert.equal(stub.counters.sessionsGets, 0); // explicit owned=1 path reads no session list
    assert.equal(stub.posts.length, 0); // stop never becomes a chat message
  } finally { await app.stop(); await closeStub(stub); }
  assert.equal(existsSync(sentinel), false);
});

test('v4/command stop: a raced or unconfirmed cancel cannot acknowledge another outcome', async t=>{
  const activeId=randomUUID();
  const options={turns:[{...turn,id:activeId,status:'running'}]};
  const stub=await startStub(options);
  const app=startAppServer({SONETTO_FUSED_PROJECT:writeBinding('stop-receipt','http://127.0.0.1:'+stub.server.address().port)});
  t.after(async()=>{await app.stop();await closeStub(stub);});
  await app.waitFor(m=>m.method==='startup/storageState' && m.params?.phase==='ready','startup ready');
  const outcomes=[
    ...['completed','failed','interrupted'].map(status=>[{id:activeId,sessionId:session,status},'stale']),
    ...['queued','running','unknown'].map(status=>[{id:activeId,sessionId:session,status},'unconfirmed']),
    [{id:randomUUID(),sessionId:session,status:'cancelled'},'unconfirmed'],
    [{id:activeId,sessionId:randomUUID(),status:'cancelled'},'unconfirmed'],
    [{id:activeId,status:'cancelled'},'unconfirmed'],
  ];
  for(const [receipt,expected] of outcomes) {
    options.cancelReceipt=receipt;
    const before=stub.cancels.length;
    const ack=await app.request('v4/command',commandEnvelope(randomUUID(),'stop',{expectedForegroundExecutionId:activeId}));
    if(expected==='unconfirmed') assert.equal(ack.error?.code,-32603);
    else assert.equal(ack.result?.status,expected);
    assert.deepEqual(stub.cancels.slice(before),[activeId]);
  }
});

test('v4/command stop: authority activeTurnId picks the original unowned turn; authority-only change emits a frame', async () => {
  const original = { ...turn, id: randomUUID(), position: 2, status: 'running', reply: null, owned: undefined };
  const mirror = { ...turn, id: randomUUID(), position: 1, status: 'running', reply: null, owned: undefined };
  const stub = await startStub({ turns: [mirror, original], sessionRow: { activeTurnId: null } });
  const app = startAppServer({ SONETTO_FUSED_PROJECT: writeBinding('active', `http://127.0.0.1:${stub.server.address().port}`) });
  try {
    await app.waitFor((m) => m.method === 'startup/storageState' && m.params?.phase === 'ready', 'startup ready');
    const sub = await app.request('v4/conversation/subscribe', subscribeParams('conversation/sess_' + session));
    const initial = await app.waitFor((m) => m.method === 'v4/conversation/frame'
      && m.params?.subscriptionId === sub.result.ack.subscriptionId, 'initial');
    assert.notEqual(initial.params.frame.payload.snapshot.control.canStop, true); // no authority yet
    stub.sessionsMode.row.activeTurnId = original.id; // only the H authority decides ownership
    const online = await app.waitFor((m) => m.method === 'v4/conversation/frame' && m.params?.deliveryKind === 'online'
      && m.params?.frame?.payload?.snapshot?.control?.activeWorks?.[0]?.foregroundExecutionId === original.id,
    'authority frame');
    assert.equal(online.params.frame.payload.snapshot.control.canStop, true);
    const stopAck = await app.request('v4/command', commandEnvelope(randomUUID(), 'stop',
      { expectedForegroundExecutionId: original.id }));
    assert.equal(stopAck.result?.status, 'accepted');
    assert.deepEqual(stub.cancels, [original.id]); // the original turn, never the mirror
    const mirrorTarget = await app.request('v4/command', commandEnvelope(randomUUID(), 'stop',
      { expectedForegroundExecutionId: mirror.id }));
    assert.equal(mirrorTarget.result?.status, 'stale'); // mirror id is not the authoritative target
    assert.deepEqual(stub.cancels, [original.id]);
  } finally { await app.stop(); await closeStub(stub); }
  assert.equal(existsSync(sentinel), false);
});

test('v4/command stop: missing, mismatched or failed session authority never creates a target', async () => {
  const original = { ...turn, id: randomUUID(), position: 2, status: 'running', reply: null, owned: undefined };
  const stub = await startStub({ turns: [original], sessionRow: { activeTurnId: randomUUID() } });
  const app = startAppServer({ SONETTO_FUSED_PROJECT: writeBinding('noauthority', `http://127.0.0.1:${stub.server.address().port}`) });
  try {
    await app.waitFor((m) => m.method === 'startup/storageState' && m.params?.phase === 'ready', 'startup ready');
    for (const label of ['mismatch', 'missing', 'failed']) {
      if (label === 'missing') stub.sessionsMode.hideBound = true;
      if (label === 'failed') stub.sessionsMode.error = true;
      const ack = await app.request('v4/command', commandEnvelope(randomUUID(), 'stop',
        { expectedForegroundExecutionId: original.id }));
      assert.equal(ack.result?.status, 'stale', label); // unknown authority is not a stop target
    }
    assert.deepEqual(stub.cancels, []);
    assert.equal(stub.posts.length, 0);
  } finally { await app.stop(); await closeStub(stub); }
  assert.equal(existsSync(sentinel), false);
});

test('managed assistant feedback and retry use only the eligible original row and H receipts', async () => {
  const primary = { ...turn, modelText: 'original answer', canRetry: true, canFeedback: true, feedback: null,
    activity: ['first segment', 'original answer'].map((output, index) => ({ id: 'assistant-' + index,
      seq: index + 1, kind: 'assistant', name: null, input: null, output,
      failed: 0, started: 1, ended: 2, duration: 1 })) };
  const mirror = { ...primary, id: randomUUID(), position: 2, owned: 0 };
  const legacy = { ...turn, id: randomUUID(), position: 3, modelText: 'old answer' };
  const stub = await startStub({ turns: [primary, mirror, legacy], queue: { autoDrain: false,
    items: [{ id: 'unsupported', text: 'queue mock', request: null, state: 'queued', created: 1, editor: null, position: 1 }] } });
  const binding = writeBinding('turn-actions', `http://127.0.0.1:${stub.server.address().port}`);
  let app = startAppServer({ SONETTO_FUSED_PROJECT: binding });
  const sessionId = 'sess_' + session;
  const ready = () => app.waitFor(m => m.params?.phase === 'ready', 'startup ready');
  try {
    await ready();
    const sub = await app.request('v4/conversation/subscribe', subscribeParams('conversation/' + sessionId));
    const frame = async predicate => (await app.waitFor(m => m.method === 'v4/conversation/frame' &&
      m.params?.subscriptionId === sub.result.ack.subscriptionId && predicate(m.params.frame.payload.snapshot),
    'turn actions frame')).params.frame.payload.snapshot;
    const first = await frame(() => true);
    const row = first.rows.window.find(item => item.kind === 'assistantText' && item.entityId === primary.id);
    const target = { rowId: row.rowId, entityId: row.entityId };
    assert.equal(row.text, 'original answer');
    assert.deepEqual(row.actions, { canRetry: true });
    assert.equal(first.rows.window.filter(item => item.kind === 'assistantText' && item.entityId).length, 1);
    assert.equal(first.availability.feedback.allowed, true);
    assert.equal(first.availability.queueEdit.allowed, false);
    assert.equal(first.availability.sendQueuedNow.allowed, false);
    assert.deepEqual(first.queue.items, []);
    const envelope = (type, payload, view = first, commandId = randomUUID()) => ({
      ...commandEnvelope(commandId, type, payload), baseRevision: view.revision, baseLogEpoch: view.logEpoch,
    });
    const like = envelope('setAssistantFeedback', { target, feedback: 'like' });
    for (const fields of [{ baseRevision: first.revision + 1 }, { baseLogEpoch: randomUUID() },
      { payload: { target: { ...target, rowId: target.rowId - 1 }, feedback: 'like' } },
      { payload: { target: { ...target, entityId: mirror.id }, feedback: 'like' } }])
      assert.equal((await app.request('v4/command', { ...like, ...fields })).result?.status, 'stale');
    assert.equal((await app.request('v4/command', { ...like, workspace: workspaceRef(otherWorkspace) })).error?.code, -32602);
    assert.equal((await app.request('v4/command', { ...like, sessionId: 'sess_' + randomUUID() })).error?.code, -32602);
    assert.equal((await app.request('v4/command', envelope('setAutoDrain', { autoDrain: true }))).error?.code, -32602);
    assert.deepEqual(stub.turnActions, []);

    assert.equal((await app.request('v4/command', like)).result?.status, 'accepted');
    const liked = await frame(view => view.rows.window.some(item => item.entityId === primary.id && item.feedback === 'like'));
    assert.equal((await app.request('v4/command', envelope('setAssistantFeedback', { target, feedback: null }, liked))).result?.status, 'accepted');
    const cleared = await frame(view => view.revision > liked.revision);
    assert.equal(cleared.rows.window.find(item => item.rowId === target.rowId).feedback, undefined);
    const retry = envelope('retryTurn', { target }, cleared);
    stub.lose.add(retry.commandId);
    assert.equal((await app.request('v4/command', retry)).error?.code, -32603);
    const receipt = () => app.request('v4/commands/query', { commands: [{ sessionId, commandId: retry.commandId }] });
    assert.equal((await receipt()).result.results[0].result.status, 'accepted');
    assert.equal((await app.request('v4/command', retry)).result?.status, 'accepted');
    assert.equal((await app.request('v4/command', { ...retry, payload: { target: { ...target, entityId: mirror.id } } })).result?.status, 'stale');
    assert.deepEqual(stub.turnActions, [
      { source: primary.id, operation: 'feedback', input: { sessionId: session, feedback: 'like' } },
      { source: primary.id, operation: 'feedback', input: { sessionId: session, feedback: null } },
      { source: primary.id, operation: 'retry', input: { sessionId: session, requestId: retry.commandId } },
    ]);
    assert.equal(stub.posts.length, 0);
    await app.stop();
    app = startAppServer({ SONETTO_FUSED_PROJECT: binding });
    await ready();
    assert.equal((await receipt()).result.results[0].result.status, 'accepted');
    assert.equal((await app.request('v4/command', retry)).result?.status, 'stale');
    assert.equal(stub.turnActions.length, 3);
  } finally { await app.stop(); await closeStub(stub); }
});

test('v4/commands/query: lost receipt read back by same id, unknown, queryUnavailable, session binding', async () => {
  const stub = await startStub();
  const app = startAppServer({ SONETTO_FUSED_PROJECT: writeBinding('query', `http://127.0.0.1:${stub.server.address().port}`) });
  try {
    await app.waitFor((m) => m.method === 'startup/storageState' && m.params?.phase === 'ready', 'startup ready');
    const commandId = randomUUID();
    stub.lose.add(commandId);
    const lost = await app.request('v4/command', sendTextEnvelope(commandId, 'lost-receipt-text'));
    assert.equal(lost.result, undefined);
    assert.equal(lost.error?.code, -32603);
    assert.deepEqual(stub.posts.map((post) => post.requestId), [commandId]);
    const back = await app.request('v4/commands/query', { commands: [{ sessionId: 'sess_' + session, commandId }] });
    assert.deepEqual(back.result.results.map((item) => item.key.commandId), [commandId]);
    assert.equal(back.result.results[0].result.commandId, commandId);
    assert.equal(back.result.results[0].result.status, 'accepted');
    assert.deepEqual(stub.gets, [commandId]);
    const unknownId = randomUUID();
    const unknown = await app.request('v4/commands/query', { commands: [{ sessionId: 'sess_' + session, commandId: unknownId }] });
    assert.equal(unknown.result.results[0].result, 'unknown');
    const failId = randomUUID();
    stub.failGet.add(failId);
    const failed = await app.request('v4/commands/query', { commands: [{ sessionId: 'sess_' + session, commandId: failId }] });
    assert.equal(failed.result.results[0].result.status, 'failed');
    assert.equal(failed.result.results[0].result.reasonCode, 'fault.command.queryUnavailable');
    assert.equal(typeof failed.result.results[0].result.revisionAtDecision, 'number');
    const getsBefore = stub.gets.length;
    const wrongKey = await app.request('v4/commands/query', { commands: [{ sessionId: 'sess_' + randomUUID(), commandId }] });
    assert.equal(wrongKey.error?.code, -32602);
    const clock = await app.request('v4/commands/query', { commands: [{ sessionId: null, commandId }], clock: true });
    assert.equal(clock.error?.code, -32602);
    assert.equal(stub.gets.length, getsBefore);
    assert.equal(stub.posts.length, 1); // no resend and no submission on the query path
  } finally { await app.stop(); await closeStub(stub); }
  assert.equal(existsSync(sentinel), false);
});

test('fixed sibling bundle: missing binding, missing bundle, broken bundle fail closed; prepare-storage first', async () => {
  const missingBinding = await failRun({ SONETTO_FUSED_PROJECT: join(profile, 'no-such-binding.json') });
  assert.equal(missingBinding.code, 1);
  assert.equal(missingBinding.stderr.trim(), 'project-bound: binding_missing');
  assert.doesNotMatch(missingBinding.stdout, /"phase":"ready"|v4\/conversation\/frame/);
  const binding = writeBinding('valid', 'http://127.0.0.1:1');
  const missingBundle = await failRun({ SONETTO_FUSED_PROJECT: binding }, noBundleRuntime);
  assert.equal(missingBundle.code, 1);
  assert.equal(missingBundle.stderr.trim(), 'project-bound: bundle_missing');
  const brokenBundle = await failRun({ SONETTO_FUSED_PROJECT: binding }, brokenBundleRuntime);
  assert.equal(brokenBundle.code, 1);
  assert.equal(brokenBundle.stderr.trim(), 'project-bound: bundle_invalid');
  assert.equal(existsSync(sentinel), false);
  const storage = startAppServer({ SONETTO_FUSED_PROJECT: join(profile, 'ignored-by-prepare.json') }, ['--prepare-storage']);
  const storagePath = await storage.waitFor((m) => m.method === 'startup/storagePath', 'storagePath');
  assert.equal(storagePath.params.path, join(dir, 'prepare-storage.db'));
  storage.child.stdin.write(JSON.stringify({ method: 'startup/storagePathReady' }) + '\n');
  await storage.waitFor((m) => m.method === 'startup/storagePrepared', 'storagePrepared');
  await storage.stop();
  assert.equal(storage.child.exitCode, 0);
});

test('staging an incompatible app-server source fails early and names missing files', async () => {
  const empty = mkdtempSync(join(tmpdir(), 'pb-empty-source-'));
  const destination = join(mkdtempSync(join(tmpdir(), 'pb-empty-stage-')), 'app-server');
  await assert.rejects(stageAppServer({ source: empty, destination, checkout: CHECKOUT }),
    (error) => /Missing app-server runtime file\(s\): .*server\.mjs/.test(error.message));
  assert.equal(existsSync(destination), false);
});

test('project model stages and terminal receipts survive a fresh stdio reader with exact model text', { timeout: 35000 }, async () => {
  const body = 'Vertin · 任务完成\n\n    indented Markdown  ';
  const model = { id:'sdk/model/1/1', seq:1, kind:'model', name:null, input:null,
    output:null, failed:null, started:10, ended:null, duration:null };
  const current = { ...turn, status:'running', reply:'Vertin · 正在运行', final:undefined,
    stream:{text:'',reasoning:'unclassified private stream'}, activity:[model] };
  const stub = await startStub({turns:[current]});
  const binding = writeBinding('model-activity', `http://127.0.0.1:${stub.server.address().port}`);
  const launch = () => startAppServer({SONETTO_FUSED_PROJECT:binding});
  let app = launch();
  const rows = view => view.rows.window.filter(row => row.turnId===turn.id);
  try {
    const live = rows(await approvalFrame(app));
    const stage = live.find(row => row.entityId===model.id);
    assert.equal(stage.marker.label, '模型正在生成');
    assert.equal(stage.marker.status, 'running');
    assert.ok(!live.some(row => row.kind==='reasoning' || row.kind==='assistantText'));
    model.name='thinking';
    const thinking=await app.waitFor(m=>m.method==='v4/conversation/frame' && m.params?.deliveryKind==='online'
      && rows(m.params.frame.payload.snapshot).some(row=>row.rowId===stage.rowId && row.marker?.label==='模型正在思考'),
      'live model reasoning boundary');
    assert.equal(rows(thinking.params.frame.payload.snapshot).filter(row=>row.entityId===model.id).length,1);
    Object.assign(model, {ended:57, duration:47, output:'模型完成了一轮推理。'});
    current.activity.push({...model, id:'sdk/text/8', seq:2, kind:'assistant', output:body});
    Object.assign(current, {status:'completed', final:'Vertin · 任务完成\n'+body});
    const frame = await app.waitFor(m => m.method==='v4/conversation/frame' && m.params?.deliveryKind==='online'
      && rows(m.params.frame.payload.snapshot).some(row => row.marker?.label==='Vertin · 任务完成'), 'receipt');
    const completed = rows(frame.params.frame.payload.snapshot);
    assert.deepEqual(completed.filter(row=>row.kind==='assistantText').map(row=>row.text), [body]);
    assert.equal(completed.find(row=>row.rowId===stage.rowId).marker.durationMs,47);
    assert.ok(!JSON.stringify(completed).includes('unclassified private'));
    await app.stop();
    app = launch();
    assert.deepEqual(rows(await approvalFrame(app)), completed);
  } finally { await app.stop(); await closeStub(stub); }
});

test('displayable model thinking streams through the native reasoning row and survives cold stdio', async () => {
  const text='先核对文件。\n\n再继续执行。';
  const model={id:'sdk/model/1/1',seq:1,kind:'model',name:'thinking',input:JSON.stringify({text:'先核对文件。',startedAt:12}),
    output:null,failed:null,started:10,ended:null,duration:null};
  const current={...turn,status:'running',activity:[model]};
  const stub=await startStub({turns:[current]});
  const binding=writeBinding('native-reasoning',`http://127.0.0.1:${stub.server.address().port}`);
  const launch=()=>startAppServer({SONETTO_FUSED_PROJECT:binding});
  let app=launch();
  const reasoning=snapshot=>snapshot.rows.window.find(row=>row.kind==='reasoning');
  try {
    const live=reasoning(await approvalFrame(app));
    assert.equal(live.text,'先核对文件。');
    assert.equal(live.state,'streaming');
    assert.equal(live.localOnly,true);
    Object.assign(model,{input:JSON.stringify({text,startedAt:12,endedAt:31}),name:'generating'});
    const updated=await app.waitFor(message=>message.method==='v4/conversation/frame' && message.params?.deliveryKind==='online' &&
      reasoning(message.params.frame.payload.snapshot)?.text===text,'expanded content update');
    const settled=reasoning(updated.params.frame.payload.snapshot);
    assert.equal(settled.rowId,live.rowId);
    assert.equal(settled.durationMs,19);
    assert.equal(settled.state,'complete');
    await app.stop();
    app=launch();
    assert.deepEqual(reasoning(await approvalFrame(app)),settled);
  } finally { await app.stop(); await closeStub(stub); }
});

test('typed completion, empty failed reply and decided plan keep their own native rows', async () => {
  const body='Vertin · 任务完成\n\n# Plan heading\n';
  const completed={...turn,modelText:body,terminalLabel:'Sonetto · 任务完成',executionAssistant:'Sonetto',
    plan:{turnId:turn.id,activityId:'plan-call',name:'ExitPlanMode',plan:'# Plan heading',
      status:'rejected',decision:'reject',feedback:'增加核对步骤'}};
  const failed={...turn,id:randomUUID(),position:2,status:'failed',modelText:'',terminalLabel:'Vertin · 任务失败 · error',
    reply:'failure diagnostic',final:'legacy combined fallback'};
  const stub=await startStub({turns:[completed,failed]});
  const binding=writeBinding('typed-receipt',`http://127.0.0.1:${stub.server.address().port}`);
  const app=startAppServer({SONETTO_FUSED_PROJECT:binding});
  try {
    const {window:rows}=(await approvalFrame(app)).rows;
    assert.deepEqual(rows.filter(row=>row.kind==='assistantText').map(row=>row.text),[body]);
    const labels=rows.filter(row=>row.kind==='timelineMarker').map(row=>row.marker.label);
    assert.deepEqual(labels,['计划已退回。\n\n修改意见：增加核对步骤','Sonetto · 任务完成','Vertin · 任务失败 · error']);
  } finally {await app.stop();await closeStub(stub);}
});

async function realProjectFixture(t, makeExtraEnv = () => ({}), checkout=process.env.SONETTO_TEST_H_CHECKOUT) {
  const hFile = name => pathToFileURL(join(checkout,name)).href;
    const {fixture,request} = await import(hFile('test/helpers.mjs'));
    const {apiHandler} = await import(hFile('dist/server.js'));
    const {ConversationService} = await import(hFile('dist/conversation.js'));
    const {createLogger} = await import(hFile('dist/logger.js'));
    const pairingToken=randomUUID();
    const {store,config,cleanup}=await fixture(t,{MUSE_PAIRING_TOKEN:pairingToken});
    const project='Native task test', workerToken=randomUUID();
    const env={MUSE_HARNESS_PROJECT:project,MUSE_HARNESS_SONETTO_TOKEN:randomUUID(),MUSE_HARNESS_VERTIN_TOKEN:workerToken,
      ...makeExtraEnv(config)};
    const handler=database=>{
      const service=new ConversationService(database,{async close(){}},createLogger([],()=>{}));
      let closed;
      const close=()=>closed??=service.close();
      cleanup(close);
      const original = Object.fromEntries(Object.keys(env).map(key=>[key,process.env[key]]));
      try { Object.assign(process.env,env); return Object.assign(apiHandler(config,service),{close}); }
      finally { for(const [key,value] of Object.entries(original)) {
        if(value===undefined) delete process.env[key]; else process.env[key]=value;
      } }
    };
    const api=handler(store);
    const auth={authorization:'Bearer '+workerToken};
    const {body:{sessions}}=await request(api,'POST','/v1/harness/projects',{project},auth);
    await request(api,'POST','/v1/harness/Vertin/claim',{project,worker:randomUUID()},auth);
    return {api,request,project,store,sessions,pairingToken,auth,workerToken,handler,env,config,cleanup};
}


const assistantsApi='/v1/harness/assistant-sessions/v1';
const assistantsRpc='v4/managedAssistantSessions/';

test('bound worktree fork uses the trusted gateway handshake and typed cold receipt', {
  skip:!process.env.SONETTO_TEST_H_CHECKOUT,timeout:25000,
},async t=>{
  const {api,request,store,workerToken,pairingToken,auth,cleanup}=await realProjectFixture(t);
  const owner={authorization:'Bearer '+pairingToken},hostId=randomUUID();
  const digest=value=>createHash('sha256').update(value).digest('hex');
  const affinity=digest(JSON.stringify([hostname(),store.dataDir,workspace]));
  const registration=await request(api,'POST','/v1/workbench/windows-projects/v1',
    {requestId:randomUUID(),hostId,directoryKey:digest(workspace),workspaceAffinity:affinity,title:'Bound worktree G fixture'},
    {...owner,'x-sonetto-worker-authorization':'Bearer '+workerToken});
  assert.equal(registration.status,200,JSON.stringify(registration.body));
  const {project,rootSessionId}=registration.body;
  const worker=randomUUID();
  const root='/v1/sessions/'+rootSessionId;
  const claim=()=>request(api,'POST','/v1/harness/Vertin/claim',{project,worker,affinity},auth);
  await claim();
  const reserved=await request(api,'POST',root+'/workbench/tasks?project='+encodeURIComponent(project),
    {requestId:randomUUID(),modelVersion:'1',fingerprint:digest('B1 gateway source')},owner);
  assert.equal(reserved.status,200,JSON.stringify(reserved.body));
  const {session:sourceId}=reserved.body,source='sess_'+sourceId;
  const turn=await request(api,'POST','/v1/sessions/'+sourceId+'/messages',{requestId:randomUUID(),message:'Original bound message'},owner);
  assert.equal(turn.status,202,JSON.stringify(turn.body));
  assert.equal((await claim()).body.job.id,turn.body.id);
  assert.equal((await request(api,'POST','/v1/harness/Vertin/'+turn.body.id,
    {worker,seq:1,kind:'completed',nativeActivity:true,text:'Completed',modelText:'A deliberate G fork source'},auth)).status,200);
  const nativeSource=(await request(api,'GET','/v1/sessions/'+sourceId+'/workbench?history=1',undefined,owner)).body.turns[0];
  assert.equal(nativeSource.modelText,'A deliberate G fork source',JSON.stringify(nativeSource));

  let legacy=false, posts=0, losePrepare=false;
  const server=createServer((req,res)=>{
    const route=req.url;
    if (legacy && req.method==='GET' && route===root+'/workbench?history=1') {
      void request(api,'GET',route,undefined,req.headers).then(({status,body})=>{
        delete body.capabilities?.managedWorktreeForkVersion;
        res.writeHead(status,{'content-type':'application/json'}).end(JSON.stringify(body));
      });
      return;
    }
    if (req.method==='POST' && route.includes('/worktree/v1?')) {
      posts++;
      if (losePrepare) { losePrepare=false; res.end=()=>res.destroy(); }
    }
    void api(req,res);
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const descriptor=JSON.stringify({origin:'http://127.0.0.1:'+server.address().port,session:rootSessionId,
    project,workspace,model:'fixture'});
  const binding=join(profile,'worktree-fork-v1.json');
  writeFileSync(binding,descriptor);
  const env={SONETTO_FUSED_PROJECT:binding,SONETTO_INSTALLED_BINDING_SHA256:digest(descriptor),
    SONETTO_WORKBENCH_PAIRING_TOKEN:pairingToken};
  let app;
  cleanup(async()=>{await app?.stop();await closeStub({server});});
  const launch=async verified=>{
    await app?.stop();
    app=startAppServer({...env,...(verified ? {SONETTO_FUSED_WORKTREE_FORK_VERSION:'1'} : {})});
    await app.waitFor(message=>message.params?.phase==='ready','managed worktree G ready');
  };
  const rpc=async(method,params)=>{
    const result=await app.request(method,params);
    assert.equal(result.error,undefined,JSON.stringify(result));
    return result.result;
  };
  const key={sessionId:source,commandId:randomUUID(),managedWorktreeForkVersion:1};
  const lookup=async()=> (await rpc('v4/commands/query',{commands:[key]})).results[0].result;
  await launch(false);
  assert.equal((await rpc('runtime/capabilities',{})).managedWorktreeForkVersion,undefined);
  assert.equal((await lookup()).reasonCode,'fault.command.queryUnavailable');
  await launch(true);
  legacy=true;
  assert.equal((await rpc('runtime/capabilities',{})).managedWorktreeForkVersion,undefined);
  assert.equal((await lookup()).reasonCode,'fault.command.queryUnavailable');
  legacy=false;
  assert.equal((await rpc('runtime/capabilities',{})).managedWorktreeForkVersion,1);
  assert.equal(await lookup(),'unknown');

  const {ack}=await rpc('v4/conversation/subscribe',subscribeParams('conversation/'+source));
  const frame=(await app.waitFor(m=>m.params?.subscriptionId===ack.subscriptionId,'managed worktree source')).params.frame;
  const snapshot=frame.payload.snapshot;
  const row=snapshot.rows.window.find(row=>row.kind==='assistantText' && row.actions?.canFork);
  assert(row,JSON.stringify(snapshot.rows.window.map(({kind,entityId,actions})=>({kind,entityId,actions}))));
  const envelope={...commandEnvelope(key.commandId,'forkAssistant',{target:{rowId:row.rowId,entityId:row.entityId}}),
    workspace:{workspacePath:workspace,workspaceKey:workspace},sessionId:source,baseLogEpoch:snapshot.logEpoch,baseRevision:snapshot.revision};
  const prepare=envelope=>app.request('v4/managedWorktreeFork/prepare',{version:1,envelope});
  assert.equal((await prepare({...envelope,baseLogEpoch:randomUUID()})).error?.code,-32602);
  assert.equal(posts,0);
  losePrepare=true;
  assert.equal((await prepare(envelope)).error?.code,-32603);
  assert.equal((await lookup()).reasonCode,'fault.command.queryUnavailable');
  await launch(true);
  const receipt=(await prepare(envelope)).result;
  assert.equal(receipt.status,'prepared');
  assert.equal(posts,1);
  const route=root+'/workbench/tasks/forks/'+sourceId+'/'+key.commandId+'/worktree/v1?project='+encodeURIComponent(project);
  const proof=Buffer.alloc(32,7), childAffinity=digest('child worker');
  const {body:{receipt:committed}}=await request(api,'POST',route,{action:'commit',turnId:turn.body.id,
    childSessionId:receipt.childSessionId,executionScopeId:receipt.executionScopeId,hostId,
    directoryKey:digest('child'),workspaceAffinity:childAffinity,repositoryDigest:digest('common'),
    head:'a'.repeat(40),workerProofDigest:digest(proof)},
    {...owner,'x-sonetto-worker-authorization':'Bearer '+workerToken});
  assert.equal(committed.status,'committed');
  const recovered=await lookup();
  assert.equal(recovered.status,'accepted');
  assert.equal(recovered.result.sessionId,'sess_'+receipt.childSessionId);
  await launch(true);
  const reopened=await lookup();
  assert.equal(reopened.status,'accepted');
  assert.equal(reopened.commandId,recovered.commandId);
  assert.deepEqual(reopened.result,recovered.result);
  assert.equal(posts,1);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM harness_workbench_forks').get().n,1);
  const childScope={version:1,executionScopeId:committed.executionScopeId,proof:proof.toString('base64url')};
  const childWorker=randomUUID();
  assert.equal((await request(api,'POST','/v1/harness/Vertin/claim',
    {project,worker:childWorker,affinity:childAffinity,managedWorktree:childScope},auth)).status,200);
  const text=sendTextEnvelope(randomUUID(),'Bound child input',{sessionId:recovered.result.sessionId,
    workspace:{workspacePath:workspace,workspaceKey:workspace}});
  const sent=await rpc('v4/command',text);
  assert.equal(sent.status,'accepted');
  assert.equal((await claim()).body.job,null);
  const applied=await request(api,'POST','/v1/harness/Vertin/claim',
    {project,worker:childWorker,affinity:childAffinity,managedWorktree:childScope},auth);
  assert.equal(applied.body.job.executionScopeId,committed.executionScopeId);
  assert.equal(applied.body.job.instruction,'Bound child input');
});

test('bound assistant main and side sessions keep role scope, original requests and cold history through G/H',
  {skip:!process.env.SONETTO_TEST_H_CHECKOUT,timeout:40000},async t=>{
    const f=await realProjectFixture(t,()=>({MUSE_HARNESS_SECRETARIES:'1'}));
    const {api,request,store,sessions,project,pairingToken,auth,env,config,cleanup,handler}=f;
    const owner={authorization:'Bearer '+pairingToken};
    const otherProject='Native task test 2';
    const otherRoots=(await request(api,'POST','/v1/harness/projects',{project:otherProject},auth)).body.sessions;
    store.db.prepare('UPDATE sessions SET title=? WHERE id=?').run('Vertin · 项目协调',sessions.Vertin);
    let serving=api, coldStore, app, lostPath;
    const writes=[];
    const server=createServer((req,res)=>{
      if(req.method==='POST') {
        writes.push(req.url);
        if(lostPath?.(req.url)) {
          lostPath=undefined;
          res.end=()=>{res.destroy();return res;};
        }
      }
      return serving(req,res);
    });
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    cleanup(async()=>{await app?.stop();await closeStub({server});coldStore?.close();});
    const open=async(projectName=project,root=sessions.Vertin,token=pairingToken)=>{
      const file=join(profile,'assistant-'+randomUUID()+'.json');
      writeFileSync(file,JSON.stringify({origin:'http://127.0.0.1:'+server.address().port,project:projectName,
        session:root,workspace,model:'unrelated-project-model',pairingToken:token}));
      app=startAppServer({SONETTO_FUSED_PROJECT:file});
      await app.waitFor(m=>m.params?.phase==='ready','assistant G ready');
    };
    const ws={workspacePath:workspace,workspaceKey:workspace};
    const rpc=async(method,params={})=>{
      const result=await app.request(method,params);
      assert.equal(result.error,undefined,JSON.stringify(result));
      return result.result;
    };
    const action=(method,params={})=>rpc(assistantsRpc+method,{workspace:ws,...params});
    const refusal=async(method,params,message)=>{
      const result=await app.request(assistantsRpc+method,{workspace:ws,...params});
      assert.equal(result.error?.message,message,JSON.stringify(result));
    };
    const readFrame=async (target,authorityId)=>{
      const {ack}=await action('subscribe',{target,authorityId});
      const read=async kind=>(await app.waitFor(m=>m.params?.subscriptionId===ack.subscriptionId &&
        m.params.deliveryKind===kind,'assistant frame')).params.frame;
      return {ack,frame:await read('initial'),read};
    };
    await open();
    assert.equal((await rpc('runtime/capabilities')).managedAssistantSessionsVersion,1);
    let directory=await action('list');
    const {authorityId}=directory;
    const group=role=>directory.groups.find(row=>row.role===role);
    const vertin=group('Vertin').main.target, sonetto=group('Sonetto').main.target;
    assert.equal(vertin.sessionId,vertin.mainSessionId);
    assert.notEqual(vertin.sessionId,'sess_'+sessions.Vertin);
    assert.notEqual(sonetto.sessionId,'sess_'+sessions.Sonetto);
    assert.deepEqual(group('Vertin').main.availability,{state:'offline',canSend:false});
    const create=(target,requestId,title)=>({authorityId,role:target.role,mainSessionId:target.mainSessionId,requestId,title});
    const vCreate=create(vertin,randomUUID(),'Vertin original side');
    const sCreate=create(sonetto,vCreate.requestId,'Sonetto original side');
    assert.deepEqual(await action('creationReceipt',{...vCreate,title:undefined}),{requestId:vCreate.requestId,state:'unknown'});
    const postCount=writes.length;
    await refusal('create',{...vCreate,workspace:{...ws,workspaceKey:otherWorkspace}},'invalid_assistant_session');
    await refusal('create',{...vCreate,authorityId:'f'.repeat(64)},'assistant_authority_changed');
    assert.equal(writes.length,postCount);
    for (const headers of [{},auth,{authorization:'Bearer '+randomUUID()}]) {
      assert.equal((await request(api,'GET',assistantsApi,undefined,headers)).status,401);
      assert.equal((await request(api,'POST',assistantsApi,{role:'Vertin',requestId:randomUUID()},headers)).status,401);
      assert.equal((await request(api,'POST','/v1/harness/assistant-sessions',{role:'Vertin',requestId:randomUUID()},headers)).status,401);
    }
    lostPath=url=>url===assistantsApi;
    await refusal('create',vCreate,'assistant_request_unconfirmed');
    assert.equal(writes.filter(path=>path===assistantsApi).length,1);
    await app.stop();await open(otherProject,otherRoots.Vertin);
    directory=await action('list');
    assert.equal(directory.authorityId,authorityId);
    assert.deepEqual(group('Vertin').main.target,vertin);
    assert.deepEqual(group('Sonetto').main.target,sonetto);
    const first=await action('creationReceipt',{...vCreate,title:undefined});
    assert.equal(first.state,'recorded');
    assert.deepEqual((await action('create',vCreate)).session,first.session);
    await refusal('create',{...vCreate,title:'A different intent'},'message_request_conflict');
    const second=await action('create',sCreate);
    const vSide=first.session.target,sSide=second.session.target;
    assert.equal(vSide.mainSessionId,vertin.sessionId);
    assert.equal(sSide.mainSessionId,sonetto.sessionId);
    assert.notEqual(vSide.sessionId,sSide.sessionId);
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM harness_project_tasks').get().n,0);
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM harness_assistant_sides').get().n,2);

    const wrongTarget={...vSide,role:'Sonetto',mainSessionId:sonetto.sessionId};
    const wrongProject={...vSide,sessionId:'sess_'+otherRoots.Vertin};
    for(const target of [wrongTarget,wrongProject]) {
      await refusal('subscribe',{authorityId,target},'assistant_session_not_found');
      await refusal('send',{authorityId,target,requestId:randomUUID(),message:'Cannot cross roles'},'assistant_session_not_found');
    }
    const normal=async(method,params)=>app.request(method,params);
    assert.ok((await normal('v4/conversation/subscribe',subscribeParams('conversation/'+vSide.sessionId))).error);
    assert.ok((await normal('v4/command',sendTextEnvelope(randomUUID(),'No project fallback',{sessionId:vSide.sessionId}))).error);

    const unavailable=await app.request(assistantsRpc+'send',{workspace:ws,authorityId,target:vertin,
      requestId:randomUUID(),message:'Project worker cannot make global Vertin ready'});
    assert.equal(unavailable.error?.message,'project_assistant_unavailable');
    const workerByRole={Vertin:auth,Sonetto:{authorization:'Bearer '+env.MUSE_HARNESS_SONETTO_TOKEN}};
    const workerId=randomUUID();
    const workerCall=(role,route,body)=>request(serving,'POST','/v1/harness/'+role+'/'+route,body,workerByRole[role]);
    const claim=role=>workerCall(role,'claim',{project:'@secretaries',worker:workerId});
    assert.equal((await claim('Vertin')).body.job,null);
    const messages=[];
    for(const target of [vertin,vSide,sonetto,sSide]) {
      const payload={authorityId,target,requestId:randomUUID(),message:'Original input '+target.role+' '+target.kind};
      assert.deepEqual(await action('messageReceipt',{...payload,message:undefined}),{requestId:payload.requestId,state:'unknown'});
      if(target===sSide) {
        lostPath=url=>url.endsWith('/messages');
        await refusal('send',payload,'assistant_request_unconfirmed');
      } else assert.equal((await action('send',payload)).state,'recorded');
      const receipt=await action('messageReceipt',{...payload,message:undefined});
      assert.equal(receipt.state,'recorded');
      const taken=await claim(target.role);
      assert.equal(taken.body.job.id,receipt.turnId);
      assert.equal(taken.body.job.context.session,target.sessionId.slice(5));
      assert.equal(taken.body.job.secretary,true);
      const reply='Original reply '+target.role+' '+target.kind;
      const completion=await workerCall(target.role,receipt.turnId,{worker:workerId,kind:'completed',seq:1,text:reply,modelText:reply});
      assert.equal(completion.status,200,JSON.stringify(completion));
      if(target===sonetto) {
        assert.equal((await action('send',payload)).turnId,receipt.turnId);
        await refusal('send',{...payload,message:'Another intent with the same id'},'message_request_conflict');
      }
      const opened=await readFrame(target,authorityId);
      assert.equal(opened.frame.payload.snapshot.sessionId,target.sessionId);
      assert.equal(opened.frame.payload.snapshot.config.model,'');
      assert.ok(opened.frame.payload.snapshot.rows.window.some(row=>row.text===reply));
      assert.equal(opened.frame.payload.snapshot.availability.fork.allowed,false);
      const range=await action('rowsRange',{authorityId,target,limit:20});
      assert.ok(range.rows.some(row=>row.text===reply));
      await rpc('v4/conversation/resync',{subscriptionId:opened.ack.subscriptionId});
      assert.equal((await opened.read('recovery')).payload.snapshot.sessionId,target.sessionId);
      assert.ok((await normal('v4/conversation/subscribe',subscribeParams('conversation/'+target.sessionId))).error);
      await rpc('v4/conversation/unsubscribe',{subscriptionId:opened.ack.subscriptionId});
      await refusal('rowsRange',{authorityId,target,limit:20},'proto.sessionNotResident');
      messages.push({payload,receipt,reply});
    }
    const countBeforeCold=writes.length;
    await app.stop();await api.close();store.close();
    coldStore=new store.constructor(config.dataDir);
    serving=handler(coldStore);
    await open(otherProject,otherRoots.Vertin);
    directory=await action('list');
    assert.equal(directory.authorityId,authorityId);
    for(const {payload,receipt,reply} of messages) {
      const result=await action('messageReceipt',{...payload,message:undefined});
      assert.deepEqual(result,{...receipt,turnStatus:'completed'});
      const opened=await readFrame(payload.target,authorityId);
      assert.ok(opened.frame.payload.snapshot.rows.window.some(row=>row.text===reply));
      await rpc('v4/conversation/unsubscribe',{subscriptionId:opened.ack.subscriptionId});
      assert.equal(coldStore.db.prepare('SELECT count(*) AS n FROM message_requests WHERE sessionId=? AND requestId=?')
        .get(payload.target.sessionId.slice(5),payload.requestId).n,1);
    }
    assert.equal(writes.length,countBeforeCold);
    const retired=await readFrame(sonetto,authorityId);
    coldStore.db.prepare('UPDATE sync_meta SET epoch=? WHERE singleton=1').run(randomUUID());
    directory=await action('list');
    assert.notEqual(directory.authorityId,authorityId);
    await refusal('messageReceipt',{...messages[2].payload,message:undefined},'assistant_authority_changed');
    assert.ok((await app.request('v4/conversation/resync',{subscriptionId:retired.ack.subscriptionId})).error);
    const current=await readFrame(sonetto,directory.authorityId);
    assert.notEqual(current.ack.logEpoch,retired.ack.logEpoch);
    assert.ok(current.frame.payload.snapshot.rows.window.some(row=>row.text===messages[2].reply));
    await rpc('v4/conversation/unsubscribe',{subscriptionId:current.ack.subscriptionId});

    // Push the first requested turn outside the first H history page on the same original side.
    for(let index=0;index<25;index++) {
      const message=await request(serving,'POST','/v1/sessions/'+sSide.sessionId.slice(5)+'/messages',
        {requestId:randomUUID(),message:'Original history continuation '+index},owner);
      assert.equal(message.status,202);
      const taken=await claim(sSide.role);
      assert.equal(taken.body.job.id,message.body.id);
      const completed=await workerCall(sSide.role,message.body.id,
        {worker:workerId,kind:'completed',seq:1,text:'History reply '+index,modelText:'History reply '+index});
      assert.equal(completed.status,200);
    }
    const history=await readFrame(sSide,directory.authorityId);
    const updated=await history.read('online');
    const latestRange=await action('rowsRange',{authorityId:directory.authorityId,target:sSide,limit:60});
    const firstRows=latestRange.hasMore ? await action('rowsRange',{authorityId:directory.authorityId,target:sSide,
      limit:60,beforeRowId:latestRange.rows[0].rowId}) : latestRange;
    assert.equal(updated.payload.snapshot.sessionId,sSide.sessionId);
    assert.ok(firstRows.rows.some(row=>row.text===messages[3].reply));
    await rpc('v4/conversation/unsubscribe',{subscriptionId:history.ack.subscriptionId});

    const archivedId=vSide.sessionId.slice(5);
    coldStore.archiveSession(archivedId,true,coldStore.session(archivedId).version);
    const afterArchive=await action('list');
    assert.equal(afterArchive.authorityId,directory.authorityId);
    assert.deepEqual(afterArchive.groups.find(group=>group.role==='Vertin').sides,[]);
    await refusal('subscribe',{authorityId:afterArchive.authorityId,target:vSide},'assistant_session_not_found');
    await app.stop();await open(project,sessions.Vertin,randomUUID());
    assert.equal((await rpc('runtime/capabilities')).managedAssistantSessionsVersion,undefined);
    await refusal('list',{},'assistant_sessions_unavailable');
  });


const oldAssistantCheckout=process.env.SONETTO_TEST_OLD_ASSISTANT_CHECKOUT;
test('bound assistant management closes on old G/H and disabled roles while project commands still work',
  {skip:!process.env.SONETTO_TEST_H_CHECKOUT || !oldAssistantCheckout,timeout:25000},async t=>{
    const oldRuntime={app:join(mkdtempSync(join(tmpdir(),'pb-runtime-')),'old-assistant')};
    await stageAppServer({source:join(oldAssistantCheckout,'harness/app-server'),destination:oldRuntime.app,checkout:CHECKOUT});
    for(const [title,checkout,runtimeFixture,enabled] of [
      ['new G and old H',oldAssistantCheckout,runtime,true],
      ['old G and new H',undefined,oldRuntime,true],
      ['new G/H with global roles disabled',undefined,runtime,false],
    ]) await t.test(title,async tc=>{
      const f=await realProjectFixture(tc,()=>({MUSE_HARNESS_SECRETARIES:enabled?'1':'0'}),checkout);
      const writes=[];
      const server=createServer((req,res)=>{
        if(req.method==='POST') writes.push(req.url);
        return f.api(req,res);
      });
      await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
      const file=join(profile,'assistant-compat-'+randomUUID()+'.json');
      writeFileSync(file,JSON.stringify({origin:'http://127.0.0.1:'+server.address().port,project:f.project,
        session:f.sessions.Vertin,workspace,model:'fixture',pairingToken:f.pairingToken}));
      const app=startAppServer({SONETTO_FUSED_PROJECT:file},[],runtimeFixture);
      f.cleanup(async()=>{await app.stop();await closeStub({server});});
      await app.waitFor(m=>m.params?.phase==='ready','assistant legacy G ready');
      const capabilities=(await app.request('runtime/capabilities',{})).result;
      assert.equal(capabilities.managedAssistantSessionsVersion,undefined);
      assert.equal(capabilities.managedSessionAdmissionVersion,1);
      const ws={workspacePath:workspace,workspaceKey:workspace};
      const list=await app.request(assistantsRpc+'list',{workspace:ws});
      assert.equal(list.error.code,runtimeFixture===oldRuntime?-32601:-32602);
      const denied=await app.request(assistantsRpc+'create',{workspace:ws,authorityId:'1'.repeat(64),
        role:'Vertin',mainSessionId:'sess_'+f.sessions.Vertin,requestId:randomUUID()});
      assert.equal(denied.error.code,runtimeFixture===oldRuntime?-32601:-32602);
      assert.equal(writes.length,0);
      const taskId='sess_'+randomUUID();
      const created=await app.request('v4/command',{
        ...commandEnvelope(randomUUID(),'createSession',{workspaceId:workspace,sessionId:taskId}),sessionId:null,workspace:ws,
      });
      assert.equal(created.result.result.sessionId,taskId);
      const send=sendTextEnvelope(randomUUID(),'Existing project remains writable',{sessionId:taskId});
      assert.equal((await app.request('v4/command',send)).result.status,'accepted');
      assert.equal(writes.length,2);
      assert.ok(writes[1].endsWith('/'+taskId.slice(5)+'/messages'));
    });
  });

test('managed explicit compaction sends no ordinary input to H and keeps actual compaction unavailable',
  {skip:!process.env.SONETTO_TEST_H_CHECKOUT},async t=>{
    const f=await realProjectFixture(t);
    const writes=[];
    const server=createServer((req,res)=>{
      if(req.method==='POST') writes.push(req.url);
      return f.api(req,res);
    });
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    t.after(()=>closeStub({server}));
    const binding=join(profile,'managed-compaction-guard.json');
    writeFileSync(binding,JSON.stringify({origin:'http://127.0.0.1:'+server.address().port,
      project:f.project,session:f.sessions.Vertin,workspace,model:'fixture-model',pairingToken:f.pairingToken}));
    const app=startAppServer({SONETTO_FUSED_PROJECT:binding});
    t.after(()=>app.stop());
    await app.waitFor(m=>m.params?.phase==='ready','managed compaction startup');
    const workspaceScope=workspaceRef();
    const create={...commandEnvelope(randomUUID(),'createSession',{
      workspaceId:workspace,sessionId:'sess_'+randomUUID(),config:{mode:'build',planEnabled:false},
    }),sessionId:null};
    const firstInput={...create.payload,firstInput:{text:'/compact'}};
    assert.equal((await app.request('v4/command',{...create,payload:firstInput})).error?.code,-32602);
    assert.deepEqual(writes,[]);
    const sessionId=(await app.request('v4/command',create)).result.result.sessionId;
    const subscribe=await app.request('v4/conversation/subscribe',subscribeParams('conversation/'+sessionId));
    const frame=await app.waitFor(m=>m.params?.subscriptionId===subscribe.result.ack.subscriptionId && m.params.deliveryKind==='initial','managed compaction snapshot');
    assert.deepEqual(frame.params.frame.payload.snapshot.availability.compact,{allowed:false,reasonCode:'compactUnsupported'});
    const beforeWrites=[...writes];
    const jobCount=()=>f.store.db.prepare('SELECT count(*) AS n FROM harness_jobs').get().n;
    const turnCount=()=>f.store.db.prepare('SELECT count(*) AS n FROM turns WHERE sessionId=?').get(sessionId.slice(5)).n;
    const beforeJobs=jobCount();
    assert.equal(turnCount(),0);
    const modelSelection={providerId:'project-gateway',modelId:'fixture-model',options:{reasoningLevel:'high'}};
    const refusal=async command=>{
      const {result,error}=await app.request('v4/command',{...command,sessionId});
      assert.deepEqual(writes,beforeWrites,'reserved input must never reach an H write route');
      assert.equal(error,undefined);
      assert.equal(result.commandId,command.commandId);
      assert.equal(result.status,'rejected');
      assert.equal(result.reasonCode,'compactUnsupported');
    };
    for(const text of ['/compact',' /CoMpReSs\nkeep details','/compact\tusing an argument']) {
      await refusal(sendTextEnvelope(randomUUID(),text));
    }
    await refusal(commandEnvelope(randomUUID(),'compact',{modelSelection}));
    await refusal(commandEnvelope(randomUUID(),'sendText',{
      text:'/compress',mode:'build',planEnabled:false,modelSelection,
      conversationQuotes:[{text:'A companion',senderName:'Sample',senderId:'sample',messageId:'sample'}],
    }));
    assert.equal((await app.request('v4/command',{...commandEnvelope(randomUUID(),'compact',{}),sessionId,
      workspace:workspaceRef(otherWorkspace)})).error?.code,-32602);
    assert.deepEqual(writes,beforeWrites);
    assert.equal(jobCount(),beforeJobs);
    assert.equal(turnCount(),0);
    const normal='Explain `/compact` and `/compress` in a fenced example.';
    assert.equal((await app.request('v4/command',sendTextEnvelope(randomUUID(),normal,{sessionId,workspace:workspaceScope}))).result.status,'accepted');
    assert.equal(f.store.db.prepare('SELECT message FROM turns WHERE sessionId=?').get(sessionId.slice(5)).message,normal);
    assert.equal(jobCount(),beforeJobs+1);
  });

test('native SessionPane and Composer keep the typed slash on actual managed compaction refusal',
  {skip:!process.env.SONETTO_TEST_H_CHECKOUT || !process.env.SONETTO_TEST_CHROMIUM},async t=>{
    const f=await realProjectFixture(t);
    const writes=[];
    const server=createServer((req,res)=>{
      if(req.method==='POST') writes.push(req.url);
      return f.api(req,res);
    });
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    t.after(()=>closeStub({server}));
    const binding=join(profile,'native-compact-guard.json');
    writeFileSync(binding,JSON.stringify({origin:'http://127.0.0.1:'+server.address().port,project:f.project,
      session:f.sessions.Vertin,workspace,model:'fixture-model',pairingToken:f.pairingToken}));
    const app=startAppServer({SONETTO_FUSED_PROJECT:binding});
    t.after(()=>app.stop());
    await app.waitFor(m=>m.params?.phase==='ready','native compaction startup');
    const rpc=async(method,params)=>{
      const result=await app.request(method,params);
      assert.equal(result.error,undefined,JSON.stringify(result));
      return result.result;
    };
    const commands=[];
    const normalReply=Promise.withResolvers();
    const draftFrameHeld=Promise.withResolvers(), releaseDraftFrame=Promise.withResolvers();
    let holdDraftFrame=false,attachmentReads=0;
    const {openCompactBrowser}=await import('./test-support/compact-browser.mjs');
    const open=await openCompactBrowser(t,CHECKOUT,workspace,{
      Attachment:()=>{attachmentReads++;return {state:'saved',workspace};},
      Subscribe:async(sessionId)=>{
        const result=await rpc('v4/conversation/subscribe',subscribeParams('conversation/'+sessionId));
        const {params:frame}=await app.waitFor(m=>m.params?.subscriptionId===result.ack.subscriptionId &&
          m.params.deliveryKind==='initial','native compaction pane frame');
        if(holdDraftFrame) {
          draftFrameHeld.resolve();
          await releaseDraftFrame.promise;
        }
        return {result,frame};
      },
      Unsubscribe:subscriptionId=>rpc('v4/conversation/unsubscribe',{subscriptionId}),
      Query:commands=>rpc('v4/commands/query',{commands}),
      Send:async envelope=>{
        commands.push(envelope);
        const ack=await rpc('v4/command',{...envelope,workspace:workspaceRef()});
        if(envelope.type==='sendText' && envelope.payload.text==='Ordinary Composer control') normalReply.resolve(ack);
        return ack;
      },
    });
    const initialTask=await rpc('v4/command',{...commandEnvelope(randomUUID(),'createSession',{
      workspaceId:workspace,sessionId:'sess_'+randomUUID(),config:{mode:'build',planEnabled:false},
    }),sessionId:null});
    const control=await open(initialTask.result.sessionId);
    await control.watch(control.editor.click());
    await control.watch(control.editor.pressSequentially('Ordinary Composer control'));
    try {
      await control.watch(control.send.click());
      const timeout=AbortSignal.timeout(6000);
      const ack=await control.watch(Promise.race([normalReply.promise,new Promise((_,reject)=>
        timeout.addEventListener('abort',()=>reject(timeout.reason),{once:true}))]));
      assert.equal(ack.status,'accepted');
    } catch(error) {
      throw Error(JSON.stringify({commands:commands.map(({type})=>type),ui:await control.diagnostics(),console:control.consoleErrors}),{cause:error});
    }
    await control.page.close();
    const sessionId='sess_'+f.sessions.Vertin;
    const row=await open(sessionId);
    const beforeWrites=[...writes];
    const before=f.store.db.prepare('SELECT count(*) AS n FROM turns').get().n;
    const beforeCommands=commands.length;
    await row.watch(row.editor.click());
    await row.watch(row.editor.pressSequentially('/compress'));
    await row.watch(row.editor.press('Escape')); // dismiss the existing slash picker before submitting
    try {
      await row.watch(row.send.click());
      await row.watch(row.unavailable.waitFor());
    }
    catch(error) {
      throw Error(JSON.stringify({commands:commands.map(({type})=>type),ui:await row.diagnostics(),console:row.consoleErrors}),{cause:error});
    }
    assert.equal(await row.editor.textContent(),'/compress');
    assert.deepEqual(commands.slice(beforeCommands).map(({type})=>type),['compact']);
    assert.equal(commands[beforeCommands].payload.modelSelection.modelId,'fixture-model');
    assert.deepEqual(writes,beforeWrites);
    assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM turns').get().n,before);
    assert.equal((await row.diagnostics()).draft,'/compress');
    await row.page.close();

    holdDraftFrame=true;
    t.after(()=>releaseDraftFrame.resolve());
    const draft=await open(null);
    const timeout=AbortSignal.timeout(8000);
    await draft.watch(Promise.race([draftFrameHeld.promise,new Promise((_,reject)=>
      timeout.addEventListener('abort',()=>reject(timeout.reason),{once:true}))]));
    const draftWrites=[...writes],draftCommands=commands.length,draftAttachmentReads=attachmentReads;
    await draft.watch(draft.editor.click());
    await draft.watch(draft.editor.pressSequentially('/compact'));
    await draft.watch(draft.editor.press('Escape'));
    await draft.watch(draft.send.click());
    await draft.watch(draft.unavailable.waitFor());
    releaseDraftFrame.resolve();
    assert.equal(await draft.editor.textContent(),'/compact');
    assert.equal(attachmentReads,draftAttachmentReads+1);
    assert.equal(commands.length,draftCommands);
    assert.deepEqual(writes,draftWrites);
    assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM turns').get().n,before);
  });

test('unmanaged project gateway leaves slash-like sendText unchanged',async t=>{
  const stub=await startStub();
  t.after(()=>closeStub(stub));
  const {openProjectHost}=await import(pathToFileURL(join(runtime.app,'project-gateway.bundle.mjs')).href);
  const host=await openProjectHost(writeBinding('unmanaged-compaction-guard','http://127.0.0.1:'+stub.server.address().port));
  const text='/compress a literal requested by the caller';
  const envelope=sendTextEnvelope(randomUUID(),text,{sessionId:host.sessionId});
  assert.equal((await host.action(envelope)).status,'accepted');
  assert.deepEqual(stub.posts.map(post=>post.message),[text]);
});

test('managed compaction requires the authority model and keeps no-op separate from success',async t=>{
  const receipt={version:1,sessionId:session,commandId:randomUUID(),sourceTurnId:turn.id,state:'noop',completedAt:123};
  const options={capabilities:{managedCompactionVersion:1},compactionReceipt:receipt,guideState:{
    managedCompaction:{observation:'a'.repeat(64),sourceTurnId:turn.id},managedCompactionCommands:[receipt],
  }};
  const stub=await startStub(options);
  t.after(()=>closeStub(stub));
  const {openProjectHost}=await import(pathToFileURL(join(runtime.app,'project-gateway.bundle.mjs')).href);
  const host=await openProjectHost(writeBinding('managed-compaction-incomplete-choice',
    'http://127.0.0.1:'+stub.server.address().port),{managed:true,ordinaryTask:true},session);
  const read=async()=> (await host.snapshot()).snapshot;
  const incomplete=await read();
  assert.equal(incomplete.control.managedCompactionVersion,1);
  assert.equal(incomplete.control.managedCompaction,undefined);
  assert.deepEqual(incomplete.availability.compact,{allowed:false,reasonCode:'compactUnsupported'});
  assert.ok(!incomplete.rows.window.some(row=>row.sourceCommandId===receipt.commandId));
  const ack=await host.compactionReceipt(receipt.commandId,turn.id);
  assert.equal(ack.status,'noop');
  assert.equal(ack.result.state,'noop');
  assert.equal(ack.result.sessionId,host.sessionId);
  await assert.rejects(host.compactionReceipt(receipt.commandId,randomUUID()),/compaction_receipt_scope_mismatch/);
  options.guideState.managedCompactionCommands=[{...receipt,state:'applied',completedAt:undefined}];
  assert.ok(!(await read()).rows.window.some(row=>row.sourceCommandId===receipt.commandId));
});

test('native idle compaction reaches the original H worker with default and saved model and scoped readback',
  {skip:!process.env.SONETTO_TEST_COMPACT_H_CHECKOUT || !process.env.SONETTO_TEST_CHROMIUM,timeout:150000},async t=>{
    const {liveCompactionH,waitForCompaction}=await import('./test-support/compact-live-h.mjs');
    const h=await liveCompactionH(t,process.env.SONETTO_TEST_COMPACT_H_CHECKOUT,workspace);
    const binding=join(profile,'native-live-compaction.json');
    writeFileSync(binding,JSON.stringify({origin:h.origin,project:h.project,session:h.rootSession,
      workspace,model:h.model,pairingToken:h.owner}));
    const start=()=>startAppServer({SONETTO_FUSED_PROJECT:binding});
    let app=start();
    t.after(()=>app.stop());
    const ready=()=>app.waitFor(m=>m.params?.phase==='ready','native actual compaction startup');
    const ws={workspacePath:workspace,workspaceKey:workspace};
    const rpc=async(method,params)=>{
      const reply=await app.request(method,params);
      assert.equal(reply.error,undefined,JSON.stringify(reply));
      return reply.result;
    };
    await ready();
    const create={...commandEnvelope(randomUUID(),'createSession',{
      workspaceId:workspace,sessionId:'sess_'+randomUUID(),config:{mode:'build',planEnabled:false},
    }),workspace:ws,sessionId:null};
    const sessionId=(await rpc('v4/command',create)).result.sessionId;
    const sourceSession=sessionId.slice(5);
    h.startWorker();
    await waitForCompaction(()=>h.bench(sourceSession),bench=>bench.inputAvailable===true);
    const ordinary=async text=>{
      const commandId=randomUUID();
      const ack=await rpc('v4/command',sendTextEnvelope(commandId,text,{workspace:ws,sessionId}));
      assert.equal(ack.status,'accepted');
      return waitForCompaction(()=>h.bench(sourceSession),bench=>{
        const source=bench.turns.find(turn=>turn.requestId===commandId);
        return !!source && bench.managedCompaction?.sourceTurnId===source.id;
      });
    };
    const original=await ordinary('ORIGINAL_PRE_COMPACT_CONTEXT'+' river harbor lighthouse'.repeat(100));
    assert.equal(original.modelSelection.choice,null);
    assert.equal(original.managedCompaction.model,h.model);
    assert.equal(original.managedCompaction.level,null);
    const commands=[],queries=[], subscriptions=new Map();
    let loseNativeAck=false;
    const subscribeStdio=async target=>{
      const result=await rpc('v4/conversation/subscribe',{
        ...subscribeParams('conversation/'+target),workspace:ws,
      });
      const {params:frame}=await app.waitFor(m=>m.params?.subscriptionId===result.ack.subscriptionId &&
        m.params.deliveryKind==='initial','real compact pane frame');
      return {result,frame};
    };
    const {openCompactBrowser,openCompactHost}=await import('./test-support/compact-browser.mjs');
    const createNative=await openCompactHost(t,CHECKOUT,workspace,binding,join(runtime.app,'server.mjs'));
    let native=createNative();
    const subscribe=async target=>{
      const result=await native.subscribe(target);
      subscriptions.set(target,result.ack.subscriptionId);
      const frame=await waitForCompaction(()=>native.frames.find(frame=>frame.subscriptionId===result.ack.subscriptionId &&
        frame.deliveryKind==='initial'),Boolean);
      return {result,frame};
    };
    const open=await openCompactBrowser(t,CHECKOUT,workspace,{
      Attachment:()=>({state:'saved',workspace}),Subscribe:subscribe,
      Unsubscribe:subscriptionId=>native.unsubscribe(subscriptionId),
      Query:items=>{queries.push(...items);return native.query(items);},
      Send:async envelope=>{
        commands.push(envelope);
        const ack=await native.send(envelope);
        if(envelope.type==='compact' && loseNativeAck) {loseNativeAck=false;throw Error('fixture lost native ACK');}
        return ack;
      },
    },{modelId:h.model,initialLevel:'high',levels:['default','low','high']});
    const submit=async(row,text)=>{
      await row.watch(row.editor.click());
      await row.watch(row.editor.press('ControlOrMeta+a'));
      await row.watch(row.editor.pressSequentially(text));
      await row.watch(row.editor.press('Escape'));
      await row.watch(row.send.click());
    };
    const key=(command,sourceTurnId=command.payload.sourceTurnId)=>({sessionId,commandId:command.commandId,
      managedCompactionSourceTurnId:sourceTurnId});
    const resultOf=async command=>(await rpc('v4/commands/query',{commands:[key(command)]})).results[0].result;
    const markerFrame=async command=>{
      const subscriptionId=subscriptions.get(sessionId);
      return waitForCompaction(()=>native.frames.find(frame=>frame.subscriptionId===subscriptionId &&
        frame.frame?.payload?.snapshot?.rows.window.some(row=>row.kind==='timelineMarker' &&
          row.sourceCommandId===command.commandId && row.marker.type==='compact' && row.marker.status==='success'),
      ),Boolean);
    };
    const applied=async(row,command,source)=>{
      const receipt=await waitForCompaction(()=>h.receipt(sourceSession,command.commandId),value=>value.state==='applied');
      assert.equal(receipt.sourceTurnId,source);
      const frame=await markerFrame(command);
      await row.pushFrame(frame);
      const rows=frame.frame.payload.snapshot.rows.window;
      const marker=rows.filter(item=>item.sourceCommandId===command.commandId && item.kind==='timelineMarker');
      assert.equal(marker.length,1);
      assert.equal(marker[0].turnId,source);
      assert.ok(!rows.some(item=>item.kind==='userInput' && item.sourceCommandId===command.commandId));
    };
    let row=await open(sessionId);
    h.dropNextPost();loseNativeAck=true;
    await submit(row,'/compress');
    const first=await waitForCompaction(()=>commands[0],command=>command?.type==='compact');
    assert.equal(first.payload.modelSelection.options.reasoningLevel,'default');
    assert.equal(first.payload.observation,original.managedCompaction.observation);
    assert.equal(first.payload.sourceTurnId,original.managedCompaction.sourceTurnId);
    await waitForCompaction(()=>queries,items=>items.some(item=>JSON.stringify(item)===JSON.stringify(key(first))));
    await applied(row,first,original.managedCompaction.sourceTurnId);
    assert.equal(await row.editor.textContent(),'/compress');
    assert.equal(h.posts.length,1);
    assert.ok(h.gets.filter(path=>path.endsWith(first.commandId)).length>=2);
    assert.equal(h.store.turns(sourceSession).length,1);
    assert.equal(h.exchanges.filter(item=>item.compact).length,1);
    await assert.rejects(native.send(first,{workspacePath:otherWorkspace}),/compactUnsupported/);
    await row.page.close();
    await native.close();native=createNative();
    await app.stop();app=start();await ready();
    assert.equal((await resultOf(first)).result.state,'applied');
    assert.equal((await native.query([key(first)])).results[0].result.result.state,'applied');
    assert.equal((await rpc('v4/commands/query',{commands:[key(first,randomUUID())]})).results[0].result.status,'failed');

    const next=await ordinary('ORIGINAL_AFTER_COMPACTION');
    assert.match(h.exchanges.filter(item=>!item.compact).at(-1).text,new RegExp(h.summary));
    assert.doesNotMatch(h.exchanges.filter(item=>!item.compact).at(-1).text,/ORIGINAL_PRE_COMPACT_CONTEXT/);
    const current=(await subscribeStdio(sessionId)).frame.frame.payload.snapshot;
    const set=commandEnvelope(randomUUID(),'switchModelConfig',{provider:'project-gateway',model:h.model,thought:'low'});
    assert.equal((await rpc('v4/command',{...set,workspace:ws,sessionId,baseRevision:current.revision})).status,'accepted');
    const saved=await waitForCompaction(()=>h.bench(sourceSession),bench=>bench.managedCompaction?.level==='low');
    assert.equal(saved.managedCompaction.sourceTurnId,next.managedCompaction.sourceTurnId);
    assert.equal(saved.modelSelection.choice.level,'low');
    const stale={...first,commandId:randomUUID(),workspace:ws,baseLogEpoch:current.logEpoch,baseRevision:current.revision,
      payload:{...first.payload,sourceTurnId:next.managedCompaction.sourceTurnId,observation:next.managedCompaction.observation}};
    assert.equal((await rpc('v4/command',stale)).status,'stale');
    assert.equal(h.posts.length,1);
    assert.equal((await app.request('v4/command',{...stale,workspace:{workspacePath:otherWorkspace,workspaceKey:otherWorkspace}})).error?.code,-32602);
    row=await open(sessionId);
    await submit(row,'/compact');
    const second=await waitForCompaction(()=>commands[1],command=>command?.type==='compact');
    assert.equal(second.payload.modelSelection.options.reasoningLevel,'low');
    assert.equal(second.payload.observation,saved.managedCompaction.observation);
    await applied(row,second,saved.managedCompaction.sourceTurnId);
    assert.equal(h.posts.length,2);
    assert.equal(h.store.turns(sourceSession).length,2);
    assert.equal(h.exchanges.filter(item=>item.compact).length,2);
    const recovered=await resultOf(second);
    assert.equal(recovered.result.state,'applied');
    assert.equal(recovered.result.sourceTurnId,saved.managedCompaction.sourceTurnId);

    await row.page.close();
    const beforeUnknown=await ordinary('THIRD_ORIGINAL_CONTEXT'+' repeat original context to compact'.repeat(100));
    row=await open(sessionId);
    const held=h.holdNextSdkCompaction();
    await submit(row,'/compress');
    const third=await waitForCompaction(()=>commands[2],command=>command?.type==='compact');
    await held;
    assert.equal(third.payload.sourceTurnId,beforeUnknown.managedCompaction.sourceTurnId);
    assert.equal((await h.receipt(sourceSession,third.commandId)).state,'running');
    await h.reopen();
    const unknown=await waitForCompaction(()=>resultOf(third),ack=>ack.result?.state==='unknown');
    assert.equal(unknown.status,'failed');
    await row.watch(row.page.getByRole('button',{name:'Check status'}).click());
    await row.watch(row.page.getByText('The original compaction outcome could not be confirmed.').waitFor());
    assert.equal(await row.editor.textContent(),'/compress');
    assert.equal((await rpc('v4/command',{...third,workspace:ws})).result.state,'unknown');
    assert.equal(h.posts.length,3);
    assert.equal(h.store.turns(sourceSession).length,3);
    assert.equal(h.exchanges.filter(item=>item.compact).length,3);
    await h.stopWorker();
    assert.equal((await resultOf(third)).result.state,'unknown');
  });

test('managed rename refuses exact older H before any rename request',
  {skip:!process.env.SONETTO_TEST_OLD_RENAME_H_CHECKOUT},async t=>{
    const f=await realProjectFixture(t,undefined,process.env.SONETTO_TEST_OLD_RENAME_H_CHECKOUT);
    let renameRequests=0;
    const server=createServer((req,res)=>{
      if (req.url.includes('/workbench/tasks/rename/')) renameRequests++;
      return f.api(req,res);
    });
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    t.after(()=>closeStub({server}));
    const binding=join(profile,'managed-rename-older.json');
    writeFileSync(binding,JSON.stringify({origin:'http://127.0.0.1:'+server.address().port,
      project:f.project,session:f.sessions.Vertin,workspace,model:'fixture',pairingToken:f.pairingToken}));
    const app=startAppServer({SONETTO_FUSED_PROJECT:binding});
    t.after(()=>app.stop());
    await app.waitFor(m=>m.params?.phase==='ready','legacy rename startup');
    const sessionId='sess_'+f.sessions.Vertin;
    const previous=(await app.request('session/list',{workspace:workspaceRef(),sessionIds:[sessionId]})).result.sessions[0];
    const intent=commandEnvelope(randomUUID(),'renameSession',{title:'Refuse the newer rename',
      expectedTitleVersion:'a'.repeat(64),managedSessionRenameVersion:1});
    const reply=await app.request('v4/command',{...intent,sessionId,workspace:{workspacePath:workspace,workspaceKey:workspace}});
    assert.equal(reply.result.status,'rejected');
    assert.equal(reply.result.reasonCode,'project_session_rename_unavailable');
    assert.equal(renameRequests,0);
    const row=(await app.request('v4/sessionsIndex/reconcile',{workspaceId:workspace,sessionIds:[sessionId]})).result.sessions[0];
    assert.equal(row.managedTitleVersion,null);
    assert.equal(row.title,previous.title);
  });

test('managed rename uses the displayed title version, original H receipt and cold native rows',
  {skip:!process.env.SONETTO_TEST_H_CHECKOUT,timeout:90_000},async t=>{
    const f=await realProjectFixture(t);
    let api=f.api, legacy=false, raceTitle, dropReply=false, posts=0;
    const server=createServer(async(req,res)=>{
      if (legacy && req.method==='GET' && req.url.includes('&view=index')) {
        const result=await f.request(api,'GET',req.url,undefined,{authorization:req.headers.authorization});
        delete result.body.capabilities;
        res.writeHead(result.status,{'content-type':'application/json'}).end(JSON.stringify(result.body));
        return;
      }
      if (req.method==='POST' && req.url.includes('/workbench/tasks/rename/')) {
        posts++;
        const body=JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString());
        const headers={authorization:req.headers.authorization};
        if (raceTitle) {
          const rival=req.url.replace(/\/[0-9a-f-]{36}\?/,'/'+randomUUID()+'?');
          const committed=await f.request(api,'POST',rival,{...body,title:raceTitle},headers);
          assert.equal(committed.status,200);
          raceTitle=undefined;
        }
        const result=await f.request(api,'POST',req.url,body,headers);
        if (dropReply) {dropReply=false;res.destroy();return;}
        res.writeHead(result.status,{'content-type':'application/json'}).end(JSON.stringify(result.body));
        return;
      }
      return api(req,res);
    });
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    t.after(()=>closeStub({server}));
    const binding=join(profile,'managed-rename-real.json');
    writeFileSync(binding,JSON.stringify({origin:'http://127.0.0.1:'+server.address().port,
      project:f.project,session:f.sessions.Vertin,workspace,model:'fixture',pairingToken:f.pairingToken}));
    const options={SONETTO_FUSED_PROJECT:binding};
    let app=startAppServer(options);
    t.after(()=>app.stop());
    const ready=()=>app.waitFor(m=>m.params?.phase==='ready','rename startup');
    await ready();
    const rpc=async(method,params)=>{
      const reply=await app.request(method,params);
      assert.equal(reply.error,undefined,JSON.stringify(reply));
      return reply.result;
    };
    const target='sess_'+randomUUID(), other='sess_'+randomUUID();
    for (const id of [target,other]) {
      await rpc('v4/command',{...commandEnvelope(randomUUID(),'createSession',{workspaceId:workspace,sessionId:id}),sessionId:null});
      await rpc('v4/command',sendTextEnvelope(randomUUID(),id===target?'Title A':'Other original title',{sessionId:id}));
    }
    const get=async (id=target)=>(await rpc('v4/sessionsIndex/reconcile',{workspaceId:workspace,sessionIds:[id]})).sessions[0];
    const doRename=(title,expectedTitleVersion,commandId=randomUUID(),sessionId=target)=>
      ({...commandEnvelope(commandId,'renameSession',{title,expectedTitleVersion,managedSessionRenameVersion:1}),
        sessionId,workspace:{workspacePath:workspace,workspaceKey:workspace}});
    const submit=(title,version,key)=>rpc('v4/command',doRename(title,version,key));
    const first=await get();
    assert.equal(first.title,'Title A');
    assert.match(first.managedTitleVersion,/^[0-9a-f]{64}$/);
    legacy=true;
    assert.equal((await get()).managedTitleVersion,null);
    assert.equal((await submit('Old H must refuse',first.managedTitleVersion)).reasonCode,'project_session_rename_unavailable');
    assert.equal(posts,0);
    legacy=false;
    assert.ok((await app.request('v4/command',{...doRename('Unmarked',first.managedTitleVersion),payload:{title:'Unmarked'}})).error);
    assert.ok((await app.request('v4/command',{...doRename('Wrong workspace',first.managedTitleVersion),
      workspace:{workspacePath:workspace,workspaceKey:otherWorkspace}})).error);
    const otherBefore=await get(other);
    const lostKey=randomUUID();
    dropReply=true;
    const firstAck=await submit('Title B',first.managedTitleVersion,lostKey);
    assert.equal(firstAck.status,'accepted');
    assert.equal(firstAck.result.expectedTitleVersion,first.managedTitleVersion);
    assert.equal(firstAck.result.titleDigest,createHash('sha256').update(JSON.stringify('Title B')).digest('hex'));
    assert.equal(posts,1);
    const titleB=await get();
    assert.equal(titleB.title,'Title B');
    assert.equal(titleB.titleSource,'custom');
    assert.equal((await submit('From stale dialog',first.managedTitleVersion)).status,'stale');
    assert.equal(posts,1);
    assert.equal((await submit('Title B',titleB.managedTitleVersion,lostKey)).reasonCode,'project_session_rename_request_conflict');
    assert.equal(posts,1);
    raceTitle='Title from competing client';
    assert.equal((await submit('Loses in H CAS',titleB.managedTitleVersion)).status,'stale');
    assert.equal(posts,2);
    const winner=await get();
    assert.equal(winner.title,'Title from competing client');
    assert.deepEqual(await get(other),otherBefore);
    const unchanged=await submit(winner.title,winner.managedTitleVersion);
    assert.equal(unchanged.status,'noop');
    assert.equal(unchanged.result.titleVersion,winner.managedTitleVersion);
    assert.equal(posts,3);

    const {StateStore}=await import(pathToFileURL(join(process.env.SONETTO_TEST_H_CHECKOUT,'dist/state.js')));
    const reopened=new StateStore(f.config.dataDir);
    t.after(()=>reopened.close());
    api=f.handler(reopened);
    await app.stop();
    app=startAppServer(options);
    await ready();
    const key={sessionId:target,commandId:lostKey,managedSessionRenameVersion:1};
    const recovered=(await rpc('v4/commands/query',{commands:[key]})).results[0];
    assert.deepEqual(recovered.result.result,firstAck.result);
    assert.deepEqual((await submit('Title B',first.managedTitleVersion,lostKey)).result,firstAck.result);
    assert.equal(posts,3);
    assert.equal((await rpc('v4/commands/query',{commands:[{...key,commandId:randomUUID()}]})).results[0].result,'unknown');
    assert.equal((await rpc('session/list',{workspace:workspaceRef(),sessionIds:[target]})).sessions[0].title,winner.title);
    const subscription=(await rpc('v4/conversation/subscribe',subscribeParams('conversation/'+target))).ack;
    const frame=await app.waitFor(message=>message.params?.subscriptionId===subscription.subscriptionId &&
      message.params.deliveryKind==='initial','managed title meta');
    assert.equal(frame.params.frame.payload.snapshot.meta.title,winner.title);
    assert.equal(frame.params.frame.payload.snapshot.meta.titleSource,'custom');
    if (process.env.SONETTO_TEST_CHROMIUM) {
      const probe=await promisify(execFile)(process.execPath,['--import','tsx',join(repo,'test-support/rename-host-probe.mjs'),
        CHECKOUT,join(runtime.app,'server.mjs'),binding,target],{cwd:CHECKOUT,timeout:70_000,
        env:{...process.env,...BASE_ENV,TSX_TSCONFIG_PATH:join(CHECKOUT,'packages/ui/tsconfig.json')}});
      for (const line of probe.stdout.split('\n').filter(line=>line.startsWith('Verified managed rename')))
        t.diagnostic(line);
    }
  });

test('Guardian Continue uses the original native task and cold command lookup without another submission',
  {skip: !process.env.SONETTO_TEST_H_CHECKOUT, timeout:35000},async t=>{
    const [requestId,waitRunId,successor,planIssueId]=Array.from({length:4},()=>randomUUID());
    const nativePosts=[];
    let phase='waiting', binding, dispatch;
    let unblock, entered;
    const receiverStarted=new Promise(resolve=>{entered=resolve;});
    const receiverDelay=new Promise(resolve=>{unblock=resolve;});
    const adapter=createServer(async(req,res)=>{
      const reply=(status,value)=>{res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify(value));};
      if(req.headers.authorization!=='Bearer '+'a'.repeat(64)) return reply(401,{error:'unauthorized'});
      const parts=decodeURIComponent(req.url).split('/').slice(4);
      const body=await Array.fromAsync(req);
      const data=body.length?JSON.parse(Buffer.concat(body)):undefined;
      if(req.method==='PUT' && parts.length===0) {
        binding=data;
        return reply(200,{sonetto:{...binding,projectId:'Native task test'}});
      }
      if(parts[0]==='roles') return reply(200,{roles:[]});
      if(req.method==='POST' && parts.length===1 && parts[0]==='tasks') dispatch=data;
      if(parts[2]==='resume-implementation' && req.method==='POST') {
        nativePosts.push(data);
        if(phase==='pressure') return reply(409,{error:'guardian_resources_still_waiting'});
        entered();
        await receiverDelay;
        phase='unreadable';
        return reply(503,{error:'guardian_wait_unconfirmed'});
      }
      if(parts[2]==='implementation-resume-receipts' && req.method==='GET') {
        if(phase==='unreadable') return reply(503,{error:'guardian_wait_unconfirmed'});
        if(parts[1]!==requestId || parts[3]!=='1' || parts[4]!==waitRunId)
          return reply(409,{error:'guardian_wait_changed'});
        return reply(200,{requestId,generation:1,waitRunId,runId:phase==='accepted'?successor:null,
          taskId:dispatch.taskId,sourceTurnId:dispatch.sourceTurnId});
      }
      if(parts[0]==='tasks' && dispatch) {
        const {brief,...identity}=dispatch;
        return reply(200,{sonetto:{...binding,...identity,projectId:'Native task test'},status:'blocked',
          paperclip:{issueId:null,planIssueId},turns:[],delivery:null,resourceWait:{stages:['implement']},
          implementationWaitRunId:waitRunId});
      }
      return reply(404,{error:'not_found'});
    });
    await new Promise(resolve=>adapter.listen(0,'127.0.0.1',resolve));
    t.after(()=>{unblock();return closeStub({server:adapter});});
    const makeExtraEnv=config=>{
      const token=join(config.dataDir,'c1-adapter-key');
      writeFileSync(token,'a'.repeat(64),{mode:0o600});
      return {MUSE_PAPERCLIP_ADAPTER_URL:'http://127.0.0.1:'+adapter.address().port,MUSE_PAPERCLIP_TOKEN_FILE:token};
    };
    const {api,request,project,store,sessions,pairingToken,handler,env,config}=await realProjectFixture(t,makeExtraEnv);
    const hFile=name=>pathToFileURL(join(process.env.SONETTO_TEST_H_CHECKOUT,'dist',name+'.js')).href;
    const {ProjectHarnessChat}=await import(hFile('project-harness-chat'));
    const {StateStore}=await import(hFile('state'));
    const team=ProjectHarnessChat.configured(store,env);
    const job=team.send(sessions.Vertin,'Continue this same original work item');
    const owner={authorization:'Bearer '+pairingToken};
    const started=await request(api,'POST',`/v1/sessions/${sessions.Vertin}/workbench/team/tasks`,
      {requestId,sourceTurnId:job.id,brief:'Retain original worker'},owner);
    assert.equal(started.status,202,JSON.stringify(started));
    assert.equal(started.body.implementationWaitRunId,waitRunId);
    let activeApi=api;
    const server=createServer((req,res)=>activeApi(req,res));
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    t.after(()=>closeStub({server}));
    const source='sess_'+sessions.Vertin, peer='sess_'+randomUUID();
    const launch=session=>{
      const path=join(profile,'guardian-'+session+'.json');
      writeFileSync(path,JSON.stringify({origin:'http://127.0.0.1:'+server.address().port,
        project,session:session.slice(5),workspace,model:'fixture',pairingToken}));
      return startAppServer({SONETTO_FUSED_PROJECT:path});
    };
    let app=launch(source);
    const other=launch(source);
    t.after(()=>Promise.all([app.stop(),other.stop()]));
    const projected=async (client,session)=>{
      await client.waitFor(m=>m.params?.phase==='ready','Guardian stdio ready');
      const sub=await client.request('v4/conversation/subscribe',subscribeParams('conversation/'+session));
      assert.ok(sub.result?.ack,JSON.stringify(sub));
      const frame=await client.waitFor(m=>m.params?.subscriptionId===sub.result.ack.subscriptionId &&
        m.params.deliveryKind==='initial','Guardian workbench snapshot');
      return frame.params.frame.payload.snapshot.pendingInteractions;
    };
    const waiting=(await projected(app,source)).find(item=>item.interactionId.startsWith('guardian-resume:'));
    assert.ok(waiting);
    assert.deepEqual(waiting.payload.options,[{optionId:'continue-implementation',label:'继续实施'}]);
    assert.equal(waiting.payload.freeText,false);
    await other.waitFor(m=>m.params?.phase==='ready','second native session ready');
    const created=await other.request('v4/command',{
      ...commandEnvelope(randomUUID(),'createSession',{workspaceId:workspace,sessionId:peer}),sessionId:null});
    assert.equal(created.result?.result?.sessionId,peer,JSON.stringify(created));
    assert.ok(!(await projected(other,peer)).some(item=>item.interactionId===waiting.interactionId));
    const mirror=await request(api,'GET',`/v1/sessions/${sessions.Sonetto}/workbench`,undefined,owner);
    assert.equal(mirror.body.team.tasks[0].resourceWait,undefined);
    const decide=(client,session,commandId,answer={optionId:'continue-implementation'},interactionId=waiting.interactionId)=>
      client.request('v4/command',{...commandEnvelope(commandId,'resolveInteraction',{interactionId,answer}),sessionId:session});
    assert.equal((await decide(app,source,randomUUID(),{freeText:'continue-implementation'})).result.status,'rejected');
    assert.equal((await decide(other,peer,randomUUID())).result.status,'stale');
    assert.equal((await decide(app,source,randomUUID(),undefined,waiting.interactionId.replace(waitRunId,randomUUID()))).result.status,'stale');
    assert.equal(nativePosts.length,0);

    phase='pressure';
    const rejectedId=randomUUID();
    assert.equal((await decide(app,source,rejectedId)).result.reasonCode,'guardian_resources_still_waiting');
    phase='waiting';
    const commandId=randomUUID(), duplicateId=randomUUID();
    const sent=decide(app,source,commandId);
    await receiverStarted;
    const duplicated=decide(app,source,duplicateId);
    unblock();
    assert.ok((await sent).error);
    assert.ok((await duplicated).error);
    assert.equal(nativePosts.length,2);
    assert.ok(nativePosts.every(post=>post.waitRunId===waitRunId && post.taskId===job.id && post.sourceTurnId===job.id));

    phase='accepted';
    await app.stop();
    const reopened=new StateStore(config.dataDir);
    t.after(()=>reopened.close());
    activeApi=handler(reopened);
    app=launch(source);
    await app.waitFor(m=>m.params?.phase==='ready','cold Guardian stdio ready');
    const query=async (client,session,id)=>(await client.request('v4/commands/query',
      {commands:[{sessionId:session,commandId:id}]})).result.results[0].result;
    assert.equal((await query(app,source,commandId)).status,'accepted');
    assert.equal((await query(app,source,duplicateId)).status,'accepted');
    assert.equal((await query(app,source,rejectedId)).reasonCode,'guardian_resources_still_waiting');
    assert.equal(await query(other,peer,commandId),'unknown');
    assert.equal((await decide(app,source,commandId)).result.status,'accepted');
    assert.equal((await decide(app,source,commandId,undefined,
      waiting.interactionId.replace(waitRunId,randomUUID()))).result.reasonCode,'guardian_command_conflict');
    assert.equal(nativePosts.length,2);
    const receipt=await request(activeApi,'GET',`/v1/sessions/${sessions.Vertin}/workbench/team/resume-commands/${commandId}`,undefined,owner);
    assert.deepEqual(receipt.body,{requestId,generation:1,waitRunId,runId:successor,commandId});
  });

const admissionWorkspaceRef=path=>({workspacePath:path,workspaceKey:path});
const admissionCommandId=()=>randomUUID().replace(/^(.{14})4/,(_,prefix)=>prefix+'7');
const admissionCreate=()=>({
  ...commandEnvelope(admissionCommandId(),'createSession',{workspaceId:workspace,sessionId:'sess_'+randomUUID(),
    managedSessionAdmissionVersion:1,config:{mode:'build',planEnabled:false,followupMode:'queue'}}),
  workspace:admissionWorkspaceRef(workspace),sessionId:null,
});
const admissionSend=(target,configuration,text='First message on the original draft')=>({
  ...commandEnvelope(admissionCommandId(),'sendText',{text,requestedDelivery:'queue',managedSessionAdmissionVersion:1,configuration,genUiContext:[]}),
  sessionId:target,workspace:admissionWorkspaceRef(workspace),
});
const admissionQuery=command=>({commands:[{sessionId:command.sessionId,commandId:command.commandId,managedSessionAdmissionVersion:1}]});
const admissionOptions='v4/managedSessionAdmission/options';

test('managed team work starts from the original sendText and cold query through real H',
  {skip:!process.env.SONETTO_TEST_H_CHECKOUT,timeout:35000},async t=>{
  const {api,request,store,pairingToken,workerToken,auth,config,cleanup,handler}=await realProjectFixture(t,
    ()=>({MUSE_HARNESS_TEAM_CATALOG_AUTHORITY:'sqlite-v1'}));
  const owner={authorization:'Bearer '+pairingToken};
  const affinity=createHash('sha256').update('team-start-stdio affinity').digest('hex');
  const registered=await request(api,'POST','/v1/workbench/windows-projects/v1',{
    requestId:randomUUID(),hostId:randomUUID(),directoryKey:createHash('sha256').update(workspace).digest('hex'),
    workspaceAffinity:affinity,title:'W16 stdio fixture',
  },{...owner,'x-sonetto-worker-authorization':'Bearer '+workerToken});
  assert.equal(registered.status,200,JSON.stringify(registered.body));
  const {project,rootSessionId}=registered.body, root='/v1/sessions/'+rootSessionId;
  const catalog=await request(api,'GET',root+'/workbench/team/templates/dev/config/v1',undefined,owner);
  assert.equal(catalog.status,200,JSON.stringify(catalog.body));
  await request(api,'POST','/v1/harness/Vertin/claim',{project,affinity,worker:randomUUID()},auth);
  let active=api, app, cold, lose, legacy=false;
  const writes=[];
  const server=createServer(async(req,res)=>{
    if (legacy && req.url.includes('/team-work-start/v1')) return res.writeHead(404,{'content-type':'application/json'}).end('{"error":"not_found"}');
    if (req.method!=='POST') return active(req,res);
    const body=JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString());
    const result=await request(active,'POST',req.url,body,req.headers);
    writes.push({path:req.url,body});
    if (lose && body.requestId===lose && result.status===200) { lose=undefined; return res.destroy(); }
    res.writeHead(result.status,{'content-type':'application/json'}).end(JSON.stringify(result.body));
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  cleanup(async()=>{await app?.stop();await closeStub({server});cold?.close();});
  const binding=join(profile,'team-work-start-v1.json');
  writeFileSync(binding,JSON.stringify({origin:'http://127.0.0.1:'+server.address().port,project,session:rootSessionId,
    workspace,model:'fixture-model',pairingToken}));
  const launch=async()=>{
    app=startAppServer({SONETTO_FUSED_PROJECT:binding});
    await app.waitFor(message=>message.params?.phase==='ready','team work stdio ready');
  };
  await launch();
  const rpc=async(method,params)=>{
    const response=await app.request(method,params);
    assert.equal(response.error,undefined,JSON.stringify(response));
    return response.result;
  };
  assert.equal((await rpc('runtime/capabilities',{})).managedTeamWorkStartVersion,1);
  const create=admissionCreate(),sessionId=create.payload.sessionId;
  assert.equal((await rpc('v4/command',create)).status,'accepted');
  const scoped={workspace:admissionWorkspaceRef(workspace),sessionId};
  const state=()=>rpc('v4/managedTeamWorkStart/state',scoped);
  assert.equal((await state()).teamWork.phase,'draft');
  const commandId=admissionCommandId();
  const command={...commandEnvelope(commandId,'sendText',{
    text:'  /astra ',mode:'plan',planEnabled:true,requestedDelivery:'queue',managedTeamWorkStartVersion:1,
    configuration:{template:{id:'dev',expectedVersion:catalog.body.version},preset:'minimal'},attachments:[],conversationQuotes:[],
  }),...scoped};
  const query=async id=>(await rpc('v4/commands/query',{commands:[{
    sessionId,commandId:id,managedTeamWorkStartVersion:1,
  }]})).results[0].result;
  assert.equal(await query(commandId),'unknown');
  assert.equal((await app.request('v4/command',{...command,payload:{...command.payload,text:'/astra now'}})).error.code,-32602);
  assert.equal((await app.request('v4/command',{...command,workspace:admissionWorkspaceRef(otherWorkspace)})).error.code,-32602);
  legacy=true;
  assert.equal((await rpc('runtime/capabilities',{})).managedTeamWorkStartVersion,undefined);
  assert.equal((await rpc('v4/command',command)).reasonCode,'team_work_unsupported');
  assert.equal(writes.filter(item=>item.path.includes('team-work-start')).length,0);
  legacy=false;
  lose=commandId;
  assert.equal((await app.request('v4/command',command)).error.code,-32603);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM harness_team_work_starts').get().n,1);
  await app.stop();
  cold=new store.constructor(config.dataDir);
  active=handler(cold);
  await launch();
  const ack=await query(commandId);
  assert.equal(ack.status,'accepted');
  assert.equal(ack.result.type,'managedTeamWorkStart');
  assert.equal(ack.result.sessionId,sessionId);
  assert.equal(ack.result.sessionConfiguration.preset,'minimal');
  assert.equal(ack.result.teamWork.start.sourceTurnId,ack.result.turnId);
  assert.equal(cold.turn(ack.result.turnId).message,'/astra');
  assert.equal(cold.db.prepare('SELECT 1 FROM harness_job_plan WHERE job=?').get(ack.result.turnId),undefined);
  assert.deepEqual((await state()).teamWork,ack.result.teamWork);
  assert.deepEqual((await rpc('v4/command',command)).result,ack.result);
  assert.equal(await query(admissionCommandId()),'unknown');
  assert.equal(writes.filter(item=>item.path.endsWith('/messages')).length,0);
  assert.equal(cold.db.prepare('SELECT count(*) AS n FROM harness_role_tasks').get().n,0);
  assert.equal(cold.db.prepare('SELECT count(*) AS n FROM harness_workflow_runs').get().n,0);
});

test('managed session admission v1 forwards choices and recovers only original receipts through G and H restart',
  {skip:!process.env.SONETTO_TEST_H_CHECKOUT,timeout:35000},async t=>{
    const template={id:'admission-fixture',name:'Minimal fixture',version:'fixture-1',defaultPreset:'minimal',roles:[]};
    let activeTemplate=template;
    const fixtureToken='a'.repeat(64);
    const adapter=createServer((req,res)=>{
      const reply=(status,data)=>res.writeHead(status,{'content-type':'application/json'}).end(JSON.stringify(data));
      if(req.headers.authorization!=='Bearer '+fixtureToken) return reply(401,{error:'unauthorized'});
      if(req.url==='/v1/team/templates') return reply(200,{templates:activeTemplate?[activeTemplate]:[]});
      if(req.url==='/v1/team/templates/'+template.id && activeTemplate) return reply(200,activeTemplate);
      return reply(404,{error:'team_template_not_found'});
    });
    await new Promise(resolve=>adapter.listen(0,'127.0.0.1',resolve));
    t.after(()=>closeStub({server:adapter}));
    const {api,request,store,pairingToken,workerToken,auth,config,cleanup,handler,sessions}=await realProjectFixture(t,config=>{
      const tokenFile=join(config.dataDir,'admission-adapter-token');
      writeFileSync(tokenFile,fixtureToken);
      return {MUSE_PAPERCLIP_ADAPTER_URL:'http://127.0.0.1:'+adapter.address().port,MUSE_PAPERCLIP_TOKEN_FILE:tokenFile};
    });
    const owner={authorization:'Bearer '+pairingToken};
    const digest=value=>createHash('sha256').update(value).digest('hex');
    const affinity=digest(JSON.stringify([hostname(),config.dataDir,workspace]));
    const registration=await request(api,'POST','/v1/workbench/windows-projects/v1',
      {requestId:randomUUID(),hostId:randomUUID(),directoryKey:digest(workspace),workspaceAffinity:affinity,title:'Picked Windows fixture'},
      {...owner,'x-sonetto-worker-authorization':'Bearer '+workerToken});
    assert.equal(registration.status,200,JSON.stringify(registration));
    const {project,rootSessionId}=registration.body;
    const root='/v1/sessions/'+rootSessionId;
    const tasks=root+'/workbench/tasks?project='+encodeURIComponent(project);
    let serve=api, reusedStore, dropRequestId, stripCreateProof=false;
    const claim=worker=>request(serve,'POST','/v1/harness/Vertin/claim',{project,worker,affinity},auth);
    assert.equal((await claim(randomUUID())).status,200);
    const writes=[];
    const server=createServer(async(req,res)=>{
      if(req.method!=='POST') return serve(req,res);
      const input=JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString());
      const response=await request(serve,'POST',req.url,input,req.headers);
      writes.push({path:req.url,input,status:response.status,result:response.body});
      if(input.requestId===dropRequestId && response.status<300) { dropRequestId=undefined; return res.destroy(); }
      if(stripCreateProof && req.url===tasks) delete response.body.admissionVersion;
      return res.writeHead(response.status,{'content-type':'application/json'}).end(JSON.stringify(response.body));
    });
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    const binding=join(profile,'session-admission-v1.json');
    const options={origin:'http://127.0.0.1:'+server.address().port,project,session:rootSessionId,
      workspace,model:'fixture-model',pairingToken};
    writeFileSync(binding,JSON.stringify(options));
    let app;
    cleanup(async()=>{await app?.stop();await closeStub({server});reusedStore?.close();});
    const launch=async(path=binding)=>{
      app=startAppServer({SONETTO_FUSED_PROJECT:path});
      await app.waitFor(m=>m.params?.phase==='ready','admission G ready');
    };
    await launch();
    const rpc=async(method,params)=>{
      const result=await app.request(method,params);
      assert.equal(result.error,undefined,JSON.stringify(result));
      return result.result;
    };
    const lookup=async command=>(await rpc('v4/commands/query',admissionQuery(command))).results[0].result;
    const snapshot=async id=>{
      const {ack}=await rpc('v4/conversation/subscribe',subscribeParams('conversation/'+id));
      const frame=(await app.waitFor(m=>m.params?.subscriptionId===ack.subscriptionId,'admission snapshot')).params.frame;
      await rpc('v4/conversation/unsubscribe',{subscriptionId:ack.subscriptionId});
      return frame.payload.snapshot.config.sessionConfiguration;
    };
    assert.deepEqual(await rpc('runtime/capabilities',{}),{managedSessionAdmissionVersion:1});
    assert.deepEqual(await rpc(admissionOptions,{workspace:admissionWorkspaceRef(workspace)}),{
      version:1,defaultPreset:'standard',presets:[{id:'standard',name:'Standard'},{id:'minimal',name:'Minimal'}],
      templatesAvailable:true,templates:[{id:template.id,name:template.name,version:template.version,defaultPreset:template.defaultPreset}],
    });
    assert.equal((await app.request(admissionOptions,{workspace:admissionWorkspaceRef(otherWorkspace)})).error.code,-32602);
    assert.equal((await app.request(admissionOptions,{workspace:admissionWorkspaceRef(workspace),workerToken})).error.code,-32602);
    const badCreate=admissionCreate();
    assert.match(badCreate.commandId,/^.{14}7/);
    assert.equal((await app.request('v4/command',{...badCreate,workspace:admissionWorkspaceRef(otherWorkspace)})).error.code,-32602);
    assert.equal((await app.request('v4/command',{...badCreate,workspace:{workspacePath:workspace,workspaceKey:otherWorkspace}})).error.code,-32602);
    assert.deepEqual(writes,[]);

    const draft={version:1,state:'draft'};
    const choice={id:template.id,expectedVersion:template.version};
    const expected=(template,preset,presetSource)=>({version:1,state:'frozen',template,preset,presetSource});
    let original;
    for(const [index,[configuration,frozen]] of [
      [{template:null},expected(null,'standard','project')],
      [{template:choice},expected({id:template.id,version:template.version},'minimal','template')],
      [{template:choice,preset:'standard'},expected({id:template.id,version:template.version},'standard','explicit')],
    ].entries()) {
      const create=admissionCreate();
      const target=create.payload.sessionId;
      if(index===2) {
        dropRequestId=create.commandId;
        assert.equal((await app.request('v4/command',create)).error.code,-32603);
        await app.stop();await launch();
      } else assert.deepEqual((await rpc('v4/command',create)).result,
        {type:'createSession',sessionId:target,managedSessionAdmissionVersion:1});
      assert.deepEqual((await lookup(create)).result,{type:'createSession',sessionId:target,managedSessionAdmissionVersion:1});
      assert.deepEqual(await snapshot(target),draft);
      const send=admissionSend(target,configuration);
      const sendPath='/v1/sessions/'+target.slice(5)+'/workbench/admission/v1?project='+encodeURIComponent(project)+'&root='+rootSessionId;
      assert.equal((await lookup(send)),'unknown');
      const postsBeforeSend=writes.length;
      assert.equal((await app.request('v4/command',{...send,sessionId:'sess_'+sessions.Vertin})).error.code,-32602);
      assert.equal((await app.request('v4/command',{...send,payload:{...send.payload,requestedDelivery:'startNow'}})).error.code,-32602);
      assert.equal((await app.request('v4/command',{...send,payload:{...send.payload,managedSessionAdmissionVersion:undefined}})).error.code,-32602);
      assert.equal((await app.request('v4/command',{...send,payload:{...send.payload,managedQueueCommandVersion:1}})).error.code,-32602);
      assert.equal((await app.request('v4/command',{...send,payload:{...send.payload,genUiContext:[{}]}})).error.code,-32602);
      assert.equal(writes.length,postsBeforeSend);
      let ack;
      if(index===2) {
        dropRequestId=send.commandId;
        assert.equal((await app.request('v4/command',send)).error.code,-32603);
      } else ack=await rpc('v4/command',send);
      const post=writes.at(-1);
      assert.deepEqual({path:post.path,input:post.input,status:post.status},
        {path:sendPath,input:{requestId:send.commandId,message:send.payload.text,configuration},status:202});
      const result={type:'managedSessionAdmission',sessionId:target,turnId:post.result.id,sessionConfiguration:frozen};
      if(ack) assert.deepEqual(ack.result,result);
      assert.deepEqual(await snapshot(target),frozen);
      const worker=randomUUID(),picked=await claim(worker);
      assert.equal(picked.body.job.id,result.turnId);
      assert.equal(picked.body.job.agentPreset,frozen.preset);
      assert.equal(picked.body.job.context.session,target.slice(5));
      assert.equal((await request(serve,'POST','/v1/harness/Vertin/'+result.turnId,
        {worker,kind:'completed',seq:1,text:'Admission fixture complete'},auth)).status,200);
      if(index===2) original={create,send,target,result};
    }

    const {create,send,target,result}=original;
    const tail=sendTextEnvelope(admissionCommandId(),'Ordinary follow-up',{sessionId:target});
    assert.equal((await rpc('v4/command',tail)).status,'accepted');
    assert.equal((await lookup(tail)),'unknown');
    const ordinary=await rpc('v4/commands/query',{commands:[{sessionId:target,commandId:tail.commandId}]});
    assert.equal(ordinary.results[0].result.status,'accepted');
    assert.equal(writes.filter(post=>post.path.endsWith('/messages')).length,1);
    const postsBeforeRestart=writes.length;
    await app.stop();
    await api.close();
    store.close();
    reusedStore=new store.constructor(config.dataDir);
    serve=handler(reusedStore);
    activeTemplate=null;
    await launch();
    assert.deepEqual((await lookup(create)).result.sessionId,target);
    assert.deepEqual((await lookup(send)).result,result);
    assert.equal(await lookup(tail),'unknown');
    assert.deepEqual(await snapshot(target),result.sessionConfiguration);
    assert.equal(writes.length,postsBeforeRestart);
    const replay=await rpc('v4/command',send);
    assert.deepEqual(replay.result,result);
    const changed=await rpc('v4/command',{...send,payload:{...send.payload,text:'Same id, different input'}});
    assert.equal(changed.reasonCode,'message_request_conflict');
    const competing=await rpc('v4/command',admissionSend(target,{template:null,preset:'minimal'},'A different command'));
    assert.equal(competing.reasonCode,'project_task_already_started');
    assert.equal((await request(serve,'GET','/v1/sessions/'+target.slice(5)+'/messages/'+tail.commandId,undefined,owner)).body.admissionVersion,undefined);

    const racedDraft=admissionCreate();
    const racedTarget=(await rpc('v4/command',racedDraft)).result.sessionId;
    const race=[
      admissionSend(racedTarget,{template:null,preset:'minimal'},'First competing input'),
      admissionSend(racedTarget,{template:null,preset:'standard'},'Second competing input'),
    ];
    const decisions=await Promise.all(race.map(command=>rpc('v4/command',command)));
    assert.deepEqual(decisions.map(decision=>decision.status).sort(),['accepted','stale']);
    const winner=decisions.findIndex(decision=>decision.status==='accepted');
    assert.equal(decisions[1-winner].reasonCode,'project_task_already_started');
    assert.deepEqual(await snapshot(racedTarget),expected(null,race[winner].payload.configuration.preset,'explicit'));
    assert.equal(await lookup(race[1-winner]),'unknown');
    assert.equal(reusedStore.turns(racedTarget.slice(5)).length,1);

    stripCreateProof=true;
    const unconfirmed=admissionCreate();
    assert.equal((await app.request('v4/command',unconfirmed)).error.code,-32603);
    assert.equal((await lookup(unconfirmed)).result.sessionId,unconfirmed.payload.sessionId);
    await app.stop();
    const wrongBinding=join(profile,'session-admission-wrong-pairing.json');
    writeFileSync(wrongBinding,JSON.stringify({...options,pairingToken:randomUUID()}));
    await launch(wrongBinding);
    assert.deepEqual(await rpc('runtime/capabilities',{}),{});
    assert.equal((await rpc('v4/command',admissionCreate())).reasonCode,'session_admission_unsupported');
    assert.equal(writes.at(-1).input.requestId,unconfirmed.commandId);
  });

const oldAdmissionG=process.env.SONETTO_TEST_OLD_ADMISSION_G;
const oldAdmissionH=process.env.SONETTO_TEST_OLD_ADMISSION_H;
test('managed session admission v1 stays closed with actual older G and older H while legacy sends still work',
  {skip:!process.env.SONETTO_TEST_H_CHECKOUT || !oldAdmissionG || !oldAdmissionH,timeout:25000},async t=>{
    const legacyRuntime={app:join(mkdtempSync(join(tmpdir(),'pb-runtime-')),'old-admission')};
    await stageAppServer({source:join(oldAdmissionG,'harness/app-server'),destination:legacyRuntime.app,checkout:CHECKOUT});
    for(const [name,checkout,fixture,hasEarlyCapability] of [
      ['new G with H before v1',oldAdmissionH,runtime,false],
      ['new G with H v1 without receipt proof',oldAdmissionG,runtime,true],
      ['G before v1 with old H',oldAdmissionH,legacyRuntime,false],
    ]) await t.test(name,async caseTest=>{
      const old=await realProjectFixture(caseTest,undefined,checkout);
      const writes=[];
      const server=createServer((req,res)=>{
        if(req.method==='POST') writes.push(req.url);
        return old.api(req,res);
      });
      await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
      const owner={authorization:'Bearer '+old.pairingToken};
      const hCapabilities=await old.request(old.api,'GET','/v1/sessions/'+old.sessions.Vertin+
        '/workbench/admission/v1?project='+encodeURIComponent(old.project),undefined,owner);
      if(hasEarlyCapability) {
        assert.equal(hCapabilities.body.version,1);
        assert.equal(hCapabilities.body.receiptVersion,undefined);
      } else assert.equal(hCapabilities.status,404);
      const binding=join(profile,'old-session-admission-'+randomUUID()+'.json');
      writeFileSync(binding,JSON.stringify({origin:'http://127.0.0.1:'+server.address().port,project:old.project,
        session:old.sessions.Vertin,workspace,model:'fixture-model',pairingToken:old.pairingToken}));
      const app=startAppServer({SONETTO_FUSED_PROJECT:binding},[],fixture);
      old.cleanup(async()=>{await app.stop();await closeStub({server});});
      await app.waitFor(m=>m.params?.phase==='ready','legacy admission G ready');
      assert.deepEqual((await app.request('runtime/capabilities',{})).result,{});
      const newCreate=admissionCreate();
      const refusal=await app.request('v4/command',newCreate);
      if(fixture===runtime) assert.equal(refusal.result.reasonCode,'session_admission_unsupported');
      else assert.equal(refusal.error.code,-32602);
      assert.equal(writes.length,0);
      const {managedSessionAdmissionVersion,...legacyPayload}=newCreate.payload;
      const created=(await app.request('v4/command',{...newCreate,payload:legacyPayload})).result;
      assert.equal(created.status,'accepted');
      const marked=admissionSend(created.result.sessionId,{template:null,preset:'minimal'});
      const markedRefusal=(await app.request('v4/command',marked)).result;
      assert.equal(markedRefusal.status,'rejected');
      assert.equal(markedRefusal.reasonCode,fixture===runtime?'session_admission_unsupported':'sonetto.guide.notSubmitted');
      assert.equal(writes.length,1);
      const ordinary=sendTextEnvelope(admissionCommandId(),'Ordinary old protocol',{sessionId:created.result.sessionId});
      assert.equal((await app.request('v4/command',ordinary)).result.status,'accepted');
      assert.equal(writes.at(-1),'/v1/sessions/'+created.result.sessionId.slice(5)+'/messages');
    });
  });

test('native prewarm and separate first send keep the same project task across cold stdio restart',
  { skip: !process.env.SONETTO_TEST_H_CHECKOUT }, async t => {
    const {api,request,project,store,sessions,pairingToken,auth,workerToken}=await realProjectFixture(t);
    let dropForkReply=false, forkPosts=0;
    const server=createServer((req,res)=>{
      if(req.method==='POST' && req.url.includes('/workbench/tasks/forks/')) {
        forkPosts++;
        if(dropForkReply) {
          dropForkReply=false;
          res.end=()=>{req.socket.destroy();return res;};
        }
      }
      return api(req,res);
    });
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    t.after(()=>closeStub({server}));
    const binding=join(profile,'real-task.json');
    writeFileSync(binding,JSON.stringify({origin:'http://127.0.0.1:'+server.address().port,project,
      session:sessions.Vertin,workspace,model:'fixture-model',pairingToken}));
    const options={SONETTO_FUSED_PROJECT:binding};
    let app=startAppServer(options);
    t.after(()=>app.stop());
    const ready=()=>app.waitFor(m=>m.params?.phase==='ready','native task ready');
    await ready();
    const id=randomUUID(), requestedId='sess_'+randomUUID();
    const create={...commandEnvelope(id,'createSession',{workspaceId:workspace,sessionId:requestedId,config:{mode:'build',planEnabled:false,followupMode:'queue',provider:'project-gateway',model:'fixture-model',thought:'high',modelSelection:{providerId:'project-gateway',modelId:'fixture-model',options:{reasoningLevel:'high'}}}}),sessionId:null};
    const rpc=async(method,params)=>{
      const response=await app.request(method,params);
      assert.equal(response.error,undefined,JSON.stringify(response));
      return response.result;
    };
    const indexParams={topic:'sessions-index/'+workspace,connectionId:'sidebar',clientMode:'desktop-continuous'};
    const subscribeIndex=()=>rpc('v4/conversation/subscribe',indexParams);
    const indexFrame=async (id, matches) => (await app.waitFor(m=>
      m.method==='v4/conversation/frame' && m.params.subscriptionId===id && matches(m.params.frame,m.params.deliveryKind),
      'scoped H directory frame')).params.frame;
    assert.ok((await app.request('v4/conversation/subscribe',{...indexParams,topic:'sessions-index/'+otherWorkspace})).error);
    assert.ok((await app.request('v4/conversation/subscribe',{...indexParams,worktreeSessionIds:[requestedId]})).error);
    const firstIndex=(await subscribeIndex()).ack;
    const firstFrame=await indexFrame(firstIndex.subscriptionId,(_,kind)=>kind==='initial');
    assert.deepEqual(firstFrame.payload.snapshot.sessions.map(row=>row.sessionId),['sess_'+sessions.Vertin]);
    assert.equal(firstFrame.payload.snapshot.logEpoch,firstIndex.logEpoch);
    const directory='/v1/sessions/'+sessions.Vertin+'/workbench/tasks';
    assert.equal((await request(api,'GET',directory)).status,401);
    assert.equal((await request(api,'GET',directory,undefined,auth)).status,401);
    assert.equal((await request(api,'GET','/v1/sessions/'+sessions.Sonetto+'/workbench/tasks',undefined,
      {authorization:'Bearer '+pairingToken})).status,404);
    assert.ok((await app.request('v4/command',{...create,payload:{...create.payload,additionalDirectories:[otherWorkspace]}})).error);
    const [created,replayed]=await Promise.all([rpc('v4/command',create),rpc('v4/command',create)]);
    assert.deepEqual(replayed,created);
    const target=created.result.sessionId;
    assert.equal(target,requestedId);
    assert.notEqual(target,'sess_'+sessions.Vertin);
    assert.ok((await app.request('v4/command',{...create,commandId:randomUUID()})).error);
    assert.deepEqual(await rpc('v4/command',create),created);
    const query=(sessionId,commandId)=>rpc('v4/commands/query',{commands:[{sessionId,commandId}]});
    assert.equal((await query(null,id)).results[0].result.result.sessionId,target);
    assert.deepEqual((await rpc('session/list',{workspace:workspaceRef()})).sessions.map(row=>row.sessionId),['sess_'+sessions.Vertin]);
    assert.ok((await rpc('v4/conversation/subscribe',subscribeParams('conversation/'+target))).ack);
    const abandoned=await rpc('v4/command',{...create,commandId:randomUUID(),payload:{...create.payload,sessionId:'sess_'+randomUUID()}});
    const discard={...commandEnvelope(randomUUID(),'deleteSession',{}),sessionId:abandoned.result.sessionId};
    assert.equal((await rpc('v4/command',discard)).status,'accepted');
    assert.equal((await rpc('v4/command',discard)).status,'accepted');
    const planConfig={...create.payload.config,mode:'build',planEnabled:true};
    const planTask=(await rpc('v4/command',{...create,commandId:randomUUID(),payload:{...create.payload,sessionId:'sess_'+randomUUID(),config:planConfig}})).result.sessionId;
    const invalid=await app.request('v4/command',{...create,commandId:randomUUID(),payload:{...create.payload,sessionId:'sess_'+randomUUID(),config:{...planConfig,mode:'plan',planEnabled:false}}});
    assert.ok(invalid.error);
    const planSub=await rpc('v4/conversation/subscribe',subscribeParams('conversation/'+planTask));
    const planFrame=await app.waitFor(m=>m.params?.subscriptionId===planSub.ack.subscriptionId && m.params.deliveryKind==='initial','plan draft');
    assert.equal(planFrame.params.frame.payload.snapshot.config.planEnabled,true);
    await rpc('v4/conversation/unsubscribe',{subscriptionId:planSub.ack.subscriptionId});
    const send=sendTextEnvelope(randomUUID(),'Create the first task',{sessionId:target});
    assert.equal((await rpc('v4/command',send)).status,'accepted');
    const liveFrame=await indexFrame(firstIndex.subscriptionId,(frame,kind)=>kind==='online' &&
      frame.payload.snapshot.sessions.some(row=>row.sessionId===target));
    assert.ok(liveFrame.toSeq>firstFrame.toSeq);
    assert.equal(liveFrame.payload.snapshot.logEpoch,firstIndex.logEpoch);
    await rpc('v4/conversation/resync',{subscriptionId:firstIndex.subscriptionId});
    await indexFrame(firstIndex.subscriptionId,(_,kind)=>kind==='recovery');
    await rpc('v4/conversation/unsubscribe',{subscriptionId:firstIndex.subscriptionId});
    assert.ok((await app.request('v4/command',{...commandEnvelope(randomUUID(),'deleteSession',{}),sessionId:target})).error);
    await app.stop(); app=startAppServer(options); await ready();
    const list=await rpc('session/list',{workspace:workspaceRef()});
    assert.deepEqual(list.sessions.map(row=>row.sessionId),['sess_'+sessions.Vertin,target]);
    assert.deepEqual((await rpc('session/list',{workspace:workspaceRef(),limit:1})).sessions.map(row=>row.sessionId),['sess_'+sessions.Vertin]);
    assert.deepEqual((await rpc('session/list',{workspace:workspaceRef(),sessionIds:[target],limit:1})).sessions.map(row=>row.sessionId),[target]);
    assert.equal((await query(null,id)).results[0].result.result.sessionId,target);
    assert.equal((await query(target,send.commandId)).results[0].result.status,'accepted');
    assert.ok((await rpc('v4/conversation/subscribe',subscribeParams('conversation/'+target))).ack);
    const commandId=randomUUID();
    const other=(await rpc('v4/command',{...create,commandId,payload:{...create.payload,sessionId:'sess_'+randomUUID()}})).result.sessionId;
    assert.notEqual(other,target);
    assert.equal((await rpc('v4/command',sendTextEnvelope(randomUUID(),'Second independent task',{sessionId:other}))).status,'accepted');
    assert.deepEqual((await rpc('session/list',{workspace:workspaceRef(),sessionIds:[target]})).sessions.map(row=>row.sessionId),[target]);
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM harness_jobs').get().n,2);
    const child=randomUUID();
    const job=store.db.prepare('SELECT id FROM turns WHERE sessionId=?').get(target.slice(5)).id;
    store.db.prepare(`INSERT INTO harness_activity(job,id,seq,kind,name,input,started)
      VALUES(?,?,1,'subagent','Subagent','{}',?)`).run(job,'child/'+child,Date.now());
    const childTarget='sess_'+child;
    assert.ok((await rpc('v4/conversation/subscribe',subscribeParams('conversation/'+childTarget))).ack);
    assert.ok((await app.request('v4/command',sendTextEnvelope(randomUUID(),'forbidden',{sessionId:childTarget}))).error);
    const reopenedIndex=(await subscribeIndex()).ack;
    assert.notEqual(firstIndex.logEpoch,reopenedIndex.logEpoch);
    const reopenedFrame=await indexFrame(reopenedIndex.subscriptionId,(_,kind)=>kind==='initial');
    assert.ok(reopenedFrame.payload.snapshot.sessions.some(row=>row.sessionId===other));
    store.archiveSession(other.slice(5),true,store.session(other.slice(5)).version);
    const hidden=await indexFrame(reopenedIndex.subscriptionId,frame=>frame.toSeq>reopenedFrame.toSeq &&
      !frame.payload.snapshot.sessions.some(row=>row.sessionId===other));
    const facts=async ids=>(await rpc('v4/sessionsIndex/reconcile',{workspaceId:workspace,sessionIds:ids})).sessions;
    const absent='sess_'+randomUUID();
    assert.deepEqual((await facts([other,absent])).map(row=>[row.exists,row.deleted]),[[true,false],[false,false]]);
    assert.ok((await app.request('v4/sessionsIndex/reconcile',{workspaceId:otherWorkspace,sessionIds:[target]})).error);
    store.archiveSession(other.slice(5),false,store.session(other.slice(5)).version);
    const restored=await indexFrame(reopenedIndex.subscriptionId,frame=>frame.toSeq>hidden.toSeq &&
      frame.payload.snapshot.sessions.some(row=>row.sessionId===other));
    store.life.deleteSession(other.slice(5),store.life.deletionPlan(other.slice(5)).version,'delete_and_cancel');
    await indexFrame(reopenedIndex.subscriptionId,frame=>frame.toSeq>restored.toSeq &&
      !frame.payload.snapshot.sessions.some(row=>row.sessionId===other));
    assert.deepEqual((await facts([other,abandoned.result.sessionId])).map(row=>[row.exists,row.deleted]),[[true,true],[false,false]]);
    const worker=randomUUID();
    assert.equal((await request(api,'POST','/v1/harness/Vertin/claim',{project,worker},auth)).body.job.id,job);
    const finished=await request(api,'POST','/v1/harness/Vertin/'+job,
      {worker,seq:1,kind:'completed',text:'Complete',modelText:'Exact fork answer'},auth);
    assert.equal(finished.status,200,JSON.stringify(finished.body));
    const open=async id=>{
      const {ack}=await rpc('v4/conversation/subscribe',subscribeParams('conversation/'+id));
      const frame=await indexFrame(ack.subscriptionId,(_,kind)=>kind==='initial');
      await rpc('v4/conversation/unsubscribe',{subscriptionId:ack.subscriptionId});
      return frame.payload.snapshot;
    };
    const snapshot=await open(target);
    const assistant=snapshot.rows.window.find(row=>row.kind==='assistantText' && row.actions?.canFork);
    assert.equal(assistant.text,'Exact fork answer');
    const input={...commandEnvelope(randomUUID(),'forkAssistant',{target:{rowId:assistant.rowId,entityId:assistant.entityId}}),
      sessionId:target,baseRevision:snapshot.revision,baseLogEpoch:snapshot.logEpoch};
    for(const fields of [{baseLogEpoch:randomUUID()},{baseRevision:snapshot.revision+1},
      {payload:{target:{...input.payload.target,rowId:assistant.rowId-1}}}]) {
      assert.equal((await rpc('v4/command',{...input,...fields})).status,'stale');
    }
    assert.ok((await app.request('v4/command',{...input,workspace:workspaceRef(otherWorkspace)})).error);
    assert.ok((await app.request('v4/command',{...input,sessionId:'sess_'+randomUUID()})).error);
    assert.ok((await app.request('v4/command',{...input,payload:{...input.payload,worktree:{}}})).error);
    assert.equal(forkPosts,0);
    dropForkReply=true;
    const fork=await rpc('v4/command',input);
    assert.equal(fork.status,'accepted');
    const branch=fork.result.sessionId;
    assert.notEqual(branch,target);
    assert.deepEqual(await rpc('v4/command',input),fork);
    assert.equal(forkPosts,1);
    assert.equal((await facts([branch]))[0].parentSessionId,target);
    const boundArchive={workspacePath:workspace,workspaceKey:workspace};
    assert.ok(!(await rpc('v4/managedArchive/list',{workspace:boundArchive})).tasks.some(row=>row.taskId===branch));
    assert.ok((await app.request('v4/managedArchive/set',{workspace:boundArchive,taskId:branch,
      version:store.session(branch.slice(5)).version,archived:true})).error);
    assert.equal(store.session(branch.slice(5)).archived,0);

    await app.stop(); app=startAppServer(options); await ready();
    assert.deepEqual((await query(target,input.commandId)).results[0].result.result,fork.result);
    assert.equal((await query(branch,input.commandId)).results[0].result,'unknown');
    assert.equal((await rpc('session/list',{workspace:workspaceRef(),sessionIds:[branch]})).sessions[0].parentSessionId,target);
    const inherited=await open(branch);
    assert.ok(inherited.rows.window.some(row=>row.kind==='userInput' && row.text==='Create the first task' && !row.actions));
    // The earlier deleted draft/task invalidates prior reply context in this H fixture.
    assert.ok(inherited.rows.window.every(row=>row.kind!=='assistantText'));
    assert.equal(inherited.availability.fork.allowed,false);
    const branchSend=sendTextEnvelope(randomUUID(),'Only the branch sees this',{sessionId:branch});
    branchSend.payload={...branchSend.payload,mode:'build',planEnabled:true};
    assert.equal((await rpc('v4/command',branchSend)).status,'accepted');
    assert.equal(store.db.prepare('SELECT p.instruction FROM harness_job_plan p JOIN turns t ON t.id=p.job WHERE t.sessionId=?').get(branch.slice(5)).instruction,'Only the branch sees this');
    assert.equal((await query(branch,branchSend.commandId)).results[0].result.status,'accepted');
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM harness_workbench_forks').get().n,1);
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM turns WHERE sessionId=? AND message=?').get(target.slice(5),'Only the branch sees this').n,0);
    await promisify(execFile)(process.execPath,['--import','tsx',join(repo,'project-task-host-probe.mjs'),CHECKOUT,
      join(runtime.app,'server.mjs'),binding,target,branch],{cwd:CHECKOUT,env:{...process.env,...BASE_ENV},timeout:40000});
    assert.equal((await open(planTask)).config.planEnabled,true);
    const planSend=sendTextEnvelope(randomUUID(),'Audit scoped files',{sessionId:planTask});
    planSend.payload={...planSend.payload,mode:'build',planEnabled:true};
    assert.equal((await rpc('v4/command',planSend)).status,'accepted');
    assert.equal((await rpc('v4/command',planSend)).status,'accepted');
    const planned=store.db.prepare('SELECT t.id,j.mirror,p.instruction FROM turns t JOIN harness_jobs j ON j.id=t.id JOIN harness_job_plan p ON p.job=j.id WHERE t.sessionId=?').all(planTask.slice(5));
    assert.equal(planned.length,1);
    assert.equal(planned[0].instruction,'Audit scoped files');
    assert.equal(planned[0].mirror,null);
  });

test('managed preserve edit accepts native composer input and recovers the exact original result after cold open', async () => {
  const primary={...turn,canEdit:true,managedCanEdit:true,owned:1};
  const stub=await startStub({turns:[primary],capabilities:{managedEditPreserve:true},
    model:{version:'fixture-version',choice:{provider:'sonetto',model:'fixture-model',level:'high'}}});
  const binding=writeBinding('managed-edit',`http://127.0.0.1:${stub.server.address().port}`);
  let app=startAppServer({SONETTO_FUSED_PROJECT:binding});
  const sessionId='sess_'+session;
  const ready=()=>app.waitFor(m=>m.params?.phase==='ready','startup');
  try {
    await ready();
    const sub=await app.request('v4/conversation/subscribe',subscribeParams('conversation/'+sessionId));
    const frame=await app.waitFor(m=>m.method==='v4/conversation/frame' &&
      m.params?.subscriptionId===sub.result.ack.subscriptionId,'edit frame');
    const first=frame.params.frame.payload.snapshot;
    assert.equal(first.availability.editUserQuery.allowed,true);
    const row=first.rows.window.find(item=>item.kind==='userInput' && item.actions?.canEdit);
    const payload={newText:'New plain input',workspaceMode:'preserve',attachments:[],conversationQuotes:[],
      mode:'build',planEnabled:false,modelSelection:first.config.modelSelection,target:{rowId:row.rowId,entityId:row.entityId}};
    const command={...commandEnvelope(randomUUID(),'editUserQuery',payload),baseRevision:first.revision,baseLogEpoch:first.logEpoch};
    const run=input=>app.request('v4/command',input);
    for(const fields of [{workspaceMode:'rewind'},{mode:'plan'},{planEnabled:true},{extra:true},
      {modelSelection:{...payload.modelSelection,modelId:'wrong'}}])
      assert.notEqual((await run({...command,payload:{...payload,...fields}})).result?.status,'accepted');
    assert.equal((await run({...command,baseRevision:first.revision+1})).result?.status,'stale');
    assert.equal((await run({...command,payload:{...payload,target:{...payload.target,rowId:row.rowId-1}}})).result?.status,'stale');
    assert.equal(stub.turnActions.length,0);
    stub.lose.add(command.commandId);
    const expected={type:'editUserQuery',disposition:'rewind',sessionId};
    assert.deepEqual((await run(command)).result?.result,expected);
    await app.stop();
    app=startAppServer({SONETTO_FUSED_PROJECT:binding}); await ready();
    assert.deepEqual((await run(command)).result?.result,expected);
    assert.equal((await run({...command,payload:{...payload,newText:'different'}})).result?.status,'rejected');
    const cold=await app.request('v4/commands/query',{commands:[{sessionId,commandId:command.commandId}]});
    assert.deepEqual(cold.result.results[0].result.result,expected);
    assert.equal(stub.turnActions.length,1);
    assert.equal(stub.turnActions[0].operation,'rerun-edited');
    assert.equal(stub.posts.length,0);
  } finally { await app.stop(); await closeStub(stub); }
});

test('test tool output reports its original truncation evidence',async t=>{
  const activity=[true,false,undefined].map((truncated,i)=>({id:'parent/test'+i,seq:i+1,kind:'tool',name:'run_project_test',
    input:'{}',output:JSON.stringify({exitCode:0,output:'test output',truncated}),failed:0,started:1,ended:2,duration:1}));
  const stub=await startStub({turns:[{...turn,activity}]});
  t.after(()=>closeStub(stub));
  const binding=writeBinding('tool-output-proof','http://127.0.0.1:'+stub.server.address().port);
  const {openProjectHost}=await import(pathToFileURL(join(runtime.app,'project-gateway.bundle.mjs')).href);
  const host=await openProjectHost(binding,{managed:true});
  const {snapshot}=await host.snapshot();
  const outputs=snapshot.rows.window.filter(row=>row.kind==='toolCall').map(row=>row.output);
  assert.deepEqual(outputs.map(out=>out.display?.truncated),[true,false,undefined]);
  assert.equal(outputs[2].text,'退出码 0\ntest output');
});

test('real H and native rowsRange page through 105 turns and 105 child events without changing ownership',
  {skip:!process.env.SONETTO_TEST_H_CHECKOUT},async t=>{
    const {api,project,store,sessions,pairingToken}=await realProjectFixture(t);
    let last;
    for(let i=0;i<105;i++){
      last=store.createTurn(sessions.Vertin,'original '+i,undefined,undefined,'done').id;
      store.db.prepare('INSERT INTO harness_jobs VALUES(?,?,?,NULL,NULL,0,?)').run(last,project,'Vertin',i);
    }
    const child=randomUUID(),ins=store.db.prepare('INSERT INTO harness_activity(job,id,seq,kind,name,input,started,ended,failed) VALUES(?,?,?,?,?,?,1,2,0)');
    ins.run(last,'child/'+child,1,'subagent','Employee',JSON.stringify({title:'Task',instruction:'Read',parentToolCallId:'sdk/dispatch'}));
    for(let i=2;i<=106;i++) ins.run(last,child+'/call'+i,i,'tool','child-tool','{}');
    store.setTurn(last,'running');
    const stream=store.db.prepare("INSERT INTO harness_activity(job,id,seq,kind,name,output,started) VALUES(?, 'assistant-1', 107,'assistant','model',?,1)");
    stream.run(last,'initial live body');
    let resume;
    const held=new Promise(resolve=>{resume=resolve;});
    let pages=0;
    const server=createServer(async(req,res)=>{
      if(req.url.includes('beforeTurn=')) { pages++; await held; }
      return api(req,res);
    });
    t.after(()=>resume());
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    t.after(()=>closeStub({server}));
    const binding=join(profile,'real-history.json');
    writeFileSync(binding,JSON.stringify({origin:'http://127.0.0.1:'+server.address().port,project,
      session:sessions.Vertin,workspace,model:'fixture-model',pairingToken}));
    const app=startAppServer({SONETTO_FUSED_PROJECT:binding});
    t.after(()=>app.stop());
    await app.waitFor(m=>m.params?.phase==='ready','history ready');
    const rpc=async(method,params)=>{
      const result=await app.request(method,params);
      assert.equal(result.error,undefined,JSON.stringify(result));
      return result.result;
    };
    async function all(sessionId){
      const sub=await rpc('v4/conversation/subscribe',subscribeParams('conversation/'+sessionId));
      const frame=(await app.waitFor(m=>m.method==='v4/conversation/frame' && m.params.subscriptionId===sub.ack.subscriptionId,'scoped frame')).params.frame;
      if(sessionId==='sess_'+sessions.Vertin) {
        assert.ok(frame.payload.snapshot.rows.window.some(row=>row.turnId===last && row.kind==='assistantText' && row.text==='initial live body'));
        assert.ok(pages>0);
        const paused=await app.request('v4/conversation/rowsRange',{workspace:workspaceRef(),sessionId,limit:39});
        assert.match(paused.error.message,/retry/);
        store.createTurn(sessions.Sonetto,'neighbor',undefined,undefined,'done');
        store.db.prepare("UPDATE harness_jobs SET seq=108 WHERE id=?").run(last);
        store.db.prepare("UPDATE harness_activity SET seq=108,output='updated live body' WHERE job=? AND id='assistant-1'").run(last);
        await app.waitFor(m=>m.method==='v4/conversation/frame' && m.params.subscriptionId===sub.ack.subscriptionId &&
          m.params.frame.payload.snapshot.rows.window.some(row=>row.kind==='assistantText' && row.text==='updated live body'),'updated text before history resumes');
        resume();
      }
      const complete=await app.waitFor(m=>m.method==='v4/conversation/frame' && m.params.subscriptionId===sub.ack.subscriptionId &&
        m.params.frame.payload.snapshot.rows.totalCount>=(sessionId==='sess_'+sessions.Vertin?105:106),'complete scoped history');
      const view=complete.params.frame.payload.snapshot,rows=[...view.rows.window];
      assert.equal(rows.length,60);
      while(rows[0].rowId>view.rows.firstRowId) {
        const page=await rpc('v4/conversation/rowsRange',{workspace:workspaceRef(),sessionId,beforeRowId:rows[0].rowId,limit:39});
        assert.equal(page.atLogEpoch,view.logEpoch);
        assert.ok(page.rows.length && page.rows.every(row=>row.rowId<rows[0].rowId));
        rows.unshift(...page.rows);
        assert.equal(page.hasMore,rows[0].rowId!==view.rows.firstRowId);
      }
      assert.equal(rows.length,view.rows.totalCount);
      assert.equal(new Set(rows.map(row=>row.rowId)).size,rows.length);
      return rows;
    }
    const parent=await all('sess_'+sessions.Vertin);
    assert.equal(parent.filter(row=>row.kind==='userInput').length,105);
    assert.equal(parent.find(row=>row.kind==='userInput').text,'original 0');
    assert.ok(!parent.some(row=>row.kind==='toolCall' && row.toolName==='child-tool'));
    const details=await all('sess_'+child);
    assert.equal(details.filter(row=>row.kind==='toolCall').length,105);
    assert.ok((await app.request('v4/conversation/rowsRange',{workspace:workspaceRef(),sessionId:'sess_'+randomUUID(),limit:10})).error);
  });

test('installed gateway verifies the packaged closure before starting managed stdio', async () => {
  const resources=join(dir,'安装 candidate','resources');
  const pin=await stageInstalledGateway({source:repo,resources,checkout:CHECKOUT,platform:process.platform,arch:process.arch});
  const select=()=>resolveInstalledGateway(resources,pin);
  const entry=select();
  assert.equal(entry,join(resources,'sonetto','app-server','server.mjs'));
  const extra=join(resources,'sonetto','unexpected.mjs');
  writeFileSync(extra,'');
  assert.throws(select,/files_invalid/);
  unlinkSync(extra);
  assert.throws(()=>resolveInstalledGateway(resources,'0'.repeat(64)),/pin_mismatch/);
  assert.throws(()=>resolveInstalledGateway(resources,pin,'invalid-platform'),/payload_mismatch/);
  assert.throws(()=>resolveInstalledGateway(resources,pin,process.platform,'invalid-arch'),/payload_mismatch/);
  const stub=await startStub();
  const app=startAppServer({SONETTO_FUSED_PROJECT:writeBinding('installed',`http://127.0.0.1:${stub.server.address().port}`)},[],{app:dirname(entry)});
  try {
    await app.waitFor(m=>m.method==='startup/storageState' && m.params?.phase==='ready','installed startup');
    const listed=await app.request('session/list',{workspace:workspaceRef()});
    assert.equal(listed.result.sessions[0].sessionId,'sess_'+session);
  } finally { await app.stop(); await closeStub(stub); }
  const bundle=join(dirname(entry),'project-gateway.bundle.mjs');
  const original=readFileSync(bundle);
  writeFileSync(bundle,'changed');
  assert.throws(select,/payload_mismatch/);
  unlinkSync(bundle);
  assert.throws(select,/files_invalid/);
  const external=join(dir,'external-bundle.mjs');
  writeFileSync(external,original);
  symlinkSync(external,bundle,'file');
  assert.throws(select,/file_invalid/);
  unlinkSync(bundle);
  writeFileSync(bundle,original);
  const externalDir=join(dir,'moved-gateway');
  renameSync(dirname(entry),externalDir);
  symlinkSync(externalDir,dirname(entry),'junction');
  assert.throws(select,/directory_invalid/);
});

test('installed Host admits only the paired exact workspace and skips stock session preparation during setup', async t => {
  const root=mkdtempSync(join(dir,'installed-host-')), resources=join(root,'resources');
  const pin=await stageInstalledGateway({source:repo,resources,checkout:CHECKOUT,platform:process.platform,arch:process.arch});
  const output=join(root,'host-build');
  await promisify(execFile)(process.execPath,[join(repo,'../workbench/build.mjs'),'--installed-host',CHECKOUT,output],
    {env:{...process.env,SONETTO_INSTALLED_GATEWAY_SHA256:pin}});
  assert.ok(readFileSync(join(output,'out/host/index.js')).includes(Buffer.from(pin)));
  const host=readFileSync(join(output,'host-entry.ts'),'utf8');
  assert.ok(host.includes('externalManagedWorkspacePath: sonettoExternalManaged ? sonettoBinding?.workspacePath : undefined'));
  function section(start,end) {
    const a=host.indexOf(start),b=host.indexOf(end,a+start.length);
    assert.ok(a>=0 && b>a);
    return host.slice(a,b);
  }
  const body=section('const sonettoStdioRequested =','async function belongsToSonettoWorkspace(');
  const policy=section('      sessionStoragePolicy:','      publish:');
  const resolver=section('              ...(sonettoBinding || sonettoStdioRequested','              zcodeAgentSpawnFallbackCwd:');
  const token='synthetic_'.repeat(4);
  const stub=await startStub({owner:token,sessionRow:{title:'Vertin · stub project',projectId:'stub project',canonicalRole:'Vertin',projectChat:{}}});
  t.after(()=>closeStub(stub));
  const origin='http://127.0.0.1:'+stub.server.address().port;
  const bindingFile=join(root,'project.json');
  const config={origin,session,project:'stub project',workspace,model:'stub-model'};
  const save=value=>writeFileSync(bindingFile,JSON.stringify(value));
  const target={workspacePath:workspace,workspaceKey:workspace};
  const env={SONETTO_FUSED_PROJECT:bindingFile,SONETTO_WORKBENCH_BINDING:bindingFile,SONETTO_WORKBENCH_PAIRING_TOKEN:token};
  const fakeProcess={env,platform:process.platform,execPath:process.execPath,resourcesPath:resources};
  const runtimeHost=join(resources,'tools','runtime-host','zcode-runtime-host.exe');
  let runtimeHostAvailable=false;
  const deps={process:fakeProcess,resolveInstalledGateway,installedBindingRevision,confirmInstalledPairing,
    openProjectHost:(await import(pathToFileURL(join(resources,'sonetto/app-server/project-gateway.bundle.mjs')))).openProjectHost,
    existsSync:path=>path===runtimeHost ? runtimeHostAvailable : existsSync(path),
    join,resolve,sonettoPathKey:p=>p,createSonettoOpening:()=>({}),belongsToSonettoWorkspace:async()=>false};
  let stockCalls=0;
  deps.resolveDefaultZCodeAgentCommand=()=>{stockCalls++;throw Error('unexpected stock command');};
  const compiled=stripTypeScriptTypes('async function fixture(){let sonettoWorkbenchLoad,sonettoWorkbench;\n'+body+
    '\nconst sonettoBinding=await loadSonettoWorkbench();const sonettoExternalManaged=sonettoManagedPredicate(sonettoBinding);'+
    'return ({'+policy+resolver+'});}',{mode:'transform'});
  const fixture=Function(...Object.keys(deps),compiled+';return fixture;')(...Object.values(deps));
  async function closed() {
    const options=await fixture();
    assert.equal(await options.sessionStoragePolicy(workspace),'external');
    assert.equal(await options.sessionStoragePolicy(otherWorkspace),'external');
    await assert.rejects(options.zcodeAgentCommandResolver(target),/setup_required/);
  }
  await closed(); // no profile
  save({...config,origin:origin+'/proxy'});
  await closed();
  save(config);
  delete env.SONETTO_WORKBENCH_PAIRING_TOKEN;
  await closed();
  assert.equal(stub.counters.sessionsGets,0);
  env.SONETTO_WORKBENCH_PAIRING_TOKEN='wrongOwner'.repeat(4);
  await closed();
  env.SONETTO_WORKBENCH_PAIRING_TOKEN=token;
  const options=await fixture();
  const resolveCommand=options.zcodeAgentCommandResolver;
  for(const wrong of [{...target,workspaceKey:'remote'},{...target,workspaceIdentity:'remote'},
    {workspacePath:otherWorkspace,workspaceKey:otherWorkspace}])
    await assert.rejects(resolveCommand(wrong),/workspace_unbound/);
  stub.sessionsMode.hideBound=true;
  await assert.rejects(resolveCommand(target),/pairing_unconfirmed/);
  stub.sessionsMode.hideBound=false;
  const command=await resolveCommand(target);
  assert.equal(command.storagePreparationEntry,join(resources,'sonetto/app-server/server.mjs'));
  // This fixture starts the app-server directly. Check the Windows preflight before simulating the helper.
  if(process.platform==='win32') {
    assert.throws(command.externalSpawnEnv,/runtime_host_unavailable/);
    runtimeHostAvailable=true;
  }
  const app=startAppServer(command.externalSpawnEnv(),[],{app:dirname(command.storagePreparationEntry)});
  try {
    await app.waitFor(m=>m.method==='startup/storageState' && m.params?.phase==='ready','installed bound startup');
    assert.equal((await app.request('session/list',{workspace:workspaceRef()})).result.sessions[0].sessionId,'sess_'+session);
  } finally {await app.stop();}
  save({...config,project:'changed after admission'});
  assert.throws(command.externalSpawnEnv,/setup_required/);
  await assert.rejects(resolveCommand(target),/setup_required/);
  assert.equal(stockCalls,0);
});

test('managed task user selection reaches the original worker and survives a cold native read', {skip:!process.env.SONETTO_TEST_H_CHECKOUT},async t=>{
  const {api,request,project,store,sessions,pairingToken,auth}=await realProjectFixture(t);
  const server=createServer(api);
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>closeStub({server}));
  const binding=join(profile,'real-selection.json');
  writeFileSync(binding,JSON.stringify({origin:'http://127.0.0.1:'+server.address().port,project,session:sessions.Vertin,workspace,model:'fixture',pairingToken}));
  let app=startAppServer({SONETTO_FUSED_PROJECT:binding});t.after(()=>app.stop());
  const ready=()=>app.waitFor(m=>m.params?.phase==='ready','ready');await ready();
  const create=async()=>{const sessionId='sess_'+randomUUID();
    const res=await app.request('v4/command',{...commandEnvelope(randomUUID(),'createSession',{workspaceId:workspace,sessionId}),sessionId:null});
    assert.equal(res.result?.status,'accepted',JSON.stringify(res));return sessionId;};
  const sessionId=await create(),other=await create(),worker=randomUUID();
  const send=(id,text,extra={},commandId=randomUUID())=>app.request('v4/command',
    {...sendTextEnvelope(commandId,text,{sessionId:id}),payload:{text,...extra}});
  const read=async()=>{const sub=await app.request('v4/conversation/subscribe',subscribeParams('conversation/'+sessionId));
    const frame=await app.waitFor(m=>m.params?.subscriptionId===sub.result.ack.subscriptionId && m.params.deliveryKind==='initial','snapshot');
    await app.request('v4/conversation/unsubscribe',{subscriptionId:sub.result.ack.subscriptionId});
    return frame.params.frame.payload.snapshot.rows.window.filter(r=>r.kind==='userInput');};
  const claim=async()=>(await request(api,'POST','/v1/harness/Vertin/claim',{project,worker},auth)).body.job;
  const finish=async id=>assert.equal((await request(api,'POST','/v1/harness/Vertin/'+id,{worker,seq:1,kind:'completed',text:'done'},auth)).status,200);
  assert.equal((await send(sessionId,'Use three blue pins; echo echo.')).result.status,'accepted');
  const first=await claim();await finish(first.id);
  const source=(await read())[0],legacyId='sonetto:user:'+sessionId.slice(5)+':'+first.id;
  assert.ok(source.projectSelectionMessageId===legacyId ||
    source.projectSelectionMessageId.startsWith('sonetto:selection-v1:'+sessionId.slice(5)+':user:'+first.id+':'));
  const ref={messageId:legacyId,text:'three blue pins',comment:'why three?'};
  if(source.projectSelectionMessageId===legacyId){
    const versioned={...ref,messageId:'sonetto:selection-v1:'+sessionId.slice(5)+':user:'+first.id+':'+ 'a'.repeat(64)};
    const rejected=randomUUID();
    assert.equal((await send(sessionId,'Unavailable on old H',{conversationQuotes:[versioned]},rejected)).result?.status,'rejected');
    assert.equal(store.messageRequest(sessionId.slice(5),rejected),undefined);
  }
  const payload={conversationQuotes:[ref]},nonce=randomUUID(),message='Explain the choice.';
  const direct={requestId:randomUUID(),message,quote:{kind:'projectUserSelection',source:first.id,text:ref.text}};
  assert.equal((await request(api,'POST','/v1/sessions/'+sessionId.slice(5)+'/messages',direct)).status,401);
  assert.equal((await request(api,'POST','/v1/sessions/'+other.slice(5)+'/messages',direct,{authorization:'Bearer '+pairingToken})).status,409);
  assert.equal((await send(other,message,payload)).result.status,'rejected');
  assert.equal((await send(sessionId,message,{conversationQuotes:[{...ref,text:'echo'}]})).result.status,'rejected');
  assert.equal((await send(sessionId,message,payload,nonce)).result.status,'accepted');
  assert.equal((await send(sessionId,message,payload,nonce)).result.status,'accepted');
  assert.notEqual((await send(sessionId,message,{conversationQuotes:[{...ref,comment:'changed'}]},nonce)).result?.status,'accepted');
  assert.equal((await send(sessionId,'append?',payload)).result.status,'rejected');
  const hRoot=process.env.SONETTO_TEST_H_CHECKOUT;
  const modelCalls=[];
  const model=createServer(async(req,res)=>{
    modelCalls.push(JSON.parse(Buffer.concat(await Array.fromAsync(req))));
    const chunk=(delta,finish_reason)=>'data: '+JSON.stringify({id:'selection-fixture',object:'chat.completion.chunk',
      created:1,model:'fixture',choices:[{index:0,delta,finish_reason}]})+'\n\n';
    res.writeHead(200,{'content-type':'text/event-stream'});
    res.end(chunk({role:'assistant',content:'Reviewed.'},null)+chunk({},'stop')+'data: [DONE]\n\n');
  });
  await new Promise(resolve=>model.listen(0,'127.0.0.1',resolve));t.after(()=>closeStub({server:model}));
  const inputFile=join(profile,'source.txt');writeFileSync(inputFile,'synthetic project input');
  await promisify(execFile)(process.execPath,[join(hRoot,'harness/chat-worker.mjs'),'Vertin',inputFile,'--once'],{
    cwd:hRoot,timeout:45000,env:{...process.env,MUSE_HARNESS_PROJECT:project,MUSE_HARNESS_WORKER_TOKEN:auth.authorization.slice(7),
      MUSE_HARNESS_CHAT_URL:'http://127.0.0.1:'+server.address().port,MUSE_HARNESS_SESSION_ROOT:join(profile,'selection-worker'),
      MUSE_HARNESS_PROFILE:'product',MUSE_LLM_API_KEY:'fixture',MUSE_LLM_MODEL:'fixture',MUSE_LLM_BASE_URL:'http://127.0.0.1:'+model.address().port}});
  const expected=message+'\n\n# userselect:\n```userselect\n'+JSON.stringify([{text:ref.text,comment:ref.comment}])+'\n```';
  assert.ok(modelCalls.some(call=>call.messages.some(m=>m.role==='user' && typeof m.content==='string' && m.content.includes(expected))));
  const sent=store.messageRequest(sessionId.slice(5),nonce).turn;
  assert.equal(sent.status,'completed');assert.equal(sent.message,message);
  await app.stop();app=startAppServer({SONETTO_FUSED_PROJECT:binding});await ready();
  const history=await read();assert.equal(history.length,2);assert.deepEqual(history[1].conversationQuotes,[ref]);
  assert.equal((await send(sessionId,'Check again',payload)).result.status,'accepted');
  store.db.prepare('INSERT INTO turn_annotations(turnId,version,editedAt) VALUES(?,?,?)').run(first.id,randomUUID(),Date.now());
  assert.equal(await claim(),null);
  assert.equal(store.db.prepare('SELECT status FROM turns WHERE sessionId=? AND message=?').get(sessionId.slice(5),'Check again').status,'interrupted');
  assert.ok((await read()).every(r=>!r.conversationQuotes?.length));
});

test('managed native text selections reach the original worker and recover through the original receipt',{
  skip:!process.env.SONETTO_TEST_H_CHECKOUT || !process.env.SONETTO_TEST_TEXT_SELECTIONS,timeout:120000,
},async t=>{
  const {api,request,project,store,sessions,pairingToken,auth,config,handler}=await realProjectFixture(t);
  const started=performance.now();
  const mark=stage=>process.stderr.write('[native text selections '+Math.round(performance.now()-started)+'ms] '+stage+'\n');
  const owner={authorization:'Bearer '+pairingToken},posts=[];
  let taskPath,lose=false,serve=api;
  const advertiseIdleWorker=async()=>{
    const result=await request(serve,'POST','/v1/harness/Vertin/claim',{project,worker:randomUUID()},auth);
    assert.equal(result.status,200,JSON.stringify(result));
    assert.equal(result.body.job,null,'only update real H worker presence while this task is idle');
  };
  const server=createServer(async(req,res)=>{
    if(req.method==='POST' && req.url===taskPath+'/messages'){
      const body=JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString());
      const result=await request(serve,'POST',req.url,body,{authorization:req.headers.authorization});
      posts.push({body,result});
      if(lose && result.status===202){lose=false;res.destroy();return;}
      res.writeHead(result.status,{'content-type':'application/json'}).end(JSON.stringify(result.body));return;
    }
    return serve(req,res);
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>closeStub({server}));
  const origin='http://127.0.0.1:'+server.address().port;
  const binding=join(profile,'managed-text-selections.json');
  writeFileSync(binding,JSON.stringify({origin,project,session:sessions.Vertin,workspace,model:'fixture-model',pairingToken}));
  let app=startAppServer({SONETTO_FUSED_PROJECT:binding});t.after(()=>app.stop());
  const ready=()=>app.waitFor(m=>m.params?.phase==='ready','selection startup');
  await ready();
  const create=async()=>{
    const sessionId='sess_'+randomUUID();
    const res=await app.request('v4/command',{...commandEnvelope(randomUUID(),'createSession',{workspaceId:workspace,sessionId}),sessionId:null});
    assert.equal(res.result?.status,'accepted',JSON.stringify(res));return sessionId;
  };
  const sessionId=await create(),other=await create(),task=sessionId.slice(5);
  taskPath='/v1/sessions/'+task;
  const snapshot=async()=>{
    const sub=await app.request('v4/conversation/subscribe',subscribeParams('conversation/'+sessionId));
    const subscriptionId=sub.result.ack.subscriptionId;
    try{return (await app.waitFor(m=>m.params?.subscriptionId===subscriptionId,'selection snapshot')).params.frame.payload.snapshot;}
    finally{await app.request('v4/conversation/unsubscribe',{subscriptionId});}
  };
  const send=(commandId,text,extra={},target=sessionId)=>app.request('v4/command',
    {...sendTextEnvelope(commandId,text,{sessionId:target}),payload:{text,...extra}});
  const wires=[];
  const relay=createServer(async(req,res)=>{
    if(req.url!=='/v1/chat/completions'){res.writeHead(404).end();return;}
    wires.push(JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString()));
    const output=wires.length===1?'Maple first passage. Spruce second passage. Repeated repeated.':'Reviewed together.';
    const chunk=(delta,finish_reason)=>'data: '+JSON.stringify({id:'text-selection-fixture',object:'chat.completion.chunk',
      created:1,model:'deepseek-v4.1-flash',choices:[{index:0,delta,finish_reason}]})+'\n\n';
    res.writeHead(200,{'content-type':'text/event-stream'});
    res.end(chunk({role:'assistant',content:output},null)+chunk({},'stop')+'data: [DONE]\n\n');
  });
  await new Promise(resolve=>relay.listen(0,'127.0.0.1',resolve));t.after(()=>closeStub({server:relay}));
  const h=process.env.SONETTO_TEST_H_CHECKOUT,base=Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^MUSE_/i.test(key)));
  const run=async()=>{
    const {stdout,stderr}=await promisify(execFile)(process.execPath,['harness/chat-worker.mjs','Vertin',workspace,'--once'],{
      cwd:h,timeout:55000,env:{...base,MUSE_HARNESS_PROJECT:project,MUSE_HARNESS_CHAT_URL:origin,
        MUSE_HARNESS_WORKER_TOKEN:auth.authorization.slice(7),MUSE_HARNESS_SESSION_ROOT:join(profile,'text-selections-worker'),
        MUSE_HARNESS_PROFILE:'product',MUSE_LLM_API_KEY:'fixture',MUSE_LLM_MODEL:'deepseek-v4.1-flash',
        MUSE_LLM_BASE_URL:'http://127.0.0.1:'+relay.address().port,TMPDIR:store.dataDir},
    });
    assert.match(stdout,/"status":"completed"/,stderr);
  };
  const sourceText='Task source with three blue pins.';
  const sourceId=randomUUID();
  assert.equal((await send(sourceId,sourceText)).result?.status,'accepted');
  assert.ok((await snapshot()).rows.window.every(row=>!row.projectSelectionMessageId));
  await run();
  const source=store.messageRequest(task,sourceId).turn.id;
  const read=await snapshot(),rows=read.rows.window;
  const issued=rows.filter(row=>row.projectSelectionMessageId);
  assert.deepEqual(issued.map(row=>row.kind),['userInput','assistantText']);
  assert.equal(issued[1].state,'complete');
  const hRead=await request(api,'GET',taskPath+'/workbench?history=1',undefined,owner);
  const turn=hRead.body.turns.find(row=>row.id===source);
  assert.ok(issued[1].text.includes('Spruce second passage'));
  for(const [row,role] of [[issued[0],'user'],[issued[1],'assistant']]){
    assert.equal(row.projectSelectionMessageId,[
      'sonetto','selection-v1',task,role,source,turn[role+'SelectionSource'].sourceVersion,
    ].join(':'));
  }
  const ref=(row,text,comment)=>({messageId:row.projectSelectionMessageId,text,...(comment?{comment}:{})});
  const refs=[ref(issued[1],'Spruce second passage','Review this first'),ref(issued[1],'Maple first passage'),ref(issued[0],'three blue pins','User context')];
  const text='Review these selected passages.';
  for(const [extra,target] of [
    [{conversationQuotes:refs},other],
    [{conversationQuotes:refs,planEnabled:true}],
    [{conversationQuotes:refs,requestedDelivery:'queue'}],
    [{conversationQuotes:refs,requestedDelivery:'guide'}],
    [{conversationQuotes:[{...refs[0],path:'disallowed'}]}],
    [{conversationQuotes:[{...refs[0],unrecognized:true}]}],
    [{conversationQuotes:[refs[0],{...refs[2],messageId:'sonetto:user:'+task+':'+source}]}],
  ]) assert.equal((await send(randomUUID(),text,extra,target)).result?.status,'rejected');
  assert.equal(posts.length,1);
  const stale={...refs[0],messageId:refs[0].messageId.slice(0,-64)+'0'.repeat(64)};
  assert.equal((await send(randomUUID(),text,{conversationQuotes:[stale]})).result?.status,'rejected');
  assert.equal(posts.at(-1).result.body.error,'project_quote_unavailable');
  // An expired worker presence is a definitive H refusal, so the composer may keep and retry the draft.
  store.db.prepare('UPDATE harness_presence SET lastSeen=0,lastReady=0 WHERE project=? AND assistant=?').run(project,'Vertin');
  const offline=await send(randomUUID(),text,{conversationQuotes:refs});
  assert.equal(offline.result?.status,'rejected');
  assert.equal(offline.result?.reasonCode,'project_assistant_unavailable');
  assert.equal(posts.at(-1).result.status,503);
  assert.equal(store.turns(task).length,1);
  await advertiseIdleWorker();
  let nonce=randomUUID(),ui,expectedBrowserRefs=refs;
  let browserReply=Promise.withResolvers();
  const waitBrowserReply=()=>Promise.race([browserReply.promise,new Promise((_,reject)=>
    AbortSignal.timeout(12000).addEventListener('abort',()=>reject(Error('native text selection did not reach stdio')),{once:true}))]);
  const content={conversationQuotes:refs,requestedDelivery:'startNow'};
  if(process.env.SONETTO_TEST_CHROMIUM){
    const {openTextSelectionBrowser}=await import('./test-support/text-selection-browser.mjs');
    ui=await openTextSelectionBrowser(t,CHECKOUT,workspace,async envelope=>{
      nonce=envelope.commandId;
      try{assert.deepEqual(JSON.parse(JSON.stringify(envelope.payload.conversationQuotes)),expectedBrowserRefs);}
      catch(error){browserReply.reject(error);throw error;}
      const attempt=await app.request('v4/command',{...envelope,workspace:workspaceRef()});
      browserReply.resolve(attempt);
      if(attempt.error)throw Error('lost ordinary selection ACK');
      return attempt.result;
    },async params=>{
      assert.deepEqual(params.commands,[{sessionId,commandId:nonce}]);
      const response=await app.request('v4/commands/query',params);
      assert.ok(response.result,JSON.stringify(response));
      return response.result;
    });
    await ui.open(read);mark('real rows and composer mounted');
    await ui.select(issued[1].rowId,refs[0].text,refs[0].comment);
    await ui.select(issued[1].rowId,refs[1].text);
    await ui.select(issued[0].rowId,refs[2].text,refs[2].comment);mark('three native selections saved');
    await ui.type(text);await ui.waitDraft(text);
    await ui.open(read);
    assert.deepEqual((await ui.observer()).references.map(({messageId,text,comment})=>
      ({messageId,text,...(comment?{comment}:{})})),refs);
    await ui.waitText(text);mark('unsent native draft restored cold');
    await advertiseIdleWorker();lose=true;await ui.click();
    assert.equal((await waitBrowserReply()).error?.code,-32603);mark('H admitted original command and reply lost');
  } else {
    lose=true;
    assert.equal((await send(nonce,text,content)).error?.code,-32603);
  }
  assert.equal(posts.at(-1).body.requestId,nonce);
  assert.equal(posts.at(-1).result.status,202,JSON.stringify(posts.at(-1).result));
  assert.deepEqual(posts.at(-1).body.quote.items.map(({sourceVersion,text})=>({sourceVersion,text})),
    refs.map(ref=>({sourceVersion:ref.messageId.slice(-64),text:ref.text})));
  const {StateStore}=await import(pathToFileURL(join(h,'dist/state.js')));
  const fresh=new StateStore(config.dataDir);t.after(()=>fresh.close());serve=handler(fresh);
  await app.stop();app=startAppServer({SONETTO_FUSED_PROJECT:binding});await ready();
  const result=await app.request('v4/commands/query',{commands:[{sessionId,commandId:nonce}]});
  assert.equal(result.result?.results[0]?.result?.status,'accepted',JSON.stringify(result));
  if(ui){
    await ui.open(await snapshot());
    await ui.waitText(text);
    await ui.reconcile();await ui.waitDraft('');
    assert.equal((await ui.observer()).references.length,0);
    await ui.waitText('');mark('original query settled the matching native draft');
    await ui.project(await snapshot());
  }
  assert.equal(posts.filter(post=>post.body.requestId===nonce).length,1);
  assert.deepEqual((await snapshot()).rows.window.find(row=>row.sourceCommandId===nonce && row.kind==='userInput')?.conversationQuotes,refs);
  assert.equal((await send(nonce,text,{...content,conversationQuotes:refs.slice().reverse()})).result?.reasonCode,'message_request_conflict');
  assert.equal((await send(nonce,text,content)).result?.status,'accepted');
  await run();mark('worker received first native selection group');
  const expected=text+'\n\n# userselect:\n```userselect\n'+JSON.stringify(refs.map(({text,comment})=>({text,comment})))+'\n```';
  const context=wires.at(-1).messages.filter(message=>message.role==='user' && typeof message.content==='string' && message.content.includes(expected));
  assert.equal(context.length,1);
  assert.equal(context[0].content.split('# userselect:').length,2);
  assert.equal(fresh.messageRequest(task,nonce).turn.message,text);
  assert.equal(fresh.turns(task).length,2);
  if(ui){
    await ui.update(await snapshot());mark('updated original source for a later edit');
    await ui.select(issued[1].rowId,refs[0].text,refs[0].comment);
    expectedBrowserRefs=[refs[0]];
    const awaiting='Follow up on an original selection.',later='Text edited while the receipt was missing.';
    await ui.type(awaiting);await ui.waitDraft(awaiting);
    await advertiseIdleWorker();lose=true;browserReply=Promise.withResolvers();await ui.click();
    assert.equal((await waitBrowserReply()).error?.code,-32603);
    assert.equal(posts.at(-1).result.status,202,JSON.stringify(posts.at(-1).result));
    const originalNonce=nonce;mark('second original reply lost before the user edited');
    await ui.select(issued[1].rowId,refs[0].text,'Edited after dispatch');
    await ui.type(later);await ui.waitDraft(later);
    await ui.open(await snapshot());
    await ui.reconcile();
    const retained=await ui.observer();
    await ui.waitText(later);
    assert.equal(retained.draft.text,later);
    assert.equal(retained.references.length,1);
    assert.equal(retained.references[0].comment,'Edited after dispatch');mark('late original authority retained subsequent text and note');
    assert.equal(posts.filter(post=>post.body.requestId===originalNonce).length,1);
    await run();
    fresh.db.prepare('INSERT INTO turn_annotations(turnId,version,editedAt) VALUES(?,?,?)').run(source,randomUUID(),Date.now());
    const revoked=await snapshot();
    assert.ok(revoked.rows.window.filter(row=>row.turnId===source).every(row=>!row.projectSelectionMessageId));
    assert.ok(revoked.rows.window.every(row=>!row.conversationQuotes?.length));
    await ui.update(revoked);
    assert.equal((await ui.observer()).references[0].comment,'Edited after dispatch');
    expectedBrowserRefs=[{...refs[0],comment:'Edited after dispatch'}];
    await advertiseIdleWorker();browserReply=Promise.withResolvers();await ui.click();
    assert.equal((await waitBrowserReply()).result?.status,'rejected');
    await ui.waitDraft(later);
    assert.equal((await ui.observer()).references[0].comment,'Edited after dispatch');
    assert.equal(fresh.turns(task).length,3);
  }
});

for(const cancelOnly of [false,true]) test('owned task previews and confirms original worker checkpoints - '+(cancelOnly?'cancelled operation needs review':'conflict and applied'), {
  skip:!process.env.SONETTO_TEST_H_CHECKOUT || (cancelOnly && !process.env.SONETTO_TEST_CHROMIUM),timeout:90000,
},async t=>{
  const {api,request,project,store,sessions,pairingToken,auth,workerToken}=await realProjectFixture(t);
  const h=process.env.SONETTO_TEST_H_CHECKOUT;
  let dropPreview=true, dropApply=true, applyPosts=0;
  let previewAdmissions=0;
  const server=createServer(async(req,res)=>{
    if(req.method==='POST' && req.url.endsWith('/rewind')) {
      applyPosts++;
      if(dropApply) {
        dropApply=false;
        await request(api,'POST',req.url,JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString()),{authorization:req.headers.authorization});
        res.destroy();return;
      }
    }
    if(req.method==='GET' && req.url.includes('/rewind/preview?')) {
      previewAdmissions++;
      if(dropPreview) {
        dropPreview=false;
        await request(api,'GET',req.url,undefined,{authorization:req.headers.authorization});
        res.destroy();
        return;
      }
    }
    return api(req,res);
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>closeStub({server}));
  const origin='http://127.0.0.1:'+server.address().port;
  const binding=join(profile,'rewind-view.json');
  writeFileSync(binding,JSON.stringify({origin,project,session:sessions.Vertin,workspace,model:'fixture',pairingToken}));
  let app=startAppServer({SONETTO_FUSED_PROJECT:binding});
  t.after(()=>app.stop());
  await app.waitFor(m=>m.params?.phase==='ready','startup');
  const sessionId='sess_'+randomUUID();
  const rpc=async(method,params)=>{
    const result=await app.request(method,params);
    assert.equal(result.error,undefined,JSON.stringify(result));
    return result.result;
  };
  await rpc('v4/command',{...commandEnvelope(randomUUID(),'createSession',{workspaceId:workspace,sessionId}),sessionId:null});
  await rpc('v4/command',sendTextEnvelope(randomUUID(),'Edit two files',{sessionId}));
  const workerRoot=mkdtempSync(join(store.dataDir,'preview-worker-'));
  const worker=randomUUID(),affinity=createHash('sha256').update(JSON.stringify([hostname(),workerRoot,workspace])).digest('hex');
  const job=(await request(api,'POST','/v1/harness/Vertin/claim',{project,worker,affinity},auth)).body.job;
  assert.ok(job);
  let seq=0;
  async function event(fields){
    const result=await request(api,'POST','/v1/harness/Vertin/'+job.id,{worker,seq:++seq,...fields},auth);
    assert.equal(result.status,200,JSON.stringify(result.body));
  }
  const tools=new Map();
  (await import(pathToFileURL(join(h,'harness/tools.mjs')))).apply({on(){},tools:{register(tool){tools.set(tool.name,tool);}}},
    {workspace,filePath:workspace,editable:true,trace:join(store.dataDir,'preview-trace.jsonl')});
  const exec={agent:{session:{id:randomUUID(),header:{}},options:{}},signal:t.signal};
  const original=join(workspace,'preview-existing.txt'),created=join(workspace,'preview-created.txt');
  t.after(()=>{for(const file of [original,created]) if(existsSync(file)) unlinkSync(file);});
  writeFileSync(original,'Before\n');
  const previous=process.env.MUSE_HARNESS_EDIT_JOURNAL;
  process.env.MUSE_HARNESS_EDIT_JOURNAL=join(workerRoot,'edit-journals',job.id);
  try {
    await tools.get('read_project_lines').execute({path:'preview-existing.txt'},exec);
    for(const [name,input] of [
      ['edit_project_text',{path:'preview-existing.txt',oldText:'Before',newText:'After'}],
      ['create_project_file',{path:'preview-created.txt',text:'New\n'}],
    ]) {
      const id=randomUUID();
      await event({kind:'activity',activity:{kind:'toolStart',id,name,text:JSON.stringify(input)}});
      const output=await tools.get(name).execute(input,exec);
      await event({kind:'activity',activity:{kind:'toolEnd',id,text:JSON.stringify(output)}});
    }
  } finally {
    if(previous===undefined) delete process.env.MUSE_HARNESS_EDIT_JOURNAL;
    else process.env.MUSE_HARNESS_EDIT_JOURNAL=previous;
  }
  await event({kind:'completed',text:'Edited two files',hasRecordedEdits:true});
  const count=phase=>store.db.prepare('SELECT COUNT(*) AS count FROM workspace_rewind_requests WHERE phase=?').get(phase).count;
  const browser=process.env.SONETTO_TEST_CHROMIUM
    ? await (await import('./test-support/rewind-preview-browser.mjs')).startRewindBrowser(t,CHECKOUT,process.env.SONETTO_TEST_CHROMIUM)
    : undefined;
  async function runWorker(){
    const environment=Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^MUSE_/i.test(key)));
    await promisify(execFile)(process.execPath,[join(h,'harness/chat-worker.mjs'),'Vertin',workspace,'--once','--edit'],{
      timeout:12000,cwd:h,env:{...environment,MUSE_HARNESS_PROJECT:project,MUSE_HARNESS_CHAT_URL:origin,
        MUSE_HARNESS_WORKER_TOKEN:workerToken,MUSE_HARNESS_SESSION_ROOT:workerRoot,TMPDIR:store.dataDir,TEMP:store.dataDir,TMP:store.dataDir}});
  }
  let safe;
  for(let round=0;round<(cancelOnly?0:2);round++){
    const {ack}=await rpc('v4/conversation/subscribe',subscribeParams('conversation/'+sessionId));
    const {params:{frame}}=await app.waitFor(m=>m.params?.subscriptionId===ack.subscriptionId && m.params.deliveryKind==='initial','preview frame');
    const view=frame.payload.snapshot;
    const row=view.rows.window.find(r=>r.kind==='turnHeader' && r.entityId===job.id);
    assert.ok(row?.actions?.canPreviewFileRewind,JSON.stringify(row));
    assert.equal(row.actions.canRewindFiles,undefined);
    const query={workspace:workspaceRef(),sessionId,baseRevision:view.revision,baseLogEpoch:view.logEpoch,target:{rowId:row.rowId,entityId:row.entityId}};
    const method='v4/conversation/fileRewindPreview';
    for(const extra of [{baseLogEpoch:randomUUID()},{target:{...query.target,rowId:row.rowId+1}},{workspace:workspaceRef(otherWorkspace)}])
      assert.ok((await app.request(method,{...query,...extra})).error);
    for(const target of ['sess_'+sessions.Vertin,'sess_'+randomUUID()]) assert.ok((await app.request(method,{...query,sessionId:target})).error);
    assert.equal(count('preview'),round);
    assert.equal(previewAdmissions,round);
    const forged=await app.request('v4/command',{...commandEnvelope(randomUUID(),'applyFileRewind',{target:query.target}),
      sessionId,baseLogEpoch:query.baseLogEpoch,baseRevision:query.baseRevision});
    assert.ok(forged.error || ['rejected','stale'].includes(forged.result?.status));
    if(browser) await browser.open(row,sessionId,target=>rpc(method,{...query,target}));
    const result=browser?undefined:rpc(method,query);
    for(let i=0;i<80 && count('preview')===round;i++) await new Promise(r=>setTimeout(r,50));
    assert.equal(count('preview'),round+1);
    await runWorker();
    const preview=browser?await browser.finish():await result;
    if(!round) safe=preview;
    assert.equal(preview.canApply,round===0);
    if(!round) assert.deepEqual(preview.safeFiles.map(f=>[f.path,f.action]),[['preview-existing.txt','restore'],['preview-created.txt','delete']]);
    else assert.ok(preview.unsafeFiles.some(f=>f.path==='preview-created.txt' && f.reason==='external_modified'));
    assert.equal(readFileSync(original,'utf8'),'After\n');
    assert.equal(readFileSync(created,'utf8'),round?'External\n':'New\n');
    assert.equal(count('apply'),0);
    assert.equal(previewAdmissions,round+1);
    await rpc('v4/conversation/unsubscribe',{subscriptionId:ack.subscriptionId});
    if(!round) writeFileSync(created,'External\n');
    if(round && browser) {
      await browser.open({...row,actions:{canRewindFiles:true}},sessionId,()=>safe,true);
      await browser.refuseStock();
      await browser.finish(true);
    }
  }
  if(!browser) return;
  const current=async()=>{
    const {ack}=await rpc('v4/conversation/subscribe',subscribeParams('conversation/'+sessionId));
    const view=(await app.waitFor(m=>m.params?.subscriptionId===ack.subscriptionId && m.params.deliveryKind==='initial','managed view')).params.frame.payload.snapshot;
    await rpc('v4/conversation/unsubscribe',{subscriptionId:ack.subscriptionId});
    const row=view.rows.window.find(r=>r.kind==='turnHeader' && r.entityId===job.id);
    return {view,row};
  };
  const waitCount=async(phase,n)=>{
    for(let i=0;i<200 && count(phase)<n;i++) await new Promise(r=>setTimeout(r,30));
    assert.equal(count(phase),n);
  };
  for(let round=0;round<2;round++){
    writeFileSync(created,'New\n');
    const {row,view}=await current();
    assert.equal(row.actions?.canConfirmFileRewind,true);
    const target={rowId:row.rowId,entityId:job.id};
    const sendApply=async(commandId,payload,extra={})=>{
      const currentView=(await current()).view;
      return rpc('v4/command',{...commandEnvelope(commandId,'applyFileRewind',payload),sessionId,
        baseLogEpoch:currentView.logEpoch,baseRevision:currentView.revision,...extra});
    };
    let originalKey;
    const controls={row,id:sessionId,workspace,
      preview:()=>rpc('v4/conversation/fileRewindPreview',{workspace:workspaceRef(),sessionId,target,
        baseLogEpoch:view.logEpoch,baseRevision:view.revision,managedApplyVersion:1}),
      apply:async(key,payload)=>{originalKey=key;const ack=await sendApply(key,payload);
        if(round) throw Error('lost renderer reply after H admission');
        return ack;},
      query:params=>rpc('v4/commands/query',params)};
    await browser.managed({...controls,cold:true});
    await waitCount('preview',(cancelOnly?1:3)+round);
    await runWorker();
    const shown=await browser.safe();
    const payload={target,managedPreviewId:shown.managedPreviewId};
    assert.equal((await sendApply(randomUUID(),{...payload,managedPreviewId:randomUUID()})).status,'stale');
    assert.equal((await sendApply(randomUUID(),{...payload,target:{...target,rowId:target.rowId+1}})).status,'stale');
    assert.equal((await sendApply(randomUUID(),payload,{baseLogEpoch:randomUUID()})).status,'stale');
    assert.ok((await app.request('v4/command',{...commandEnvelope(randomUUID(),'applyFileRewind',payload),sessionId,
      workspace:workspaceRef(otherWorkspace),baseLogEpoch:view.logEpoch,baseRevision:view.revision})).error);
    assert.equal(count('apply'),round);
    if(!round) writeFileSync(created,'External after preview\n');
    await browser.confirm();
    await waitCount('apply',round+1);
    await browser.status('正在等待');
    assert.equal(readFileSync(original,'utf8'),'After\n');
    assert.equal((await sendApply(originalKey,{...payload,managedPreviewId:randomUUID()})).status,'stale');
    assert.equal((await sendApply(originalKey,payload)).result.disposition,'pending');
    assert.equal(applyPosts,round+1);
    await app.stop(); app=startAppServer({SONETTO_FUSED_PROJECT:binding});
    await app.waitFor(m=>m.params?.phase==='ready','cold stdio');
    await browser.managed({...controls,cold:true,open:false,workspace:otherWorkspace});
    await browser.noStatus();
    await browser.managed({...controls,cold:true,open:false});
    await browser.status('正在等待');
    if(cancelOnly) {
      const op=store.db.prepare("SELECT job FROM workspace_rewind_requests WHERE requestId=?").get(originalKey);
      const stopped=await request(api,'POST','/v1/turns/'+op.job+'/cancel',{},{authorization:'Bearer '+pairingToken});
      assert.equal(stopped.status,200,JSON.stringify(stopped.body));
      await browser.status('请核对原工作区');
      const receipt=(await controls.query({commands:[{sessionId,commandId:originalKey}]})).results[0].result;
      assert.equal(receipt.result.disposition,'needsReview');
      assert.equal((await sendApply(randomUUID(),payload)).status,'stale');
      assert.equal(applyPosts,1);
      assert.equal(readFileSync(original,'utf8'),'After\n');
      return;
    }
    await runWorker().catch(err=>{if(round)throw err;assert.match(err.stdout,/"status":"failed"/)});
    await browser.status(round?'文件已还原':'文件撤销未应用');
    const decision=(await controls.query({commands:[{sessionId,commandId:originalKey}]})).results[0].result;
    assert.equal(decision.result.disposition,round?'applied':'notApplied');
    assert.equal(decision.result.previewId,payload.managedPreviewId);
    assert.equal(decision.result.source,job.id);
    assert.equal(count('apply'),round+1);
    assert.equal(applyPosts,round+1);
    assert.equal(readFileSync(original,'utf8'),round?'Before\n':'After\n');
    if(round) assert.equal(existsSync(created),false);else assert.equal(readFileSync(created,'utf8'),'External after preview\n');
  }
});

test('managed archive uses the displayed version once and recovers the same owned task and history', {
  skip:!process.env.SONETTO_TEST_H_CHECKOUT,timeout:60000,
},async t=>{
  const {api,request,project,store,sessions,pairingToken,auth}=await realProjectFixture(t);
  const posts=[];
  let drop=true, legacy=false, wrongOwner=false, race=false;

  const server=createServer(async(req,res)=>{
    if(req.method==='GET' && req.url.includes('/workbench/tasks?')) {
      if(wrongOwner) req.headers.authorization='Bearer '+randomUUID();
      if(legacy) req.url=req.url.replace('&view=index','');
    }
    if(req.method==='POST' && req.url.endsWith('/archive')) {
      const body=JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString());
      posts.push({url:req.url,...body});
      if(race){
        race=false;
        const id=req.url.split('/')[3];
        store.archiveSession(id,Boolean(store.session(id).archived),body.version);
      }
      const result=await request(api,'POST',req.url,body,{authorization:req.headers.authorization});
      if(drop) {drop=false;res.destroy();return;}
      res.writeHead(result.status,{'content-type':'application/json'});res.end(JSON.stringify(result.body));return;
    }
    return api(req,res);
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>closeStub({server}));
  const binding=join(profile,'managed-archive.json');
  writeFileSync(binding,JSON.stringify({origin:'http://127.0.0.1:'+server.address().port,project,session:sessions.Vertin,workspace,model:'fixture',pairingToken}));
  let app=startAppServer({SONETTO_FUSED_PROJECT:binding});
  t.after(()=>app.stop());
  await app.waitFor(m=>m.params?.phase==='ready','startup');
  const rpc=async(method,params)=>{
    const reply=await app.request(method,params);
    assert.ok(!reply.error,JSON.stringify(reply));return reply.result;
  };
  const ids=[0,1,2].map(()=>'sess_'+randomUUID());
  for(const [index,id] of ids.entries()) {
    await rpc('v4/command',{...commandEnvelope(randomUUID(),'createSession',{workspaceId:workspace,sessionId:id}),sessionId:null});
    if(index<2) await rpc('v4/command',sendTextEnvelope(randomUUID(),'Archive '+index,{sessionId:id}));
  }
  const claimed=await request(api,'POST','/v1/harness/Vertin/claim',{project,worker:randomUUID()},auth);
  assert.equal(claimed.status,200);assert.ok(claimed.body.job);
  const ref={workspacePath:workspace,workspaceKey:workspace};
  const list=async()=>(await rpc('v4/managedArchive/list',{workspace:ref})).tasks;
  const rows=await list();assert.deepEqual(rows.map(row=>row.taskId).sort(),ids.slice(0,2).sort());
  const original=rows.find(row=>row.taskId===ids[0]);
  const set={workspace:ref,taskId:ids[0],version:original.version,archived:true};
  for(const mutation of [{version:'stale'},{taskId:'sess_'+sessions.Vertin},{taskId:ids[2]},{taskId:'sess_'+sessions.Sonetto},
    {workspace:{...ref,workspaceKey:'foreign'}},{workspace:{...ref,workspacePath:otherWorkspace}}]){
    assert.ok((await app.request('v4/managedArchive/set',{...set,...mutation})).error);
  }
  assert.equal(posts.length,0);
  const before=store.db.prepare('SELECT id,status,message FROM turns WHERE sessionId=?').all(ids[0].slice(5));
  assert.ok(before.some(turn=>turn.status==='running'));
  const [applied,duplicate]=await Promise.all([rpc('v4/managedArchive/set',set),rpc('v4/managedArchive/set',set)]);
  assert.deepEqual(applied,duplicate);
  assert.equal(applied.taskId,ids[0]);assert.equal(applied.archived,true);assert.notEqual(applied.version,original.version);
  assert.deepEqual(posts,[{url:'/v1/sessions/'+ids[0].slice(5)+'/archive',version:original.version,archived:true}]);
  assert.ok((await app.request('v4/managedArchive/set',set)).error);assert.equal(posts.length,1);
  await app.stop();app=startAppServer({SONETTO_FUSED_PROJECT:binding});await app.waitFor(m=>m.params?.phase==='ready','restart');
  const cold=await list();
  assert.deepEqual(cold.filter(row=>row.archived).map(row=>row.taskId),[ids[0]]);
  const restored=await rpc('v4/managedArchive/set',{...set,version:applied.version,archived:false});
  assert.equal(restored.taskId,ids[0]);assert.equal(restored.archived,false);assert.equal(posts.length,2);
  assert.deepEqual(store.db.prepare('SELECT id,status,message FROM turns WHERE sessionId=?').all(ids[0].slice(5)),before);
  assert.deepEqual((await list()).filter(row=>row.archived),[]);
  legacy=true;
  assert.deepEqual(await list(),[]);
  assert.ok((await app.request('v4/managedArchive/set',{...set,version:restored.version})).error);
  legacy=false;wrongOwner=true;
  assert.ok((await app.request('v4/managedArchive/list',{workspace:ref})).error);
  wrongOwner=false;assert.equal(posts.length,2);
  race=true;
  assert.ok((await app.request('v4/managedArchive/set',{...set,version:restored.version})).error);
  assert.equal(posts.length,3);
  assert.equal(store.session(ids[0].slice(5)).archived,0);
  await promisify(execFile)(process.execPath,['--import','tsx',join(repo,'test-support/archive-host-probe.mjs'),
    CHECKOUT,join(runtime.app,'server.mjs'),binding,ids[0]],{cwd:CHECKOUT,
    env:{...process.env,...BASE_ENV,TSX_TSCONFIG_PATH:join(CHECKOUT,'packages/ui/tsconfig.json')},timeout:40000});
  assert.equal(posts.length,5);
  assert.deepEqual(store.db.prepare('SELECT id,status,message FROM turns WHERE sessionId=?').all(ids[0].slice(5)),before);

});

let stopBrowserBundle;
async function stopBrowser(t,scope,send,query) {
  const {build}=createRequire(join(CHECKOUT,'package.json'))('esbuild');
  const {chromium}=createRequire(join(CHECKOUT,'packages/desktop/package.json'))('playwright-core');
  stopBrowserBundle??=build({stdin:{contents:`import React from 'react';
    import {createRoot} from 'react-dom/client';import {ZCodeIntlProvider} from '@/i18n/IntlProvider';
    import {TooltipProvider} from '@/components/ui/tooltip';import {ForegroundStopButton,ForegroundStopStatus} from '@/v4/ConversationComposer';
    import {useForegroundStopReceipt,useForegroundStopShortcut} from '@/v4/composer/escapeStop';
    import {pendingCommandRegistry} from '@/v4/pendingCommandRegistry';import {createCommandEnvelope} from '@/v4/commandFactory';
    const query=params=>window.readReceipt(params),owns=()=>true;
    function Controls({ws,session,control,revision,epoch}){
      const execution=control.activeWorks[0]?.foregroundExecutionId;
      const {state,blocked,submit,refresh}=useForegroundStopReceipt(session,ws,undefined,execution,query,revision,epoch);
      const stop=()=>{if(execution && control.managedStopCommandVersion===1)submit(execution,async()=>{
        const envelope=createCommandEnvelope({type:'stop',sessionId:session,baseRevision:revision,baseLogEpoch:epoch,payload:{expectedForegroundExecutionId:execution,managedStopCommandVersion:1}});
        pendingCommandRegistry.record(envelope,{workspace:{workspacePath:ws}});
        const ack=await window.sendStop(envelope,ws);pendingCommandRegistry.applyAck(envelope,ack);
        return ack;
      });};
      useForegroundStopShortcut(control.canStop && !blocked,owns,stop);
      return <TooltipProvider><ForegroundStopStatus state={state} refresh={refresh}/>
        {control.canStop?<ForegroundStopButton title="Stop" disabled={blocked} onClick={stop}/>:null}</TooltipProvider>;
    }
    const root=createRoot(document.getElementById('root'));
    window.show=data=>root.render(<ZCodeIntlProvider initialLocale="zh-CN"><Controls {...data}/></ZCodeIntlProvider>);`,
    loader:'tsx',resolveDir:CHECKOUT},absWorkingDir:CHECKOUT,tsconfig:join(CHECKOUT,'packages/ui/tsconfig.json'),
    jsx:'automatic',bundle:true,write:false,minify:true,platform:'browser',format:'iife',alias:{'@':join(CHECKOUT,'packages/ui/src')},
    define:{'process.env.NODE_ENV':'"production"','import.meta.env':'{}'},loader:{'.css':'empty','.svg':'dataurl','.png':'dataurl','.ttf':'empty','.woff2':'empty'},
    plugins:[{name:'vite-url',setup(build){build.onResolve({filter:/\?url$/},args=>({path:args.path,namespace:'asset-url'}));
      build.onLoad({filter:/.*/,namespace:'asset-url'},()=>({contents:'export default "data:application/octet-stream,";'}));}}],logLevel:'silent'});
  const content=(await stopBrowserBundle).outputFiles[0].text;
  const browser=await chromium.launch({executablePath:process.env.SONETTO_TEST_CHROMIUM,headless:true,args:['--no-sandbox','--disable-background-networking']});
  t.after(()=>browser.close());
  const context=await browser.newContext({offline:true});
  await context.exposeFunction('sendStop',send);await context.exposeFunction('readReceipt',query);
  await context.route('http://localhost/stop',route=>route.fulfill({contentType:'text/html',body:'<main id="root"></main>'}));
  let page;
  const errors=[];
  async function open(data) {
    if(page) await page.close();
    page=await context.newPage();page.setDefaultTimeout(8000);
    page.on('pageerror',error=>errors.push(error.message));
    await page.goto('http://localhost/stop');await page.addScriptTag({content});
    await page.evaluate(args=>window.show(args),data).catch(error=>{throw Error(String(error)+' '+errors.join(';'));});
  }
  await open(scope);
  return {open,async act(escape){
    await page.getByRole('button',{name:'Stop',exact:true}).waitFor();
    if(escape) await page.keyboard.press('Escape');else await page.getByRole('button',{name:'Stop',exact:true}).click();
    await page.keyboard.press('Escape');
  },async expectDisabled(expected){
    await page.waitForFunction(expected=>document.querySelector('button[aria-label="Stop"]')?.disabled===expected,expected);
  },async status(text){await page.getByRole('status').filter({hasText:text}).waitFor();},
    async absent(){assert.equal(await page.getByRole('status').count(),0);},
    async refresh(){await page.getByRole('button',{name:'查询状态'}).click();}};
}

for (const race of ['stoppedByCommand','alreadyStopped','alreadyEnded','targetChanged']) {
  test('managed foreground stop uses original H receipt: '+race,{
    skip:!process.env.SONETTO_TEST_H_CHECKOUT,timeout:90000,
  },async t=>{
    const {api,request,project,store,sessions,pairingToken,auth}=await realProjectFixture(t);
    const worker=randomUUID(),sessionId='sess_'+sessions.Vertin,ws={workspacePath:workspace,workspaceKey:workspace};
    const posts=[],gets=[];
    let job,competingId,drop=race==='stoppedByCommand',hideReceipt=false,withdrawn=false,legacyCancels=0;
    const server=createServer(async(req,res)=>{
      if(withdrawn && req.method==='GET' && /\/workbench(?:\?|$)/.test(req.url)){
        const result=await request(api,'GET',req.url,undefined,{authorization:req.headers.authorization});
        if(result.body.capabilities) delete result.body.capabilities.managedStopCommandVersion;
        res.writeHead(result.status,{'content-type':'application/json'});res.end(JSON.stringify(result.body));return;
      }
      if(req.url.endsWith('/cancel')) legacyCancels++;
      if(req.url.includes('/workbench/stop-commands/')){
        if(req.method==='GET') {
          gets.push(req.url);
          if(hideReceipt){res.writeHead(503);res.end();return;}
        } else {
          const body=JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString());
          posts.push({path:req.url,body});
          if(race==='alreadyStopped')
            assert.equal((await request(api,'POST','/v1/turns/'+job+'/cancel',{}, {authorization:'Bearer '+pairingToken})).status,200);
          if(race==='alreadyEnded')
            assert.equal((await request(api,'POST','/v1/harness/Vertin/'+job,{worker,seq:1,kind:'completed',text:'done',modelText:'Finished'},auth)).status,200);
          if(race==='targetChanged' && !competingId) {
            // Inject the retained pending-forward shape between G's read and H admission.
            // The physical row is temporarily terminal while its logical forward is pending.
            competingId=job;
            store.db.prepare("UPDATE turns SET status='completed' WHERE id=?").run(job);
            store.db.prepare("INSERT INTO harness_manager_forwards(job,pending) VALUES(?,1) ON CONFLICT(job) DO UPDATE SET pending=1").run(job);
          }
          const result=await request(api,'POST',req.url,body,{authorization:req.headers.authorization});
          if(drop){drop=false;hideReceipt=true;res.destroy();return;}
          res.writeHead(result.status,{'content-type':'application/json'});res.end(JSON.stringify(result.body));return;
        }
      }
      return api(req,res);
    });
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>closeStub({server}));
    const binding=join(profile,'stop-'+race+'.json');
    writeFileSync(binding,JSON.stringify({origin:'http://127.0.0.1:'+server.address().port,project,session:sessions.Vertin,workspace,model:'fixture',pairingToken}));
    let app=startAppServer({SONETTO_FUSED_PROJECT:binding});t.after(()=>app.stop());
    const rpc=async(method,params)=>{const response=await app.request(method,params);assert.ok(!response.error,JSON.stringify(response));return response.result;};
    const ready=()=>app.waitFor(m=>m.params?.phase==='ready','startup');
    await ready();
    const sent=await rpc('v4/command',sendTextEnvelope(randomUUID(),'Stop this execution',{sessionId}));
    assert.equal(sent.status,'accepted');
    job=(await request(api,'POST','/v1/harness/Vertin/claim',{project,worker},auth)).body.job.id;
    const sub=await rpc('v4/conversation/subscribe',subscribeParams('conversation/'+sessionId));
    const frame=await app.waitFor(m=>m.params?.subscriptionId===sub.ack.subscriptionId,'active stop');
    const control=frame.params.frame.payload.snapshot.control;
    assert.equal(control.managedStopCommandVersion,1);assert.equal(control.activeWorks[0].foregroundExecutionId,job);
    const payload={expectedForegroundExecutionId:job,managedStopCommandVersion:1};
    const envelope={...commandEnvelope(randomUUID(),'stop',payload),workspace:ws,sessionId};
    const key={sessionId,commandId:envelope.commandId,managedStopExecutionId:job};
    const query=async k=>(await rpc('v4/commands/query',{commands:[k]})).results[0].result;
    assert.equal(await query(key),'unknown');
    assert.ok((await app.request('v4/command',{...envelope,workspace:workspaceRef(otherWorkspace)})).error);
    const wrong=await rpc('v4/command',{...envelope,payload:{...payload,expectedForegroundExecutionId:randomUUID()}});
    assert.equal(wrong.status,'stale');assert.equal(wrong.reasonCode,'sonetto.stop.notSubmitted.targetChanged');
    assert.equal(wrong.result.type,'managedStopPreflight');assert.equal(posts.length,0);
    let direct,ui,corrupt=false,maxSends=1;
    const scope={ws:workspace,session:sessionId,control,revision:frame.params.frame.payload.snapshot.revision,epoch:frame.params.frame.payload.snapshot.logEpoch};
    if(race==='alreadyEnded' && process.env.SONETTO_TEST_CHROMIUM){
      withdrawn=true;
      let sends=0;
      const preflightUi=await stopBrowser(t,scope,async(value,path)=>{
        assert.equal(path,workspace);sends++;
        return rpc('v4/command',{...value,workspace:ws});
      },params=>rpc('v4/commands/query',params));
      await preflightUi.act(false);await preflightUi.status('未发送停止请求');await preflightUi.expectDisabled(true);
      assert.equal(posts.length,0);assert.equal(sends,1);
      withdrawn=false;
      const newSub=await rpc('v4/conversation/subscribe',subscribeParams('conversation/'+sessionId));
      const fresh=(await app.waitFor(m=>m.params?.subscriptionId===newSub.ack.subscriptionId,'renewed target')).params.frame.payload.snapshot;
      assert.equal(fresh.control.managedStopCommandVersion,1);assert.equal(fresh.control.activeWorks[0].foregroundExecutionId,job);
      assert.ok(fresh.revision>scope.revision || fresh.logEpoch!==scope.epoch);
      await preflightUi.open({...scope,control:fresh.control,revision:fresh.revision,epoch:fresh.logEpoch});
      await preflightUi.expectDisabled(false);assert.equal(sends,1);
    }
    if(process.env.SONETTO_TEST_CHROMIUM && ['stoppedByCommand','alreadyStopped','targetChanged'].includes(race)){
      const first=Promise.withResolvers();let clientSends=0;
      ui=await stopBrowser(t,scope,async(value,path)=>{
        assert.equal(path,workspace);assert.equal(value.sessionId,sessionId);
        clientSends++;assert.ok(clientSends<=maxSends);
        envelope.commandId=value.commandId;key.commandId=value.commandId;
        const response=await app.request('v4/command',{...value,workspace:ws});
        first.resolve(response);
        if(response.error) throw Error('lost stop ACK');
        return response.result;
      },async params=>{
        const value=await rpc('v4/commands/query',params);
        if(corrupt) value.results[0].result={commandId:key.commandId,status:'accepted',revisionAtDecision:1,result:{type:'managedFileRewind'}};
        return value;
      });
      await ui.act(race==='alreadyStopped');
      direct=await first.promise;
    } else direct=await app.request('v4/command',envelope);
    if(race==='stoppedByCommand'){
      assert.ok(direct.error);
      assert.equal((await query(key)).status,'failed');
      assert.ok((await app.request('v4/command',envelope)).error);assert.equal(posts.length,1);
      await app.stop();app=startAppServer({SONETTO_FUSED_PROJECT:binding});await ready();
      if(ui) {
        await ui.status('停止结果待核');
        await ui.open({...scope,ws:otherWorkspace,control:{canStop:false,activeWorks:[]}});await ui.absent();
        await ui.open({...scope,session:'sess_'+sessions.Sonetto,control:{canStop:false,activeWorks:[]}});await ui.absent();
        hideReceipt=false;corrupt=true;
        await ui.open({...scope,control:{canStop:false,activeWorks:[]}});await ui.status('停止结果待核');
        corrupt=false;await ui.refresh();await ui.status('本次请求已停止前台执行');
      }
      hideReceipt=false;
    } else if(ui) await ui.status(race==='alreadyStopped'?'该执行此前已停止':'前台执行目标已变化');
    else assert.equal(direct.result?.result?.disposition,race,JSON.stringify(direct));
    const ack=await query(key);
    assert.equal(ack.status,race==='stoppedByCommand'?'accepted':'stale');
    assert.deepEqual(ack.result,{type:'managedStop',sessionId,foregroundExecutionId:job,disposition:race});
    assert.equal(posts.length,1);assert.deepEqual(posts[0].body,{expectedForegroundExecutionId:job});
    assert.ok((await app.request('v4/command',{...envelope,payload:{...payload,expectedForegroundExecutionId:randomUUID()}})).error);
    assert.equal((await query({...key,managedStopExecutionId:randomUUID()})).status,'failed');
    assert.equal((await rpc('v4/command',envelope)).result.disposition,race);
    assert.equal(posts.length,1);assert.equal(legacyCancels,0);
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM harness_workbench_stop_commands WHERE commandId=?').get(envelope.commandId).n,1);
    if(race==='targetChanged' && ui){
      await ui.expectDisabled(true);
      assert.equal(store.turn(job).status,'completed');
      store.db.prepare('DELETE FROM harness_manager_forwards WHERE job=?').run(job);
      store.db.prepare("UPDATE turns SET status='running' WHERE id=?").run(job);
      await app.stop();app=startAppServer({SONETTO_FUSED_PROJECT:binding});await ready();
      const sub=await rpc('v4/conversation/subscribe',subscribeParams('conversation/'+sessionId));
      const fresh=(await app.waitFor(m=>m.params?.subscriptionId===sub.ack.subscriptionId,'restored foreground')).params.frame.payload.snapshot;
      assert.equal(fresh.control.activeWorks[0].foregroundExecutionId,job);assert.notEqual(fresh.logEpoch,scope.epoch);
      await ui.open({...scope,control:fresh.control,revision:fresh.revision,epoch:fresh.logEpoch});
      await ui.expectDisabled(false);maxSends=2;await ui.act(false);
      await ui.status('本次请求已停止前台执行');assert.equal(posts.length,2);assert.equal(store.turn(job).status,'cancelled');
    }
  });
}

async function guideBrowser(t,send,query,{durable=false}={}) {
  const {build}=createRequire(join(CHECKOUT,'package.json'))('esbuild');
  const {chromium}=createRequire(join(CHECKOUT,'packages/desktop/package.json'))('playwright-core');
  const bundle=await build({stdin:{contents:`import React from 'react';import {createRoot} from 'react-dom/client';import {flushSync} from 'react-dom';
    import {ForegroundSendButton} from '@/v4/ConversationComposer';
    import {ConversationQueuePanel} from '@/v4/ConversationQueuePanel';
    import {ZCodeIntlProvider} from '@/i18n/IntlProvider';
    import {TooltipProvider} from '@/components/ui/tooltip';
    import {captureManagedGuide,resolveOppositeFollowupDelivery} from '@/v4/composer/followupModeSettings';
    import {pendingCommandRegistry} from '@/v4/pendingCommandRegistry';
    import {createCommandEnvelope} from '@/v4/commandFactory';
    import {useDraftConfigControl} from '@/v4/composer/useDraftConfigControl';
    import {readV4ComposerDraft,settleManagedGuideDraft} from '@/v4/composer/composerDraftStore';
    import {ServiceProvider} from '@/hooks/useServices';
    import {PlatformProvider} from '@/hooks/usePlatform';
    import {TabStoreProvider} from '@/store/TabStoreProvider';
    const services={zcodeSessionService:{},zcodeAgentService:{onDynamicPluginStartupDegraded:()=>()=>({dispose(){}})},settingService:{get:async()=>({})}};
    const platform={};
    function DraftOwner({snapshot,ws}){
      const id=snapshot.sessionId;
      const draft=useDraftConfigControl({workspacePath:ws,sessionId:id,sessionConfig:snapshot.config,modelSelectionService:null,agentStartupAllowed:false});
      window.claimDraft=(commandId,text)=>{
        const tx=draft.captureComposerSubmissionDraftTransaction({text});
        if(!tx.claim(commandId))throw Error('draft claim failed');
        return tx;
      };
      window.editDraft=(text)=>{
        const current=readV4ComposerDraft(ws,undefined,id);
        if(current?.pendingManagedGuideCommandId)settleManagedGuideDraft(ws,undefined,id,current.pendingManagedGuideCommandId,'edited');
        draft.updateComposerContent({text});
      };
      window.editDraftConfig=(effort)=>{
        const current=readV4ComposerDraft(ws,undefined,id);
        if(!current?.pendingManagedGuideCommandId)throw Error('expected owned draft');
        draft.handleDraftSelectThought(effort);
      };
      return null;
    }
    function TestDraftOwner(props){return <ServiceProvider services={services}><PlatformProvider platform={platform}>
      <TabStoreProvider><DraftOwner {...props}/></TabStoreProvider></PlatformProvider></ServiceProvider>;}
    const root=createRoot(document.querySelector('main'));
    window.show=(snapshot,ws,message)=>flushSync(()=>root.render(<ZCodeIntlProvider initialLocale="en-US"><TooltipProvider>{${durable}?<TestDraftOwner snapshot={snapshot} ws={ws}/>:null}<ConversationQueuePanel queue={snapshot.queue}
      managedReceipts={snapshot.control.queueCommands} managedReceiptsTruncated={snapshot.control.queueCommandsTruncated}/><form onSubmit={async e=>{e.preventDefault();
      const x=captureManagedGuide(snapshot,window.override);const input={text:message,mode:'build',planEnabled:false,
        requestedDelivery:x.requestedDelivery,...(x.managedQueueTarget?{expectedForegroundExecutionId:x.managedQueueTarget,managedQueueCommandVersion:1}:{expectedForegroundExecutionId:x.managedGuideTarget,managedGuideCommandVersion:1}),
        ...(x.managedGuideQueueFallbackVersion===1?{managedGuideQueueFallbackVersion:1}:{}),
        modelSelection:snapshot.config.modelSelection,genUiContext:[],conversationQuotes:[],attachments:[]};
      const envelope=createCommandEnvelope({type:'sendText',sessionId:snapshot.sessionId,payload:input});
      pendingCommandRegistry.record(envelope,{workspace:{workspacePath:ws}});
      const tx=${durable}&&x.managedGuideQueueFallbackVersion===1?window.claimDraft(envelope.commandId,message):undefined;
      try{const ack=await window.deliver(envelope);pendingCommandRegistry.applyAck(envelope,ack)}catch{tx?.restore(true);}
    }}><ForegroundSendButton disabled={false} pending={false} title="Send" onClick={e=>{window.override=e.ctrlKey?
      resolveOppositeFollowupDelivery(snapshot.config.followupMode):undefined}}/></form></TooltipProvider></ZCodeIntlProvider>));
    window.reconcile=(s,ws)=>pendingCommandRegistry.reconcileSession(s,window.readGuide,ws);
    window.reconcileSnapshot=(snapshot,ws)=>pendingCommandRegistry.reconcileSnapshot(snapshot,ws);
    window.fallbackKey=(snapshot,ws)=>pendingCommandRegistry.guideFallbackReadKey(snapshot,ws);
    window.storedDraft=(session,ws)=>readV4ComposerDraft(ws,undefined,session);
    window.entries=s=>pendingCommandRegistry.list(s).map(e=>e.replay);
    window.checkUnconfirmed=(session,ws,text)=>{
      try {pendingCommandRegistry.record(createCommandEnvelope({type:'sendText',sessionId:session,payload:{text}}),{workspace:{workspacePath:ws}});return false;}
      catch(e){return e.message==='sonetto.guide.unknown';}
    };`,
    loader:'tsx',resolveDir:CHECKOUT},absWorkingDir:CHECKOUT,tsconfig:join(CHECKOUT,'packages/ui/tsconfig.json'),
    jsx:'automatic',bundle:true,write:false,minify:true,platform:'browser',format:'iife',alias:{'@':join(CHECKOUT,'packages/ui/src')},
    define:{'process.env.NODE_ENV':'"production"','import.meta.env':'{}'},loader:{'.css':'empty','.svg':'dataurl','.png':'dataurl','.ttf':'empty','.woff2':'empty'},
    plugins:[{name:'vite-url',setup(build){build.onResolve({filter:/\?url$/},args=>({path:args.path,namespace:'asset-url'}));
      build.onLoad({filter:/.*/,namespace:'asset-url'},()=>({contents:'export default "data:application/octet-stream,";'}));}}],logLevel:'silent'});
  const browser=await chromium.launch({executablePath:process.env.SONETTO_TEST_CHROMIUM,args:['--no-sandbox','--disable-background-networking']});
  t.after(()=>browser.close());
  const context=await browser.newContext({offline:true});
  await context.exposeFunction('deliver',send);await context.exposeFunction('readGuide',query);
  await context.route('http://guide.local/**',r=>r.fulfill({contentType:'text/html',body:'<main></main>'}));
  let page, pageError;
  async function reopen(){
    await page?.close();page=await context.newPage();pageError=Promise.withResolvers();
    page.on('pageerror',error=>pageError.resolve(error));
    await page.goto('http://guide.local/');
  }
  const update=(s,message)=>page.evaluate(([s,w,m])=>window.show(s,w,m),[s,workspace,message]);
  return {async open(s,message){await reopen();
    await page.addScriptTag({content:bundle.outputFiles[0].text});await update(s,message);},
    update,
    async reloadWithStorage(s,message,saved){
      await reopen();
      await page.evaluate(saved=>{localStorage.clear();for(const [key,value] of saved)localStorage.setItem(key,value);},saved);
      await page.addScriptTag({content:bundle.outputFiles[0].text});await update(s,message);
    },
    storage:()=>page.evaluate(()=>Object.entries(localStorage)),
    draft:s=>page.evaluate(([s,w])=>window.storedDraft(s,w),[s,workspace]),
    editDraft:text=>page.evaluate(text=>window.editDraft(text),text),
    editDraftConfig:selection=>page.evaluate(selection=>window.editDraftConfig(selection),selection),
    fallbackKey:(s,key)=>page.evaluate(([s,k])=>window.fallbackKey(s,k),[s,key]),
    ready:()=>page.getByRole('button',{name:'Send',exact:true}).waitFor(),
    watch:promise=>Promise.race([promise,pageError.promise.then(error=>{throw error;})]),
    click:(modifiers=[])=>page.getByRole('button',{name:'Send',exact:true}).click({modifiers}),
    panel:async state=>{
      const status=page.locator('[data-managed-queue-state='+state+']');
      await status.first().waitFor();return status.allTextContents();
    },
    queueControls:()=>page.locator('[data-queue-count] button').count(),
    blocksColdPrompt:(s,text)=>page.evaluate(([s,w,t])=>window.checkUnconfirmed(s,w,t),[s,workspace,text]),
    reconcileSnapshot:async (snapshot,key)=>{
      await page.evaluate(([s,k])=>window.reconcileSnapshot(s,k),[snapshot,key]);
      return page.evaluate(s=>window.entries(s),snapshot.sessionId);
    },
    reconcile:async s=>{await page.evaluate(([s,w])=>window.reconcile(s,w),[s,workspace]);return page.evaluate(s=>window.entries(s),s);}};
}

test('managed native guide keeps the original SDK turn and cold receipt after lost delivery',{
  skip:!process.env.SONETTO_TEST_H_CHECKOUT||!process.env.SONETTO_TEST_CHROMIUM,timeout:120000,
},async t=>{
  const {api,request,store,sessions,project,workerToken,pairingToken,auth}=await realProjectFixture(t);
  const posts=[], messages=[];
  let hide=false,drop=true;
  const server=createServer((req,res)=>{
    if(req.url.includes('/guide-commands/') && req.method==='POST'){posts.push(req.url);if(drop){drop=false;res.end=()=>{hide=true;res.destroy()};}}
    if(req.url.includes('/guide-commands/') && req.method==='GET' && hide){res.writeHead(503).end();return;}
    if(req.url.endsWith('/messages') && req.method==='POST') messages.push(req.url);
    return api(req,res);
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>closeStub({server}));
  const origin='http://127.0.0.1:'+server.address().port,owner={authorization:'Bearer '+pairingToken};
  await request(api,'POST','/v1/harness/Vertin/claim',{project,worker:randomUUID(),affinity:'a'.repeat(64)},auth);
  const created=await request(api,'POST','/v1/sessions/'+sessions.Vertin+'/workbench/tasks?project='+encodeURIComponent(project),
    {requestId:randomUUID(),fingerprint:'a'.repeat(64),modelVersion:'1',planEnabled:false},owner);
  assert.equal(created.status,200,JSON.stringify(created));
  const task=created.body.session, sessionId='sess_'+task, original=await request(api,'POST','/v1/sessions/'+task+'/messages',
    {requestId:randomUUID(),message:'Fixture original task'},owner);
  assert.equal(original.status,202,JSON.stringify(original));const job=original.body.id;
  const binding=join(profile,'guide.json'), ws={workspacePath:workspace,workspaceKey:workspace};
  writeFileSync(binding,JSON.stringify({origin,project,session:sessions.Vertin,workspace,model:'fixture-model',pairingToken}));
  let app=startAppServer({SONETTO_FUSED_PROJECT:binding});t.after(()=>app.stop());
  const rpc=async(m,p)=>{const reply=await app.request(m,p);assert.ok(!reply.error,JSON.stringify(reply));return reply.result;};
  const ready=()=>app.waitFor(m=>m.params?.phase==='ready','guide startup');
  const snapshot=async()=>{const sub=await rpc('v4/conversation/subscribe',subscribeParams('conversation/'+sessionId));
    return (await app.waitFor(m=>m.params?.subscriptionId===sub.ack.subscriptionId,'guide snapshot')).params.frame.payload.snapshot;};
  const accepted=Promise.withResolvers(),release=Promise.withResolvers(),first=Promise.withResolvers();
  const msg='Original next step '+randomUUID();
  let corrupt=false,command;const reversed=Promise.withResolvers();
  const ui=await guideBrowser(t,async env=>{
    if(env.payload.requestedDelivery==='queue'){
      const ack=await rpc('v4/command',{...env,workspace:ws});reversed.resolve(ack);return ack;
    }
    command=env;const reply=await app.request('v4/command',{...env,workspace:ws});
    first.resolve(reply);if(reply.error)throw Error('lost receipt');return reply.result;},async p=>{
      const answer=await rpc('v4/commands/query',p);
      if(corrupt && answer.results[0].result?.result?.type==='managedGuide')
        answer.results[0].result.result.foregroundExecutionId=randomUUID();
      return answer;
    });
  const work=workspace,sessionFiles=join(store.dataDir,'sdk-sessions');
  writeFileSync(join(work,'a.txt'),'synthetic original content');
  const wire=[];
  const model=createServer(async(req,res)=>{
    if (req.url==='/blocked') { accepted.resolve(); await release.promise; res.end('B tool complete'); return; }
    if (req.url!=='/v1/chat/completions') { res.writeHead(404).end(); return; }
    wire.push(JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString()));
    res.writeHead(200,{'content-type':'text/event-stream'});
    const emit=(delta,finish_reason=null)=>res.write('data: '+JSON.stringify({id:'real-guide',object:'chat.completion.chunk',
      created:1,model:'deepseek-v4.1-flash',choices:[{index:0,delta,finish_reason}]})+'\n\n');
    if (wire.length===1) {
      const url='http://127.0.0.1:'+model.address().port+'/blocked';
      const commands=[['read_project_lines',{path:'a.txt'}],['run_project_test',{command:'node',
        args:['-e','fetch('+JSON.stringify(url)+').then(r=>r.text()).then(console.log)']}]];
      emit({role:'assistant',tool_calls:commands.map(([name,args],index)=>({index,id:'call_'+index,type:'function',
        function:{name,arguments:JSON.stringify(args)}}))});
      emit({},'tool_calls');
    } else {
      emit({role:'assistant',content:'Finished original SDK turn.'});
      emit({},'stop');
    }
    res.end('data: [DONE]\n\n');
  });
  await new Promise(resolve=>model.listen(0,'127.0.0.1',resolve));
  t.after(()=>{model.closeAllConnections();model.close();});
  await ready();
  const initial=await snapshot();
  const configured=await rpc('v4/command',{...commandEnvelope(randomUUID(),'setFollowupMode',{mode:'guide'}),
    sessionId,workspace:ws,baseRevision:initial.revision,baseLogEpoch:initial.logEpoch});
  assert.equal(configured.status,'accepted',JSON.stringify(configured));
  const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^MUSE_/i.test(key)));
  const running=promisify(execFile)(process.execPath,['harness/chat-worker.mjs','Vertin',work,'--once'],{
    cwd:process.env.SONETTO_TEST_H_CHECKOUT,timeout:60_000,env:{...env,MUSE_HARNESS_PROJECT:project,MUSE_HARNESS_CHAT_URL:origin,
      MUSE_HARNESS_WORKER_TOKEN:workerToken,MUSE_HARNESS_SESSION_ROOT:sessionFiles,
      MUSE_HARNESS_PROFILE:'product',MUSE_LLM_API_KEY:'fixture',MUSE_LLM_MODEL:'deepseek-v4.1-flash',
      MUSE_LLM_BASE_URL:'http://127.0.0.1:'+model.address().port,TMPDIR:store.dataDir},
  });

  void running.catch(()=>{});
  try{
    await Promise.race([accepted.promise,running.then(()=>assert.fail('worker finished before tools blocked'))]);
    const {until}=await import(pathToFileURL(join(process.env.SONETTO_TEST_H_CHECKOUT,'test/helpers.mjs')));
    let snap;await until(async()=>{snap=await snapshot();return snap.control.guideExecutionId===job;},10000);
    assert.equal(snap.inputRouting.mode,'guide');
    for(const [delivery,target] of [['queue',job],['startNow',job],['guide',randomUUID()]]){
      const payload={text:msg,requestedDelivery:delivery,managedGuideCommandVersion:1,expectedForegroundExecutionId:target};
      const ack=await rpc('v4/command',{...commandEnvelope(randomUUID(),'sendText',payload),sessionId,workspace:ws});
      assert.equal(ack.status,'rejected');
    }
    await ui.open(snap,msg);if(snap.control.managedQueueCommandVersion!==1){await ui.click(['Control']);assert.equal((await reversed.promise).status,'rejected');}
    assert.equal(posts.length,0);assert.equal(messages.length,0);await ui.click();const firstReply=await first.promise;
    assert.ok(firstReply.error,JSON.stringify(firstReply));assert.equal(posts.length,1);
    const pending=await snapshot();assert.ok(!pending.rows.window.some(r=>r.sourceCommandId===command.commandId));
    let admitted;await until(async()=>{admitted=await snapshot();return admitted.queue.items.some(i=>i.sourceCommandId===command.commandId && i.delivery.admitted==='guide')},10000);
    assert.equal(wire.length,1);assert.equal(messages.length,0);
    // 开窗和准入已经可证实，解除工具阻塞后再冷开，避免浏览器与 stdio 启动耗尽工具的有效期。
    release.resolve();assert.match((await running).stdout,/"status":"completed"/);
    await app.stop();app=startAppServer({SONETTO_FUSED_PROJECT:binding});await ready();
    await ui.open(admitted,msg);let saved=await ui.reconcile(sessionId);assert.equal(saved[0].state,undefined);
    assert.equal(await ui.blocksColdPrompt(sessionId,msg),true);
    hide=false;corrupt=true;saved=await ui.reconcile(sessionId);assert.equal(saved[0].state,undefined);
    corrupt=false;saved=await ui.reconcile(sessionId);assert.equal(saved[0].state,'consumed');assert.equal(posts.length,1);
    const final=await snapshot(), proof=final.control.guideCommands.find(r=>r.commandId===command.commandId);
    assert.equal(proof.state,'consumed');assert.ok(Number.isSafeInteger(proof.consumedEventSeq));
    const rows=final.rows.window.filter(r=>r.sourceCommandId===command.commandId);
    assert.equal(rows.length,1);assert.equal(rows[0].turnId,job);assert.equal(rows[0].text,msg);assert.equal(rows[0].kind,'userInput');
    assert.equal(final.queue.items.length,0);assert.equal(store.turns(task).length,1);
    assert.deepEqual(wire[1].messages.filter(m=>JSON.stringify(m.content).includes(msg)).map(m=>m.role),['user']);
    assert.deepEqual(wire[1].messages.filter(m=>m.role==='tool').map(m=>m.tool_call_id),['call_0','call_1']);
    const files=readdirSync(sessionFiles,{recursive:true}).filter(f=>f.endsWith('.jsonl'));
    const events=files.flatMap(f=>readFileSync(join(sessionFiles,f),'utf8').trim().split('\n').filter(Boolean).map(line=>JSON.parse(line)));
    assert.equal(events.filter(e=>e.type==='turn/start').length,1);
    assert.equal(events.find(e=>e.type==='user/message' && e.data.id===command.commandId)?.seq,proof.consumedEventSeq);
    assert.equal((await ui.reconcile(sessionId))[0].state,'consumed');
    const changed=await app.request('v4/command',{...command,workspace:ws,payload:{...command.payload,text:'different message'}});
    assert.ok(changed.error);assert.equal(posts.length,1);assert.equal(messages.length,0);
  }finally{release.resolve();await running.catch(()=>{});}
});

test('managed guide snapshot advertises only a paired window and keeps truncated receipts distinct',async t=>{
  const cmd=randomUUID(), old=randomUUID(), receipt={commandId:cmd,sessionId:session,foregroundExecutionId:turn.id,
    message:'next step',admittedAt:123,state:'queued'};
  const options={turns:[{...turn,status:'running'}],capabilities:{managedGuideCommandVersion:1},
    guideState:{guideExecutionId:turn.id,guideCommands:[receipt,{...receipt,sessionId:old,commandId:old}],guideCommandsTruncated:true}};
  const stub=await startStub(options),app=startAppServer({SONETTO_FUSED_PROJECT:writeBinding('guide-contract','http://127.0.0.1:'+stub.server.address().port)});
  t.after(async()=>{await app.stop();await closeStub(stub)});
  await app.waitFor(m=>m.params?.phase==='ready','guide fixture ready');
  const get=async()=>{const sub=await app.request('v4/conversation/subscribe',subscribeParams('conversation/sess_'+session));
    return (await app.waitFor(m=>m.params?.subscriptionId===sub.result.ack.subscriptionId,'guide fixture')).params.frame.payload.snapshot;};
  const first=await get();assert.equal(first.control.guideCommandsTruncated,true);assert.equal(first.control.guideCommands.length,1);
  assert.equal(first.queue.items.length,0);assert.equal(first.inputRouting.mode,'reject');
  const stale=await app.request('v4/command',{...commandEnvelope(randomUUID(),'setFollowupMode',{mode:'guide'}),baseRevision:first.revision+10});
  assert.equal(stale.result.status,'stale');
  const ack=await app.request('v4/command',{...commandEnvelope(randomUUID(),'setFollowupMode',{mode:'guide'}),baseRevision:first.revision});
  assert.equal(ack.result.status,'accepted');
  receipt.state='sent';const sent=await get();assert.equal(sent.queue.items[0].admittedAt,123);assert.equal(sent.inputRouting.mode,'guide');
  options.guideState.guideExecutionId=null;assert.equal((await get()).inputRouting.mode,'reject');
  options.capabilities={};const legacy=await get();assert.equal(legacy.control.managedGuideCommandVersion,undefined);
  assert.deepEqual(legacy.queue.items,[]);assert.equal(legacy.control.guideCommands,undefined);
  const refused=await app.request('v4/command',sendTextEnvelope(randomUUID(),'no queue',{payload:{text:'no queue',requestedDelivery:'queue'}}));
  assert.equal(refused.result.status,'rejected');assert.equal(stub.posts.length,0);
  options.turns=[turn];await get();assert.equal((await app.request('v4/command',sendTextEnvelope(randomUUID(),'ordinary idle input'))).result.status,'accepted');
  assert.equal(stub.posts.length,1);
});

test('managed native FIFO persists default and modified clicks, promotes in order and holds after Stop',{
  skip:!process.env.SONETTO_TEST_H_CHECKOUT||!process.env.SONETTO_TEST_CHROMIUM,timeout:120000,
},async t=>{
  const started=performance.now();
  const mark=stage=>process.stderr.write(`[native FIFO ${Math.round(performance.now()-started)}ms] ${stage}\n`);
  const completed=async run=>{
    const {stdout,stderr}=await run;
    assert.match(stdout,/"status":"completed"/,stderr);
  };
  const {api,request,store,sessions,project,workerToken,pairingToken,auth,handler,config}=await realProjectFixture(t);
  let serve=api;
  const posts=[], messages=[], resumeWrites=[];
  let hiddenReceipt;
  const server=createServer((req,res)=>{
    if(req.url.includes('/queue-commands/') && req.method==='POST'){
      posts.push(req.url);
      if(posts.length===1) res.end=()=>{hiddenReceipt=req.url;res.destroy()};
    }
    if(req.method==='GET' && req.url===hiddenReceipt){res.writeHead(503).end();return;}
    if(req.url.endsWith('/messages') && req.method==='POST') messages.push(req.url);
    if(req.method==='POST' && (req.url.endsWith('/workbench/queue') || req.url.includes('/queue-resume-commands/')))
      resumeWrites.push(req.url);
    return serve(req,res);
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>closeStub({server}));
  const origin='http://127.0.0.1:'+server.address().port,owner={authorization:'Bearer '+pairingToken};
  await request(api,'POST','/v1/harness/Vertin/claim',{project,worker:randomUUID(),affinity:'a'.repeat(64)},auth);
  const created=await request(api,'POST','/v1/sessions/'+sessions.Vertin+'/workbench/tasks?project='+encodeURIComponent(project),
    {requestId:randomUUID(),fingerprint:'a'.repeat(64),modelVersion:'1',planEnabled:false},owner);
  assert.equal(created.status,200,JSON.stringify(created));
  const task=created.body.session, sessionId='sess_'+task, original=await request(api,'POST','/v1/sessions/'+task+'/messages',
    {requestId:randomUUID(),message:'Fixture original task'},owner);
  assert.equal(original.status,202,JSON.stringify(original));const job=original.body.id;
  const binding=join(profile,'fifo.json'), ws={workspacePath:workspace,workspaceKey:workspace};
  writeFileSync(binding,JSON.stringify({origin,project,session:sessions.Vertin,workspace,model:'fixture-model',pairingToken}));
  let app=startAppServer({SONETTO_FUSED_PROJECT:binding});t.after(()=>app.stop());
  const rpc=async(m,p)=>{const reply=await app.request(m,p);assert.ok(!reply.error,JSON.stringify(reply));return reply.result;};
  const ready=()=>app.waitFor(m=>m.params?.phase==='ready','FIFO startup');
  const snapshot=async()=>{
    const {ack}=await rpc('v4/conversation/subscribe',subscribeParams('conversation/'+sessionId));
    try{return (await app.waitFor(m=>m.params?.subscriptionId===ack.subscriptionId,'FIFO snapshot')).params.frame.payload.snapshot;}
    finally{await rpc('v4/conversation/unsubscribe',{subscriptionId:ack.subscriptionId});}
  };
  const wires=[], release=Promise.withResolvers();
  const relay=createServer(async(req,res)=>{
    if (req.url!=='/v1/chat/completions') { res.writeHead(404).end(); return; }
    wires.push(JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString()));
    if (wires.length===1) await release.promise;
    res.writeHead(200,{'content-type':'text/event-stream'});
    const emit=(delta,finish_reason=null)=>res.write('data: '+JSON.stringify({id:'real-queue',object:'chat.completion.chunk',
      created:1,model:'deepseek-v4.1-flash',choices:[{index:0,delta,finish_reason}]})+'\n\n');
    emit({role:'assistant',content:'Fixture SDK result'});
    emit({},'stop');
    res.end('data: [DONE]\n\n');
  });
  await new Promise(resolve=>relay.listen(0,'127.0.0.1',resolve));
  t.after(()=>{relay.closeAllConnections();relay.close();});
  const base=Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^MUSE_/i.test(key)));
  const run=()=>promisify(execFile)(process.execPath,['harness/chat-worker.mjs','Vertin',workspace,'--once'],{
    cwd:process.env.SONETTO_TEST_H_CHECKOUT,timeout:60_000,env:{...base,MUSE_HARNESS_PROJECT:project,MUSE_HARNESS_CHAT_URL:origin,
      MUSE_HARNESS_WORKER_TOKEN:workerToken,MUSE_HARNESS_SESSION_ROOT:join(store.dataDir,'sdk'),
      MUSE_HARNESS_PROFILE:'product',MUSE_LLM_API_KEY:'fixture',MUSE_LLM_MODEL:'deepseek-v4.1-flash',
      MUSE_LLM_BASE_URL:'http://127.0.0.1:'+relay.address().port,TMPDIR:store.dataDir},
  });
  const {until}=await import(pathToFileURL(join(process.env.SONETTO_TEST_H_CHECKOUT,'test/helpers.mjs')));
  const calls=[];let delivered=Promise.withResolvers(),corrupt=false;
  const ui=await guideBrowser(t,async env=>{
    calls.push(env);
    const reply=await app.request('v4/command',{...env,workspace:ws});
    delivered.resolve(reply);if(reply.error)throw Error('lost response');return reply.result;
  },async params=>{
    const response=await rpc('v4/commands/query',params);
    if(corrupt && response.results[0].result?.result)response.results[0].result.result.foregroundExecutionId=randomUUID();
    return response;
  });
  const names=['First queued '+randomUUID(),'Second queued '+randomUUID(),'Held queued '+randomUUID()];
  await ready();await ui.open(await snapshot(),names[0]);
  mark('native runtime and first browser page ready');
  const firstRun=run();void firstRun.catch(()=>{});
  const query=async key=>(await rpc('v4/commands/query',{commands:[key]})).results[0];
  try {
    await until(()=>wires.length===1,15000);
    mark('original SDK model requested');
    let snap=await snapshot();
    assert.equal(snap.control.queueExecutionId,job);
    assert.equal(snap.inputRouting.mode,'enqueue');
    await ui.update(snap,names[0]);await ui.click();assert.ok((await delivered.promise).error);
    mark('first H admission observed with dropped ACK');
    assert.equal(posts.length,1);assert.equal(calls[0].payload.expectedForegroundExecutionId,job);
    assert.equal(calls[0].payload.managedQueueCommandVersion,1);
    snap=await snapshot();
    assert.equal((await rpc('v4/command',{...commandEnvelope(randomUUID(),'setFollowupMode',{mode:'guide'}),sessionId,workspace:ws,baseRevision:snap.revision})).status,'accepted');
    snap=await snapshot();delivered=Promise.withResolvers();await ui.update(snap,names[1]);await ui.click(['Control']);
    assert.equal((await delivered.promise).result.result.state,'queued');
    assert.equal(posts.length,2);assert.equal(store.turns(task).length,1);
    mark('second H admission observed');
    release.resolve();await completed(firstRun);
    mark('original SDK worker completed');
    await app.stop();app=startAppServer({SONETTO_FUSED_PROJECT:binding});await ready();
    snap=await snapshot();await ui.open(snap,names[0]);
    assert.deepEqual(await ui.panel('queued'),['Queued','Queued']);
    mark('cold G and Chromium rendered both persistent waiting items');
    assert.equal(await ui.queueControls(),0);
    assert.deepEqual(snap.queue.items.map(i=>i.sourceCommandId),calls.map(c=>c.commandId));
    const unknown={sessionId,commandId:randomUUID(),managedQueueExecutionId:job};
    const missing=await request(serve,'GET','/v1/sessions/'+task+'/workbench/queue-commands/'+unknown.commandId,undefined,owner);
    assert.equal(missing.status,404);assert.deepEqual(missing.body,{error:'project_queue_command_not_found'});
    assert.deepEqual(await query(unknown),{key:unknown,result:'unknown'});
    const key={...unknown,commandId:calls[0].commandId};
    assert.equal((await query(key)).result.reasonCode,'fault.command.queryUnavailable');
    assert.equal((await ui.reconcileSnapshot(snap,otherWorkspace))[0].state,undefined);
    assert.equal((await ui.reconcile(sessionId))[0].state,undefined);
    assert.equal(await ui.blocksColdPrompt(sessionId,names[0]),true);
    hiddenReceipt=undefined;corrupt=true;assert.equal((await ui.reconcile(sessionId))[0].state,undefined);
    corrupt=false;assert.equal((await ui.reconcile(sessionId))[0].state,'queued');
    assert.equal((await query({...key,managedQueueExecutionId:randomUUID()})).result.reasonCode,'fault.command.queryUnavailable');
    const item={queueItemId:calls[0].commandId};
    await Promise.all([['deleteQueueItem',item],['editQueueItem',{...item,newText:'Changed'}],
      ['reorderQueueItem',{...item,beforeQueueItemId:null}],['sendQueuedNow',item],['setAutoDrain',{autoDrain:true}]].map(async ([type,payload])=>{
      const unsupported=await app.request('v4/command',{...commandEnvelope(randomUUID(),type,payload),workspace:ws,sessionId,
        baseRevision:snap.revision,baseLogEpoch:snap.logEpoch});
      assert.equal(unsupported.error?.code,-32602,type+': '+JSON.stringify(unsupported));
      assert.equal(unsupported.error?.message,'command type is not supported',type);
    }));
    assert.equal((await query(key)).result.result.message,names[0]);
    mark('cold receipt and refusal checks completed');
    const {StateStore}=await import(pathToFileURL(join(process.env.SONETTO_TEST_H_CHECKOUT,'dist/state.js')));
    const fresh=new StateStore(config.dataDir);serve=handler(fresh);t.after(()=>fresh.close());
    for(let i=0;i<2;i++){
      await completed(run());
      mark('SDK worker promoted queue item '+i);
      snap=await snapshot();const receipt=snap.control.queueCommands.find(r=>r.commandId===calls[i].commandId);
      assert.equal(receipt.state,'promoted');assert.notEqual(receipt.turnId,job);
      const row=snap.rows.window.find(r=>r.kind==='userInput' && r.sourceCommandId===receipt.commandId);
      assert.equal(row?.turnId,receipt.turnId);assert.equal(row.text,names[i]);
      await ui.update(snap,names[i]);
      assert.deepEqual(await ui.panel('promoted'),['New turn created from the queue · '+names[i]]);
      assert.equal((await ui.reconcileSnapshot(snap,workspace)).find(r=>r.message===names[i]).state,'promoted');
      assert.ok(JSON.stringify(wires[i+1].messages.at(-1)).includes(names[i]));
      assert.ok(!snap.queue.items.some(r=>r.sourceCommandId===receipt.commandId));
    }
    assert.equal(posts.length,2);assert.equal(messages.length,0);assert.equal(store.turns(task).length,3);
    assert.deepEqual((await ui.reconcile(sessionId)).map(r=>r.state),['promoted','promoted']);
    mark('both promotions rendered and reconciled');
    const manual=await request(serve,'POST','/v1/sessions/'+task+'/messages',{requestId:randomUUID(),message:'Fresh manual job'},owner);
    assert.equal(manual.status,202);
    const claim=await request(serve,'POST','/v1/harness/Vertin/claim',{project,worker:randomUUID(),affinity:'a'.repeat(64)},auth);
    assert.equal(claim.body.job.id,manual.body.id);
    snap=await snapshot();delivered=Promise.withResolvers();await ui.update(snap,names[2]);await ui.click();
    assert.equal((await delivered.promise).result.result.state,'queued');
    const stale=await rpc('v4/command',{...calls[0],commandId:randomUUID(),workspace:ws});
    assert.equal(stale.status,'rejected');assert.equal(posts.length,3);
    const stop=await rpc('v4/command',{...commandEnvelope(randomUUID(),'stop',{
      managedStopCommandVersion:1,expectedForegroundExecutionId:manual.body.id,
    }),workspace:ws,sessionId,baseRevision:snap.revision,baseLogEpoch:snap.logEpoch});
    assert.equal(stop.result.disposition,'stoppedByCommand');
    snap=await snapshot();assert.equal(snap.queue.autoDrain,false);assert.equal(snap.inputRouting.mode,'startNow');
    await ui.update(snap,names[2]);assert.deepEqual(await ui.panel('held'),['Held']);
    assert.equal(await ui.queueControls(),0);
    assert.equal(snap.control.queuePolicy,undefined);
    const unauthorizedResume=await rpc('v4/command',{...commandEnvelope(randomUUID(),'setAutoDrain',{
      autoDrain:true,managedQueueResumeVersion:1,expectedQueueVersion:randomUUID(),
    }),workspace:ws,sessionId,baseRevision:snap.revision,baseLogEpoch:snap.logEpoch});
    assert.equal(unauthorizedResume.status,'rejected');
    assert.deepEqual(resumeWrites,[]);
    assert.equal((await ui.reconcile(sessionId)).find(r=>r.message===names[2]).state,'held');
    assert.equal(posts.length,3);assert.equal(store.turns(task).length,4);
    mark('real stop and held projection verified');
  }finally{release.resolve();await firstRun.catch(()=>{});}
});

test('managed native guide fallback recovers the original draft and promotes one later SDK turn',{
  skip:!process.env.SONETTO_TEST_GUIDE_FALLBACK||!process.env.SONETTO_TEST_H_CHECKOUT||!process.env.SONETTO_TEST_CHROMIUM,
  timeout:120000,
},async t=>{
  const {api,request,store,sessions,project,workerToken,pairingToken,auth,handler,config}=await realProjectFixture(t);
  const started=performance.now();
  const mark=stage=>process.stderr.write(`[native guide fallback ${Math.round(performance.now()-started)}ms] ${stage}\n`);
  const owner={authorization:'Bearer '+pairingToken}, calls=[], posts=[], messagePosts=[], queuePosts=[];
  let serve=api,hiddenReceipt;
  const server=createServer(async(req,res)=>{
    if(req.method==='POST' && req.url.includes('/guide-commands/')) {
      const body=JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString());
      const outcome=await request(serve,'POST',req.url,body,{authorization:req.headers.authorization});
      posts.push({path:req.url,body,outcome});
      if(outcome.status===200){hiddenReceipt=req.url;res.destroy();return;}
      res.writeHead(outcome.status,{'content-type':'application/json'}).end(JSON.stringify(outcome.body));return;
    }
    if(req.method==='GET' && req.url===hiddenReceipt){res.writeHead(503).end();return;}
    if(req.method==='POST' && req.url.includes('/queue-commands/')) queuePosts.push(req.url);
    if(req.method==='POST' && req.url.endsWith('/messages')) messagePosts.push(req.url);
    return serve(req,res);
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>closeStub({server}));
  const origin='http://127.0.0.1:'+server.address().port;
  await request(api,'POST','/v1/harness/Vertin/claim',{project,worker:randomUUID(),affinity:'a'.repeat(64)},auth);
  const created=await request(api,'POST','/v1/sessions/'+sessions.Vertin+'/workbench/tasks?project='+encodeURIComponent(project),
    {requestId:randomUUID(),fingerprint:'a'.repeat(64),modelVersion:'1',planEnabled:false},owner);
  assert.equal(created.status,200,JSON.stringify(created));
  const task=created.body.session,sessionId='sess_'+task,root='/v1/sessions/'+task;
  const catalog=await request(api,'GET','/v1/models',undefined,owner);
  const model=catalog.body.data.find(row=>row.default && row.reasoning_levels.includes('high') && row.reasoning_levels.includes('low'));
  assert.ok(model);
  const configured=await request(api,'POST',root+'/workbench/model',{expectedVersion:'1',
    choice:{provider:model.provider,model:model.id,level:'high'}},owner);
  assert.equal(configured.status,200,JSON.stringify(configured));
  const send=await request(api,'POST',root+'/messages',{requestId:randomUUID(),message:'Original SDK text-only task'},owner);
  assert.equal(send.status,202,JSON.stringify(send));const job=send.body.id;
  const binding=join(profile,'guide-fallback.json'),ws={workspacePath:workspace,workspaceKey:workspace};
  writeFileSync(binding,JSON.stringify({origin,project,session:sessions.Vertin,workspace,model:'fixture-model',pairingToken}));
  let app=startAppServer({SONETTO_FUSED_PROJECT:binding});t.after(()=>app.stop());
  const rpc=async(m,p)=>{const reply=await app.request(m,p);assert.ok(!reply.error,JSON.stringify(reply));return reply.result;};
  const ready=()=>app.waitFor(m=>m.params?.phase==='ready','fallback startup');
  const snapshot=async()=>{
    const {ack}=await rpc('v4/conversation/subscribe',subscribeParams('conversation/'+sessionId));
    try{return (await app.waitFor(m=>m.params?.subscriptionId===ack.subscriptionId,'fallback snapshot')).params.frame.payload.snapshot;}
    finally{await rpc('v4/conversation/unsubscribe',{subscriptionId:ack.subscriptionId});}
  };
  const {until}=await import(pathToFileURL(join(process.env.SONETTO_TEST_H_CHECKOUT,'test/helpers.mjs')));
  const wires=[], release=Promise.withResolvers();
  const relay=createServer(async(req,res)=>{
    if (req.url!=='/v1/chat/completions') { res.writeHead(404).end(); return; }
    wires.push(JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString()));
    if(wires.length===1)await release.promise;
    res.writeHead(200,{'content-type':'text/event-stream'});
    function emit(delta,finish_reason=null){
      res.write('data: '+JSON.stringify({id:'guide-fallback',object:'chat.completion.chunk',created:1,
        model:'deepseek-v4.1-flash',choices:[{index:0,delta,finish_reason}]})+'\n\n');
    }
    emit({role:'assistant',content:'SDK normal completion'});emit({},'stop');res.end('data: [DONE]\n\n');
  });
  await new Promise(resolve=>relay.listen(0,'127.0.0.1',resolve));t.after(()=>{relay.closeAllConnections();relay.close();});
  const sdk=join(store.dataDir,'fallback-sdk');
  const base=Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^MUSE_/i.test(key)));
  const run=()=>promisify(execFile)(process.execPath,['harness/chat-worker.mjs','Vertin',workspace,'--once'],{
    cwd:process.env.SONETTO_TEST_H_CHECKOUT,timeout:60_000,env:{...base,MUSE_HARNESS_PROJECT:project,MUSE_HARNESS_CHAT_URL:origin,
      MUSE_HARNESS_WORKER_TOKEN:workerToken,MUSE_HARNESS_SESSION_ROOT:sdk,MUSE_HARNESS_PROFILE:'product',MUSE_LLM_API_KEY:'fixture',
      MUSE_LLM_MODEL:'deepseek-v4.1-flash',MUSE_LLM_BASE_URL:'http://127.0.0.1:'+relay.address().port,TMPDIR:store.dataDir},
  });
  const complete=async worker=>{const {stdout,stderr}=await worker;assert.match(stdout,/"status":"completed"/,stderr);};
  const text='Original guided draft '+randomUUID(), lost=Promise.withResolvers();
  let corrupt=false;
  const query=async params=>rpc('v4/commands/query',params);
  const ui=await guideBrowser(t,async command=>{
    calls.push(command);
    const result=await app.request('v4/command',{...command,workspace:ws});
    lost.resolve(result);
    if(result.error)throw Error('receipt lost');
    return result.result;
  },async params=>{
    assert.ok(params.commands.every(key=>key.managedGuideExecutionId===job && !key.managedQueueExecutionId));
    const result=await query(params);
    if(corrupt && result.results[0].result?.result)result.results[0].result.result.foregroundExecutionId=randomUUID();
    return result;
  },{durable:true});
  await ready();await ui.open(await snapshot(),text);await ui.watch(ui.ready());mark('native initial page ready');
  const firstRun=run();void firstRun.catch(()=>{});
  try {
    await until(()=>wires.length===1,15000);
    let snap;
    await until(async()=>{snap=await snapshot();return snap.control.guideExecutionId===job;},10000);
    assert.equal(snap.control.managedGuideQueueFallbackVersion,1);
    assert.equal((await rpc('v4/command',{...commandEnvelope(randomUUID(),'setFollowupMode',{mode:'guide'}),sessionId,workspace:ws,baseRevision:snap.revision})).status,'accepted');
    snap=await snapshot();await ui.update(snap,text);mark('matched guide window in the native page');await ui.watch(ui.click());
    assert.ok((await ui.watch(lost.promise)).error);
    mark('initial native guide POST completed with hidden receipt');
    const id=calls[0].commandId,path=root+'/workbench/guide-commands/'+id;
    assert.equal(calls[0].payload.managedGuideQueueFallbackVersion,1);
    assert.deepEqual(posts.map(({path,body})=>({path,body})),[{path,body:{expectedForegroundExecutionId:job,message:text,allowQueueFallback:true}}]);
    assert.equal(posts[0].outcome.status,200,JSON.stringify(posts[0].outcome));
    await until(async()=>((await request(serve,'GET',path,undefined,owner)).body.state==='admitted'),10000);
    const oldFrame=await snapshot();
    assert.equal(oldFrame.control.guideCommands.find(r=>r.commandId===id)?.state,'admitted');
    const before=await request(serve,'GET',root+'/workbench?history=1',undefined,owner);
    assert.equal(before.status,200);
    const cursor=root+'/workbench?history=1&beforeTurn='+(before.body.turns[0].position+1)+'&historyRevision=';
    assert.equal((await request(serve,'GET',cursor+before.body.history.revision,undefined,owner)).body.guideCommands[0].commandId,id);
    assert.equal(store.turns(task).length,1);release.resolve();await complete(firstRun);mark('original SDK completed before any guide dispatch');
    assert.ok(!JSON.stringify(wires[0]).includes(text));
    assert.ok(store.db.prepare('SELECT notDispatchedSeq FROM harness_guide_queue_admissions WHERE commandId=?').get(id).notDispatchedSeq>0);
    const oldPage=await request(serve,'GET',cursor+before.body.history.revision,undefined,owner);
    assert.deepEqual(oldPage,{status:409,body:{error:'history_changed'}});
    const {StateStore}=await import(pathToFileURL(join(process.env.SONETTO_TEST_H_CHECKOUT,'dist/state.js')));
    const fresh=new StateStore(config.dataDir);serve=handler(fresh);t.after(()=>fresh.close());
    const after=await request(serve,'GET',root+'/workbench?history=1',undefined,owner);
    assert.deepEqual((await request(serve,'GET',cursor+after.body.history.revision,undefined,owner)).body.guideCommands,[]);
    const direct=await request(serve,'GET',root+'/workbench/queue-commands/'+id,undefined,owner);
    assert.equal(direct.body.delivery,undefined);assert.equal(direct.body.state,'queued');
    assert.deepEqual((await request(serve,'GET',path,undefined,owner)).body,{delivery:'queue',...direct.body});
    await until(async()=> (await ui.draft(sessionId))?.pendingManagedGuideCommandId===id,3000);
    const pendingStorage=await ui.storage();
    await app.stop();app=startAppServer({SONETTO_FUSED_PROJECT:binding});await ready();
    snap=await snapshot();assert.notEqual(oldFrame.logEpoch,snap.logEpoch);await ui.open(snap,text);
    assert.deepEqual(await ui.panel('queued'),['Queued']);assert.equal(await ui.queueControls(),0);
    assert.equal(snap.control.guideCommands.find(r=>r.commandId===id),undefined);
    assert.equal(await ui.fallbackKey({...snap,control:{...snap.control,queueCommandsTruncated:true}},workspace),id+':queued');
    assert.equal(await ui.fallbackKey(snap,otherWorkspace),'');
    assert.equal((await ui.reconcileSnapshot(snap,workspace))[0].queueState,undefined);
    assert.equal((await ui.reconcile(sessionId))[0].queueState,undefined);
    assert.equal((await ui.draft(sessionId)).pendingManagedGuideCommandId,id);
    assert.equal(await ui.blocksColdPrompt(sessionId,text),true);
    hiddenReceipt=undefined;corrupt=true;assert.equal((await ui.reconcile(sessionId))[0].queueState,undefined);
    assert.equal(snap.config.modelSelection.modelId,model.id);
    assert.ok(snap.config.thoughtLevels.includes('low'));
    const laterSelection={...snap.config.modelSelection,options:{reasoningLevel:'low'}};
    await ui.editDraftConfig('low');
    await until(async()=> (await ui.draft(sessionId))?.modelSelection?.options.reasoningLevel==='low',3000);
    corrupt=false;assert.equal((await ui.reconcile(sessionId))[0].queueState,'queued');
    const settledDraft=await ui.draft(sessionId);
    assert.equal(settledDraft.text,'');assert.equal(settledDraft.pendingManagedGuideCommandId,undefined);
    assert.deepEqual(settledDraft.modelSelection,laterSelection);
    assert.equal((await ui.reconcileSnapshot(oldFrame,workspace))[0].queueState,'queued');
    await ui.open(snap,text);
    const coldSettled=await ui.draft(sessionId);
    assert.equal(coldSettled.text,'');assert.deepEqual(coldSettled.modelSelection,laterSelection);
    await ui.reloadWithStorage(snap,text,pendingStorage);
    await ui.editDraft('Later edit');await ui.editDraft(text);
    await until(async()=>{const draft=await ui.draft(sessionId);return draft?.text===text && !draft.pendingManagedGuideCommandId;},3000);
    assert.equal((await ui.reconcile(sessionId))[0].queueState,'queued');
    assert.equal((await ui.draft(sessionId)).text,text);mark('cold exact draft settled and same-text later edit preserved');
    await complete(run());const final=await snapshot();await ui.update(final,text);
    const promoted=final.control.queueCommands.find(r=>r.commandId===id);
    assert.equal(promoted.state,'promoted');assert.notEqual(promoted.turnId,job);
    assert.deepEqual(await ui.panel('promoted'),['New turn created from the queue · '+text]);
    const rows=final.rows.window.filter(row=>row.kind==='userInput' && row.sourceCommandId===id);
    assert.deepEqual(rows.map(row=>[row.turnId,row.origin,row.text]),[[promoted.turnId,'realUser',text]]);
    assert.deepEqual(final.control.guideCommands,[]);
    assert.ok(JSON.stringify(wires[1].messages.at(-1)).includes(text));
    assert.equal(wires.length,2);assert.equal(store.turns(task).length,2);
    assert.equal((await ui.reconcile(sessionId))[0].queueState,'promoted');
    assert.equal((await ui.reconcileSnapshot(oldFrame,workspace))[0].queueState,'promoted');
    assert.equal(posts.length,1);assert.equal(queuePosts.length,0);assert.equal(messagePosts.length,0);mark('one original ID and one new SDK turn verified');
  }finally{release.resolve();await firstRun.catch(()=>{});}
});
for(const withDelete of [false,true]) test(withDelete
  ? 'managed native Delete removes only the selected original queued and held rows'
  : 'managed native Continue arms the proven original FIFO once and recovers its original receipt',{
  skip:!process.env[withDelete?'SONETTO_TEST_QUEUE_DELETE':'SONETTO_TEST_QUEUE_RESUME'] || !process.env.SONETTO_TEST_H_CHECKOUT || !process.env.SONETTO_TEST_CHROMIUM,
  timeout:120000,
},async t=>{
  const started=performance.now();
  const mark=stage=>process.stderr.write('[native queue '+(withDelete?'Delete':'Continue')+' '+Math.round(performance.now()-started)+'ms] '+stage+'\n');
  const {api,request,store,sessions,project,workerToken,pairingToken,auth,handler,config}=await realProjectFixture(t);
  const owner={authorization:'Bearer '+pairingToken},ws={workspacePath:workspace,workspaceKey:workspace};
  const posts=[],reads=[],legacyWrites=[],deletePosts=[],deleteReads=[];
  let serve=api,blockedProof,hiddenReceipt,hiddenDeleteReceipt,hiddenAdmission,dropDelete=false;
  const server=createServer(async(req,res)=>{
    if(req.method==='GET' && req.url===hiddenAdmission){res.writeHead(503).end();return;}
    if(req.method==='POST' && req.url===blockedProof?.path){
      blockedProof.arrived.resolve();
      await blockedProof.wait.promise;
    }
    if(req.url.includes('/queue-resume-commands/')){
      if(req.method==='GET'){
        reads.push(req.url);
        if(req.url===hiddenReceipt){res.writeHead(503).end();return;}
      }else if(req.method==='POST'){
        const body=JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString());
        const result=await request(serve,'POST',req.url,body,{authorization:req.headers.authorization});
        posts.push({path:req.url,body,result});
        if(result.status===200){hiddenReceipt=req.url;res.destroy();return;}
        res.writeHead(result.status,{'content-type':'application/json'}).end(JSON.stringify(result.body));return;
      }
    }
    if(req.url.includes('/queue-delete-commands/')){
      if(req.method==='GET'){
        deleteReads.push({path:req.url,observation:req.headers['x-sonetto-queue-delete-observation']});
        if(req.url===hiddenDeleteReceipt){res.writeHead(503).end();return;}
      }else if(req.method==='POST'){
        const body=JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString());
        const result=await request(serve,'POST',req.url,body,{authorization:req.headers.authorization});
        deletePosts.push({path:req.url,body,result});
        if(dropDelete && result.status===200){hiddenDeleteReceipt=req.url;res.destroy();return;}
        res.writeHead(result.status,{'content-type':'application/json'}).end(JSON.stringify(result.body));return;
      }
    }
    if(req.method==='POST' && (req.url.endsWith('/workbench/queue') || req.url.endsWith('/messages')))legacyWrites.push(req.url);
    return serve(req,res);
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>closeStub({server}));
  const origin='http://127.0.0.1:'+server.address().port;
  await request(api,'POST','/v1/harness/Vertin/claim',{project,worker:randomUUID(),affinity:'a'.repeat(64)},auth);
  const created=await request(api,'POST','/v1/sessions/'+sessions.Vertin+'/workbench/tasks?project='+encodeURIComponent(project),
    {requestId:randomUUID(),fingerprint:'a'.repeat(64),modelVersion:'1',planEnabled:false},owner);
  assert.equal(created.status,200,JSON.stringify(created));
  const task=created.body.session,sessionId='sess_'+task,root='/v1/sessions/'+task;
  const first=await request(api,'POST',root+'/messages',{requestId:randomUUID(),message:'Original stopped Continue fixture'},owner);
  assert.equal(first.status,202,JSON.stringify(first));
  const job=first.body.id,binding=join(profile,'queue-resume.json');
  writeFileSync(binding,JSON.stringify({origin,project,session:sessions.Vertin,workspace,model:'fixture-model',pairingToken}));
  let app=startAppServer({SONETTO_FUSED_PROJECT:binding});t.after(()=>app.stop());
  const rpc=async(method,params)=>{
    const reply=await app.request(method,params);
    assert.ok(!reply.error,JSON.stringify(reply));
    return reply.result;
  };
  const ready=()=>app.waitFor(m=>m.params?.phase==='ready','queue resume startup');
  const snapshot=async()=>{
    const {ack}=await rpc('v4/conversation/subscribe',subscribeParams('conversation/'+sessionId));
    try{return (await app.waitFor(m=>m.params?.subscriptionId===ack.subscriptionId,'queue resume snapshot')).params.frame.payload.snapshot;}
    finally{await rpc('v4/conversation/unsubscribe',{subscriptionId:ack.subscriptionId});}
  };
  const action=(snap,expectedQueueVersion,commandId=randomUUID(),extra={})=>({
    ...commandEnvelope(commandId,'setAutoDrain',{autoDrain:true,managedQueueResumeVersion:1,expectedQueueVersion}),
    workspace:ws,sessionId,baseRevision:snap.revision,baseLogEpoch:snap.logEpoch,...extra,
  });
  const calls=[],queryCalls=[],deleteReplies=[];
  const delivered=Promise.withResolvers();
  let corrupt=false,corruptDelete=false;
  const {openQueueResumeBrowser}=await import('./test-support/queue-resume-browser.mjs');
  const ui=await openQueueResumeBrowser(t,CHECKOUT,workspace,async(command,location)=>{
    assert.equal(location,workspace);
    const r=await app.request('v4/command',{...command,workspace:ws});
    if(command.type==='deleteQueueItem')deleteReplies.push({command,reply:r});
    else {calls.push(command);delivered.resolve(r);}
    if(r.error)throw Error('resume reply unavailable');
    return r.result;
  },async params=>{
    queryCalls.push(params.commands);
    const r=await rpc('v4/commands/query',params);
    if(corrupt)for(const item of r.results) if(item.result?.result?.type==='managedQueueResume')
      item.result.result.queueVersion=item.key.managedQueueResumeExpectedVersion;
    if(corruptDelete)for(const item of r.results) if(item.result?.result?.type==='managedQueueDelete')
      item.result.result.queueItemId=randomUUID();
    return r;
  },withDelete);
  await ready();await ui.open(await snapshot());assert.equal(await ui.count(),0);
  const wires=[];
  const relay=createServer(async(req,res)=>{
    if(req.url!=='/v1/chat/completions'){res.writeHead(404).end();return;}
    wires.push(JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString()));
    if(wires.length===1)return;
    res.writeHead(200,{'content-type':'text/event-stream'});
    const emit=(delta,finish_reason=null)=>res.write('data: '+JSON.stringify({id:'native-queue-resume',object:'chat.completion.chunk',
      created:1,model:'deepseek-v4.1-flash',choices:[{index:0,delta,finish_reason}]})+'\n\n');
    emit({role:'assistant',content:'Original FIFO item completed'});emit({},'stop');res.end('data: [DONE]\n\n');
  });
  await new Promise(resolve=>relay.listen(0,'127.0.0.1',resolve));t.after(()=>closeStub({server:relay}));
  const h=process.env.SONETTO_TEST_H_CHECKOUT;
  const base=Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^MUSE_|^DEEPSEEK_API_KEY$/i.test(key)));
  const run=()=>promisify(execFile)(process.execPath,['harness/chat-worker.mjs','Vertin',workspace,'--once'],{
    cwd:h,timeout:40000,env:{...base,MUSE_HARNESS_PROJECT:project,MUSE_HARNESS_CHAT_URL:origin,
      MUSE_HARNESS_WORKER_TOKEN:workerToken,MUSE_HARNESS_SESSION_ROOT:join(store.dataDir,'queue-resume-sdk'),
      MUSE_HARNESS_PROFILE:'product',MUSE_LLM_API_KEY:'fixture',MUSE_LLM_MODEL:'deepseek-v4.1-flash',
      MUSE_LLM_BASE_URL:'http://127.0.0.1:'+relay.address().port,TMPDIR:store.dataDir},
  });
  const {until}=await import(pathToFileURL(join(h,'test/helpers.mjs')));
  const original=run();void original.catch(()=>{});
  await until(()=>wires.length===1,15000);
  const texts=withDelete
    ? ['Original queued alpha','Discard this ordinary queued item','Discard this held item','Original queued beta']
    : ['Original queued alpha','Original queued beta'];
  const waiting=texts.map(()=>randomUUID());
  for(const [index,id] of waiting.entries()){
    const command={...sendTextEnvelope(id,texts[index]),workspace:ws,sessionId,
      payload:{text:texts[index],requestedDelivery:'queue',managedQueueCommandVersion:1,expectedForegroundExecutionId:job}};
    if(withDelete && index===2)await ui.recordAdmission(command);
    const ack=await rpc('v4/command',command);
    assert.equal(ack.result?.state,'queued');
  }
  if(withDelete){
    const id=waiting[1], queued=await snapshot();
    assert.equal(queued.control.managedQueueDeleteVersion,1);
    assert.equal(queued.control.queueDelete.items.length,4);
    assert.equal(await ui.writeDraft(sessionId,{text:'A later unsent draft',modelSelection:{providerId:'project-gateway',
      modelId:'fixture-model',options:{reasoningLevel:'medium'}}}),true);
    await ui.update(queued,{live:false});assert.equal(await ui.deleteCount(id),0);
    await ui.update(queued);assert.equal(await ui.deleteCount(id),1);
    await ui.deleteClick(id);await until(()=>deleteReplies.length===1,8000);
    assert.equal(deleteReplies[0].reply.result?.result?.disposition,'deleted',JSON.stringify(deleteReplies[0].reply));
    assert.equal(deletePosts.length,1);assert.equal(deletePosts[0].body.expectedPausedBatchVersion,null);
    const current=await snapshot();
    assert.deepEqual(current.queue.items.map(item=>item.queueItemId),[waiting[0],waiting[2],waiting[3]]);
    assert.equal(store.turns(task).length,1);assert.equal(wires.length,1);
    mark('ordinary trash click removed one row while the original SDK request remained active');
  }
  const prior=await snapshot(),hold=Promise.withResolvers();
  const fence={path:'/v1/harness/Vertin/'+job+'/exit-receipt',arrived:Promise.withResolvers(),wait:hold};
  blockedProof=fence;
  let early;
  try {
    const stop=await rpc('v4/command',{...commandEnvelope(randomUUID(),'stop',{
      managedStopCommandVersion:1,expectedForegroundExecutionId:job,
    }),workspace:ws,sessionId,baseRevision:prior.revision,baseLogEpoch:prior.logEpoch});
    assert.equal(stop.result?.disposition,'stoppedByCommand');
    early=await snapshot();
    assert.equal(early.control.queuePolicy?.canResume,false);
    await ui.update(early);assert.equal(await ui.count(),0);assert.equal(await ui.itemCount(),withDelete?'3':'2');
    assert.equal((await rpc('v4/command',action(early,early.control.queuePolicy.queueVersion))).status,'rejected');
    await Promise.race([fence.arrived.promise,original.then(()=>assert.fail('original worker finished before proving exit'))]);
    assert.equal(posts.length,0);
  }finally{blockedProof=undefined;hold.resolve();}
  await assert.rejects(original,error=>error.code===1 && /Project chat returned HTTP 409/.test(error.stderr) &&
    !error.stderr.includes('Unable to confirm the original queue worker exit:'));
  const proven=await snapshot();
  let expected=proven.control.queuePolicy?.queueVersion;
  assert.equal(proven.control.queuePolicy?.canResume,true);
  assert.notEqual(expected,early.control.queuePolicy.queueVersion);
  assert.equal((await rpc('v4/command',action(early,early.control.queuePolicy.queueVersion))).status,'stale');
  for(const invalid of [
    action(proven,expected,randomUUID(),{baseLogEpoch:randomUUID()}),
    action(proven,randomUUID()),
    action(proven,expected,randomUUID(),{workspace:{workspacePath:workspace,workspaceKey:otherWorkspace}}),
    action(proven,expected,randomUUID(),{payload:{autoDrain:false,managedQueueResumeVersion:1,expectedQueueVersion:expected}}),
  ]){
    const r=await app.request('v4/command',invalid);
    assert.ok(r.error?.code===-32602 || r.result?.status==='stale',JSON.stringify(r));
  }
  const generation=randomUUID();
  store.db.prepare('INSERT INTO harness_worker_generations VALUES(?,?)').run('Vertin',generation);
  const revoked=await snapshot();
  await ui.update(revoked);assert.equal(await ui.count(),0);
  assert.equal((await rpc('v4/command',action(proven,expected))).status,'rejected');
  store.db.prepare('DELETE FROM harness_worker_generations WHERE assistant=?').run('Vertin');
  let permitted=await snapshot();
  assert.equal(permitted.control.queuePolicy?.queueVersion,expected);
  const {StateStore}=await import(pathToFileURL(join(h,'dist/state.js')));
  if(!withDelete && permitted.control.managedQueueDeleteVersion===undefined){
    assert.equal(permitted.control.queueDelete,undefined);
    await ui.update(permitted);assert.equal(await ui.deleteCount(waiting[0]),0);
    const unsupported={...commandEnvelope(randomUUID(),'deleteQueueItem',{
      managedQueueDeleteVersion:1,queueItemId:waiting[0],expectedQueueVersion:'a'.repeat(64),
      expectedItemVersion:'b'.repeat(64),expectedPausedBatchVersion:expected,observation:'unobserved',
    }),workspace:ws,sessionId,baseRevision:permitted.revision,baseLogEpoch:permitted.logEpoch};
    assert.equal((await rpc('v4/command',unsupported)).status,'rejected');
    assert.equal(deletePosts.length,0);assert.equal(deleteReads.length,0);
  }
  if(withDelete){
    const id=waiting[2], observed=permitted.control.queueDelete.items.find(item=>item.queueItemId===id);
    const payload={managedQueueDeleteVersion:1,queueItemId:id,expectedQueueVersion:permitted.control.queueDelete.queueVersion,
      expectedItemVersion:observed.itemVersion,expectedPausedBatchVersion:observed.pausedBatchVersion,observation:observed.observation};
    const raw={...commandEnvelope(randomUUID(),'deleteQueueItem',payload),workspace:ws,sessionId,
      baseRevision:permitted.revision,baseLogEpoch:permitted.logEpoch};
    assert.equal((await rpc('v4/command',{...raw,baseLogEpoch:randomUUID()})).status,'stale');
    assert.equal((await app.request('v4/command',{...raw,workspace:{workspacePath:workspace,workspaceKey:otherWorkspace}})).error?.code,-32602);
    assert.equal((await app.request('v4/command',{...raw,payload:{queueItemId:id}})).error?.code,-32602);
    await ui.update(permitted,{owner:otherWorkspace});assert.equal(await ui.deleteCount(id),0);
    await ui.update(permitted);dropDelete=true;
    const removedPath=root+'/workbench/queue-commands/'+id;
    hiddenAdmission=removedPath+'?view=queue-delete-v1';
    const attempts=()=>store.db.prepare("SELECT job,lease,launchNonce,generation,exited FROM harness_queue_stop_attempts WHERE job=?").get(job);
    const attemptsBefore=attempts();
    await ui.deleteClick(id);await until(()=>deleteReplies.length===2,15000);
    const lost=deleteReplies[1];assert.equal(lost.reply.error?.code,-32603);
    assert.equal((await app.request('v4/command',{...lost.command,workspace:ws})).error?.code,-32603);
    assert.equal(deletePosts.length,2);
    const {managedQueueDeleteVersion,...intent}=lost.command.payload;
    const key={sessionId,commandId:lost.command.commandId,managedQueueDelete:intent};
    const deletePath=root+'/workbench/queue-delete-commands/'+key.commandId;
    assert.equal(deletePosts[1].path,deletePath);
    assert.deepEqual(deletePosts[1].body,{version:1,...intent});
    assert.equal(deletePosts[1].result.body.disposition,'deleted');
    assert.equal(await ui.deleteDisabled(id),true);
    mark('held row stays blocked while both authoritative reads are unavailable');
    assert.deepEqual(attempts(),attemptsBefore);
    assert.equal(posts.length,0);assert.equal(store.turns(task).length,1);assert.equal(wires.length,1);
    const saved={snapshot:permitted,version:expected};
    await app.stop();
    const reopened=new StateStore(config.dataDir);serve=handler(reopened);t.after(()=>reopened.close());
    app=startAppServer({SONETTO_FUSED_PROJECT:binding});await ready();
    permitted=await snapshot();expected=permitted.control.queuePolicy.queueVersion;
    assert.notEqual(expected,saved.version);assert.equal(permitted.control.queuePolicy.canResume,true);
    assert.deepEqual(permitted.queue.items.map(item=>[item.queueItemId,item.managedQueueState]),[[waiting[0],'held'],[waiting[3],'held']]);
    await ui.open(permitted,{owner:otherWorkspace});await ui.reconcile();
    const beforeRead=deleteReads.length;
    await ui.update(permitted);await ui.reconcile();
    assert.equal((await ui.entries()).find(item=>item.commandId===key.commandId).deleted,undefined);
    hiddenDeleteReceipt=undefined;corruptDelete=true;await ui.reconcile();
    assert.equal((await ui.entries()).find(item=>item.commandId===key.commandId).deleted,undefined);
    corruptDelete=false;hiddenAdmission=undefined;await ui.reconcile();
    assert.equal((await ui.entries()).find(item=>item.commandId===key.commandId).deleted,true);
    assert.equal((await ui.entries()).find(item=>item.commandId===id).removed,true);
    const draft=await ui.readDraft(sessionId);
    assert.equal(draft.text,'A later unsent draft');assert.equal(draft.modelSelection.options.reasoningLevel,'medium');
    assert.ok(deleteReads.slice(beforeRead).some(read=>read.path===deletePath&&read.observation===intent.observation));
    await ui.update(saved.snapshot);assert.equal(await ui.deleteCount(id),0);
    assert.equal(await ui.itemCount(),'2');
    assert.equal((await request(serve,'GET',removedPath,undefined,owner)).status,410);
    assert.equal((await request(serve,'POST',removedPath,{expectedForegroundExecutionId:job,message:texts[2]},owner)).status,410);
    assert.equal((await request(serve,'POST',removedPath,{expectedForegroundExecutionId:job,message:'rewritten'},owner)).status,409);
    const oldKey={sessionId,commandId:id,managedQueueExecutionId:job};
    assert.equal((await rpc('v4/commands/query',{commands:[oldKey]})).results[0].result.result.type,'managedQueueRemoved');
    assert.equal((await app.request('v4/commands/query',{commands:[{...key,managedQueueExecutionId:job}]})).error?.code,-32602);
    assert.equal((await rpc('v4/command',action(permitted,saved.version))).status,'stale');
    assert.equal(deletePosts.length,2);assert.equal(posts.length,0);assert.equal(deleteReplies.length,2);
    waiting.splice(1,2);texts.splice(1,2);queryCalls.length=0;
    mark('cold browser recovered the original held deletion before any second mutation');
  }
  await ui.update(permitted,{live:false});assert.equal(await ui.count(),0);
  await ui.update(permitted);assert.equal(await ui.count(),1);assert.equal(await ui.disabled(),false);
  assert.equal(posts.length,0);assert.equal(store.turns(task).length,1);
  mark('real source worker exited and only its proven scope offers Continue');
  await ui.click();
  assert.equal((await delivered.promise).error?.code,-32603);
  const id=calls[0].commandId,path=root+'/workbench/queue-resume-commands/'+id;
  assert.deepEqual(posts.map(({path,body})=>({path,body})),[{path,body:{expectedQueueVersion:expected,autoDrain:true}}]);
  assert.equal(posts[0].result.status,200,JSON.stringify(posts[0].result));
  const armed=posts[0].result.body;
  assert.equal(armed.disposition,'armed');assert.notEqual(armed.queueVersion,expected);
  assert.equal(await ui.disabled(),true);
  assert.equal(store.turns(task).length,1);
  assert.equal(store.turn(job).status,'cancelled');
  assert.equal(store.db.prepare("SELECT 1 FROM harness_activity WHERE job=? AND kind='final'").get(job),undefined);
  const key={sessionId,commandId:id,managedQueueResumeExpectedVersion:expected};
  const fresh=new StateStore(config.dataDir);serve=handler(fresh);t.after(()=>fresh.close());
  await app.stop();app=startAppServer({SONETTO_FUSED_PROJECT:binding});await ready();
  const cold=await snapshot();
  assert.notEqual(cold.logEpoch,permitted.logEpoch);
  assert.equal(cold.control.queuePolicy,undefined);
  assert.equal(cold.queue.autoDrain,true);
  assert.deepEqual(cold.queue.items.map(item=>item.sourceCommandId),waiting);
  await ui.open(cold,{owner:otherWorkspace});await ui.reconcile();
  assert.equal(queryCalls.length,0);
  await ui.update(cold);
  await ui.reconcile();
  assert.deepEqual(queryCalls.flat(),[key]);
  assert.equal((await ui.entries()).find(item=>item.kind==='queueResumeReceipt').armedVersion,undefined);
  hiddenReceipt=undefined;corrupt=true;
  await ui.reconcile();assert.equal((await ui.entries()).find(item=>item.kind==='queueResumeReceipt').armedVersion,undefined);
  corrupt=false;
  await ui.reconcile();assert.equal((await ui.entries()).find(item=>item.kind==='queueResumeReceipt').armedVersion,armed.queueVersion);
  const ambiguous=await app.request('v4/commands/query',{
    commands:[{...key,managedQueueExecutionId:job}],
  });
  assert.equal(ambiguous.error?.code,-32602);
  const miss={...key,commandId:randomUUID()};
  assert.deepEqual((await rpc('v4/commands/query',{commands:[miss]})).results,[{key:miss,result:'unknown'}]);
  assert.equal((await rpc('v4/command',action(cold,expected,id))).status,'rejected');
  assert.equal((await rpc('v4/command',action(cold,randomUUID(),id))).status,'rejected');
  await ui.update(permitted);
  assert.equal(await ui.count(),0);
  assert.equal(calls.length,1);assert.equal(posts.length,1);assert.equal(legacyWrites.length,0);
  assert.ok(reads.includes(path));
  assert.equal(fresh.turns(task).length,1);
  mark('cold native registry read back the same armed command without a second submission');
  for(const [index,id] of waiting.entries()){
    const complete=await run();
    assert.match(complete.stdout,/"status":"completed"/,complete.stderr);
    const next=await snapshot();
    const receipt=next.control.queueCommands.find(item=>item.commandId===id);
    assert.equal(receipt.state,'promoted');
    assert.equal(receipt.foregroundExecutionId,job);
    assert.equal(next.rows.window.filter(row=>row.kind==='userInput'&&row.sourceCommandId===id).length,1);
    assert.equal(fresh.messageRequest(task,id).turn.id,receipt.turnId);
    assert.ok(wires[index+1].messages.some(m=>m.role==='user'&&JSON.stringify(m.content).includes(texts[index])));
  }
  assert.equal(wires.length,3);assert.equal(fresh.turns(task).length,3);
  assert.equal(fresh.db.prepare('SELECT count(*) n FROM harness_queue_resume_commands').get().n,1);
  if(withDelete)assert.equal(fresh.db.prepare("SELECT count(*) n FROM harness_queue_commands WHERE state='deleted' AND turnId IS NULL").get().n,2);
  assert.equal(posts.length,1);assert.equal(legacyWrites.length,0);
  mark('the original FIFO items reached real worker SDK turns in order');
});

test('managed native Reorder uses physical dragging, exact cold receipt and original SDK queue order',{
  skip:!process.env.SONETTO_TEST_QUEUE_REORDER || !process.env.SONETTO_TEST_H_CHECKOUT || !process.env.SONETTO_TEST_CHROMIUM,
  timeout:120000,
},async t=>{
  const {nativeQueueReorder}=await import('./test-support/queue-reorder-native.mjs');
  return nativeQueueReorder(t,{hRoot:process.env.SONETTO_TEST_H_CHECKOUT,checkout:CHECKOUT,
    workspace,profile,appServer:join(runtime.app,'server.mjs'),fixture:realProjectFixture,commandEnvelope,closeStub});
});

for(const held of [false,true]) test('managed Send Now preserves the original '+(held?'held':'running')+
  ' row and receipt across lost replies and a cold stdio read',{
  skip:!process.env.SONETTO_TEST_H_CHECKOUT,timeout:35000,
},async t=>{
  const {api,request,project,store,sessions,pairingToken,auth}=await realProjectFixture(t);
  const owner={authorization:'Bearer '+pairingToken};
  const call=async(method,path,body,headers=owner,status=200)=>{
    const reply=await request(api,method,path,body,headers);
    assert.equal(reply.status,status,JSON.stringify(reply));
    return reply.body;
  };
  const created=await call('POST','/v1/sessions/'+sessions.Vertin+'/workbench/tasks?project='+encodeURIComponent(project),
    {requestId:randomUUID(),fingerprint:'a'.repeat(64),modelVersion:'1',planEnabled:false});
  const task=created.session,sessionId='sess_'+task,root='/v1/sessions/'+task;
  const foreground=await call('POST',root+'/messages',{requestId:randomUUID(),message:'Original foreground'},owner,202);
  const claim=worker=>call('POST','/v1/harness/Vertin/claim',{project,worker,affinity:'a'.repeat(64),queueStopProofVersion:1},auth);
  const worker=randomUUID(), original=(await claim(worker)).job;
  assert.equal(original.id,foreground.id);
  const proveExit=()=>call('POST','/v1/harness/Vertin/'+foreground.id+'/exit-receipt',{
    worker,sessionId:task,launchNonce:original.queueStopProof.launchNonce,generation:original.queueStopProof.generation,
    proofVersion:1,
  },auth);
  const ids=[randomUUID(),randomUUID(),randomUUID()];
  for(const [index,id] of ids.entries()) await call('POST',root+'/workbench/queue-commands/'+id,{
    expectedForegroundExecutionId:foreground.id,message:'Original queue row '+index,
  });
  const edit='/workbench/queue-edit-commands/', bench='/workbench';
  const initial=await call('GET',root+bench,undefined,{...owner,'x-sonetto-queue-edit':'1'});
  const sibling=initial.queueEdit.items.find(item=>item.queueItemId===ids[0]);
  const lock=await call('POST',root+edit+randomUUID(),{version:1,op:'lock',queueItemId:ids[0],
    itemVersion:sibling.itemVersion,editorId:'original-editor',clientId:'stub-client',observation:sibling.observation});
  assert.equal(lock.disposition,'locked');
  if(held) {
    const stop=await call('POST',root+'/workbench/stop-commands/'+randomUUID(),{expectedForegroundExecutionId:foreground.id});
    assert.equal(stop.disposition,'stoppedByCommand');
    await proveExit();
  }
  const commandId=randomUUID(), path=root+'/workbench/queue-send-now-commands/'+commandId;
  const posts=[],reads=[],otherWrites=[];
  let oldH=true, loseWrite=true, holdReads=false, corruptReceipt=false;
  const server=createServer(async(req,res)=>{
    const reply=(status,body)=>res.writeHead(status,{'content-type':'application/json'}).end(JSON.stringify(body));
    if(req.method==='GET' && oldH && req.url.split('?')[0]===root+bench) {
      const result=await request(api,'GET',req.url,undefined,req.headers);
      delete result.body.capabilities?.managedQueueSendNowVersion;
      delete result.body.queueSendNow;
      return reply(result.status,result.body);
    }
    if(req.url===path && req.method==='GET'){
      reads.push(req.headers['x-sonetto-queue-send-now-observation']);
      if(holdReads)return reply(404,{error:'project_queue_send_now_not_found'});
      if(corruptReceipt) {
        const result=await request(api,'GET',req.url,undefined,req.headers);
        delete result.body.turnId;
        return reply(result.status,result.body);
      }
    }
    if(req.url===path && req.method==='POST'){
      const body=JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString());
      posts.push(body);
      const result=await request(api,'POST',req.url,body,req.headers);
      if(loseWrite) {loseWrite=false;holdReads=true;return res.destroy();}
      return reply(result.status,result.body);
    }
    if(req.method==='POST') otherWrites.push(req.url);
    return api(req,res);
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const binding=join(profile,'managed-queue-send-now-'+(held?'held':'running')+'.json');
  writeFileSync(binding,JSON.stringify({origin:'http://127.0.0.1:'+server.address().port,project,
    session:sessions.Vertin,workspace,model:'fixture',pairingToken}));
  let app=startAppServer({SONETTO_FUSED_PROJECT:binding});
  t.after(async()=>{await app.stop();await closeStub({server});});
  const ready=()=>app.waitFor(m=>m.params?.phase==='ready','send-now startup');
  const rpc=async(method,params)=>{
    const result=await app.request(method,params);
    assert.ok(!result.error,JSON.stringify(result));
    return result.result;
  };
  const snapshot=async()=>{
    const {ack}=await rpc('v4/conversation/subscribe',subscribeParams('conversation/'+sessionId));
    try {return (await app.waitFor(m=>m.params?.subscriptionId===ack.subscriptionId,'send-now snapshot')).params.frame.payload.snapshot;}
    finally {await rpc('v4/conversation/unsubscribe',{subscriptionId:ack.subscriptionId});}
  };
  const intent=(projection,item)=>{
    const row=projection.items.find(candidate=>candidate.queueItemId===item);
    assert.ok(row);
    return {queueItemId:item,expectedQueueVersion:projection.queueVersion,expectedItemVersion:row.itemVersion,
      expectedPausedBatchVersion:row.pausedBatchVersion,expectedForegroundExecutionId:row.foregroundExecutionId,observation:row.observation};
  };
  const current=await call('GET',root+bench,undefined,{...owner,'x-sonetto-queue-edit':'1'});
  let key={sessionId,commandId,managedQueueSendNow:intent(current.queueSendNow,ids[1])};
  const query=async (value=key)=>(await rpc('v4/commands/query',{commands:[value]})).results[0];
  const ws={workspacePath:workspace,workspaceKey:workspace};
  const action=snap=>({...commandEnvelope(commandId,'sendQueuedNow',{...key.managedQueueSendNow,managedQueueSendNowVersion:1}),
    workspace:ws,sessionId,baseRevision:snap.revision,baseLogEpoch:snap.logEpoch});
  await ready();
  const old=await snapshot();
  assert.equal(old.control.managedQueueSendNowVersion,undefined);
  assert.equal(old.control.queueSendNow,undefined);
  assert.equal((await query()).result,'unknown');
  assert.equal((await rpc('v4/command',action(old))).status,'rejected');
  assert.deepEqual([posts,reads],[[],[]]);

  oldH=false;
  const offered=await snapshot();
  assert.equal(offered.control.managedQueueSendNowVersion,1);
  assert.equal(offered.availability.sendQueuedNow.allowed,false);
  assert.deepEqual(offered.control.queueSendNow.items.map(row=>row.queueItemId),held?ids:ids.slice(1));
  key={...key,managedQueueSendNow:intent(offered.control.queueSendNow,ids[1])};
  const envelope=action(offered);
  for(const mutation of [
    {...envelope,payload:{queueItemId:ids[1]}},
    {...envelope,payload:{...envelope.payload,text:'must not create input'}},
    {...envelope,workspace:{...ws,workspaceKey:otherWorkspace}},
    {...envelope,sessionId:'sess_'+sessions.Vertin},
  ]) assert.equal((await app.request('v4/command',mutation)).error?.code,-32602);
  assert.equal((await app.request('v4/commands/query',{commands:[{...key,managedQueueExecutionId:foreground.id}]})).error?.code,-32602);
  assert.equal((await rpc('v4/command',{...envelope,baseLogEpoch:'wrong-epoch'})).status,'stale');
  assert.equal(posts.length,0);
  const [lost,duplicate]=await Promise.all([app.request('v4/command',envelope),app.request('v4/command',envelope)]);
  assert.equal(lost.error?.code,-32603);
  assert.equal(duplicate.error?.code,-32603);
  assert.deepEqual(posts,[{version:1,...key.managedQueueSendNow}]);
  assert.equal((await query()).result,'unknown');
  assert.equal((await app.request('v4/command',envelope)).error?.code,-32603);
  assert.equal(posts.length,1);
  assert.deepEqual(otherWrites,[]);

  const paused=await snapshot();
  assert.equal(paused.queue.autoDrain,false);
  assert.equal(paused.control.queuePolicy.canResume,false);
  assert.deepEqual(paused.queue.items.map(row=>row.queueItemId),ids);
  const retained=paused.control.queueEdit.items.find(row=>row.queueItemId===ids[0]);
  if(held) assert.equal(retained?.lock,undefined);
  else {
    assert.equal(retained.lock.lockId,lock.lockId);
    assert.equal(retained.itemVersion,lock.itemVersion);
  }
  assert.deepEqual(paused.control.queueSendNow.items,[]);

  await app.stop();
  app=startAppServer({SONETTO_FUSED_PROJECT:binding});
  await ready();holdReads=false;
  const read=async(disposition,status)=>{
    const item=await query();
    assert.deepEqual(item.key,key);
    assert.equal(item.result.status,status);
    assert.equal(item.result.result?.type,'managedQueueSendNow');
    assert.equal(item.result.result?.disposition,disposition);
    assert.equal(item.result.result?.queueItemId,ids[1]);
    return item.result.result;
  };
  if(!held) {
    assert.equal((await read('waitingForExit','noop')).turnId,undefined);
    assert.equal((await claim(randomUUID())).job,null);
    await proveExit();
  }
  assert.equal((await read('ready','noop')).turnId,undefined);
  const selected=(await claim(randomUUID())).job;
  assert.equal((await read('promoted','accepted')).turnId,selected.id);
  assert.equal(store.turn(selected.id).message,'Original queue row 1');
  assert.equal(store.turns(task).length,2);
  if(held) {
    const after=await snapshot();
    assert.equal(after.queue.autoDrain,false);
    assert.notEqual(after.control.queuePolicy.queueVersion,offered.control.queuePolicy.queueVersion);
    assert.deepEqual(after.queue.items.map(row=>[row.queueItemId,row.managedQueueState]),[[ids[0],'held'],[ids[2],'held']]);
  }
  corruptReceipt=true;
  const unavailable=await query();
  assert.equal(unavailable.result.status,'failed');
  assert.equal(unavailable.result.reasonCode,'fault.command.queryUnavailable');
  corruptReceipt=false;
  assert.equal((await read('promoted','accepted')).turnId,selected.id);
  assert.ok(reads.length>=6 && reads.every(observation=>observation===key.managedQueueSendNow.observation));
  assert.deepEqual([posts.length,otherWrites],[1,[]]);
});

for(const mode of ['busy','held','stop']) test('managed queued compaction '+mode+' uses the bound stdio and original H receipt',{
  skip:!process.env.SONETTO_TEST_H_CHECKOUT,timeout:35000,
},async t=>{
  const {api,request,project,sessions,pairingToken,auth,handler,config,cleanup}=await realProjectFixture(t);
  const owner={authorization:'Bearer '+pairingToken};
  const apiCall=async(method,path,body,headers=owner,status=200)=>{
    const reply=await request(serve,method,path,body,headers);
    assert.equal(reply.status,status,JSON.stringify(reply));
    return reply.body;
  };
  let serve=api, oldH=false, maskOffer=false, lostPath, hiddenPath;
  const hCalls=[];
  const queueRoute=/\/workbench\/queue-compact-commands\//;
  const server=createServer(async(req,res)=>{
    const send=(status,body)=>res.writeHead(status,{'content-type':'application/json'}).end(JSON.stringify(body));
    if(req.method==='GET' && req.url.split('?')[0].endsWith('/workbench') && (oldH || maskOffer)) {
      const reply=await request(serve,'GET',req.url,undefined,req.headers);
      if(oldH) {
        delete reply.body.capabilities?.managedQueueCompactionVersion;
        delete reply.body.queueCompaction;
      } else if(reply.body.queueCompaction) delete reply.body.queueCompaction.enqueue;
      return send(reply.status,reply.body);
    }
    if(queueRoute.test(req.url)) {
      if(req.method==='GET') {
        hCalls.push({method:'GET',path:req.url,observation:req.headers['x-sonetto-queue-compact-observation']});
        if(req.url===hiddenPath) return send(404,{error:'project_queue_compact_not_found'});
      } else {
        const body=JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString());
        hCalls.push({method:'POST',path:req.url,body});
        const answer=await request(serve,'POST',req.url,body,req.headers);
        if(req.url===lostPath && answer.status===200) {hiddenPath=lostPath;lostPath=undefined;return res.destroy();}
        return send(answer.status,answer.body);
      }
    }
    return serve(req,res);
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const binding=join(profile,'queue-compact-'+mode+'.json');
  writeFileSync(binding,JSON.stringify({origin:'http://127.0.0.1:'+server.address().port,project,
    session:sessions.Vertin,workspace,model:'fixture',pairingToken}));
  let app=startAppServer({SONETTO_FUSED_PROJECT:binding}),coldStore;
  cleanup(async()=>{await app.stop();await closeStub({server});coldStore?.close();});
  const ready=()=>app.waitFor(m=>m.params?.phase==='ready','queue compaction startup');
  const rpc=async(method,params)=>{
    const reply=await app.request(method,params);
    assert.ok(!reply.error,JSON.stringify(reply));return reply.result;
  };
  const created=await apiCall('POST','/v1/sessions/'+sessions.Vertin+'/workbench/tasks?project='+encodeURIComponent(project),
    {requestId:randomUUID(),fingerprint:'a'.repeat(64),modelVersion:'1',planEnabled:false});
  const task=created.session,sessionId='sess_'+task,root='/v1/sessions/'+task;
  const snapshot=async()=>{
    const {ack}=await rpc('v4/conversation/subscribe',subscribeParams('conversation/'+sessionId));
    try {return (await app.waitFor(m=>m.params?.subscriptionId===ack.subscriptionId,'typed queue snapshot')).params.frame.payload.snapshot;}
    finally {await rpc('v4/conversation/unsubscribe',{subscriptionId:ack.subscriptionId});}
  };
  const ws={workspacePath:workspace,workspaceKey:workspace};
  const command=(snap,id,type,payload)=>({...commandEnvelope(id,type,payload),workspace:ws,sessionId,
    baseRevision:snap.revision,baseLogEpoch:snap.logEpoch});
  const send=message=>apiCall('POST',root+'/messages',{requestId:randomUUID(),message},owner,202);
  const nativeId=randomUUID(),affinity='a'.repeat(64);
  const claim=worker=>apiCall('POST','/v1/harness/Vertin/claim',{project,worker,affinity,queueStopProofVersion:1,
    compactionVersion:1,queueCompactionVersion:1,compactionModel:'fixture',compactionReasoning:'medium'},auth);
  const complete=(job,worker)=>apiCall('POST','/v1/harness/Vertin/'+job.id,{worker,kind:'completed',seq:1,
    text:'completed fixture',modelText:'final fixture output',
    nativeLineage:{sessionId:nativeId,version:job.context.version,previousJob:job.context.previousJob}},auth);
  let earlier;
  if(mode==='held') {
    earlier=await send('Retained original native log');
    const worker=randomUUID(),{job}=await claim(worker);
    assert.equal(job.id,earlier.id);
    await complete(job,worker);
  }
  const foreground=await send('Original active foreground');
  const worker=randomUUID(),{job}=await claim(worker);
  assert.equal(job.id,foreground.id);
  const append=async(snap,execution,text)=>{
    const id=randomUUID();
    const ack=await rpc('v4/command',command(snap,id,'sendText',{
      managedQueueCommandVersion:1,requestedDelivery:'queue',expectedForegroundExecutionId:execution,text,
    }));
    assert.equal(ack.status,'accepted',JSON.stringify(ack));return id;
  };
  await ready();
  const first=await snapshot();
  const q1=await append(first,foreground.id,'Original Q1');
  if(mode==='held') {
    const stopped=await rpc('v4/command',command(await snapshot(),randomUUID(),'stop',{
      expectedForegroundExecutionId:foreground.id,managedStopCommandVersion:1,
    }));
    assert.equal(stopped.result.disposition,'stoppedByCommand');
    assert.equal((await snapshot()).control.queueCompaction.enqueue,undefined);
    const proof=job.queueStopProof;
    await apiCall('POST','/v1/harness/Vertin/'+job.id+'/exit-receipt',{
      worker,sessionId:task,launchNonce:proof.launchNonce,generation:proof.generation,proofVersion:1,
      nativeLineage:{sessionId:nativeId,version:job.context.version,previousJob:job.context.previousJob},
    },auth);
  }
  let projection=await snapshot();
  assert.equal(projection.control.managedQueueCompactionVersion,1);
  assert.equal(projection.availability.compact.allowed,true);
  const keyFor=({operation,admissionTargetId,observation,queueItemId})=>({operation,admissionTargetId,observation,
    ...(operation==='promote'?{queueItemId}:{})});
  const pathFor=id=>root+'/workbench/queue-compact-commands/'+id;
  const query=async(id,key,session=sessionId)=>
    (await rpc('v4/commands/query',{commands:[{sessionId:session,commandId:id,managedQueueCompaction:key}]})).results[0].result;
  let removed;
  if(mode==='stop') {
    const id=randomUUID(),key=keyFor(projection.control.queueCompaction.enqueue);
    assert.equal((await rpc('v4/command',command(projection,id,'compact',{...key,managedQueueCompactionVersion:1}))).status,'accepted');
    const pending=await snapshot();
    const {queueVersion,items}=pending.control.queueDelete;
    const item=items.find(row=>row.queueItemId===id);
    const deletion=await rpc('v4/command',command(pending,randomUUID(),'deleteQueueItem',{
      managedQueueDeleteVersion:1,queueItemId:id,expectedQueueVersion:queueVersion,expectedItemVersion:item.itemVersion,
      expectedPausedBatchVersion:item.pausedBatchVersion,observation:item.observation,
    }));
    assert.equal(deletion.result.disposition,'deleted');
    assert.equal((await query(id,key)).result.state,'deleted');
    removed={id,key};
    projection=await snapshot();
  }
  const enqueue=projection.control.queueCompaction.enqueue;
  assert.equal(enqueue.admissionTargetId,foreground.id);
  const id=randomUUID(),key=keyFor(enqueue),path=pathFor(id);
  const enqueueAction=snap=>command(snap,id,'compact',{...key,managedQueueCompactionVersion:1});
  if(mode==='busy') {
    oldH=true;
    const legacy=await snapshot();
    assert.equal(legacy.control.managedQueueCompactionVersion,undefined);
    assert.equal((await rpc('v4/command',enqueueAction(legacy))).status,'rejected');
    assert.equal((await query(id,key)),'unknown');
    assert.deepEqual(hCalls,[]);
    oldH=false;maskOffer=true;
    const noOffer=await snapshot();
    assert.equal(noOffer.control.managedQueueCompactionVersion,1);
    assert.equal(noOffer.availability.compact.allowed,false);
    assert.equal((await rpc('v4/command',enqueueAction(noOffer))).status,'stale');
    assert.equal(hCalls.filter(item=>item.method==='POST').length,0);
    maskOffer=false;
    const correct=await snapshot();
    const foreign={...enqueueAction(correct),workspace:{...ws,workspaceKey:otherWorkspace}};
    assert.equal((await app.request('v4/command',foreign)).error?.code,-32602);
    assert.equal((await app.request('v4/command',{...enqueueAction(correct),sessionId:'sess_'+sessions.Vertin})).error?.code,-32602);
    assert.equal((await app.request('v4/commands/query',{
      commands:[{sessionId,commandId:id,managedQueueCompaction:key,managedCompactionSourceTurnId:foreground.id}],
    })).error?.code,-32602);
    lostPath=path;
    const duplicate=await Promise.all([app.request('v4/command',enqueueAction(correct)),app.request('v4/command',enqueueAction(correct))]);
    assert.deepEqual(duplicate.map(reply=>reply.error?.code),[-32603,-32603]);
    assert.equal((await query(id,key)),'unknown');
    assert.equal(hCalls.filter(item=>item.method==='POST').length,1);
    await app.stop();
    const {StateStore}=await import(pathToFileURL(join(process.env.SONETTO_TEST_H_CHECKOUT,'dist/state.js')).href);
    coldStore=new StateStore(config.dataDir);
    serve=handler(coldStore);
    hiddenPath=undefined;
    app=startAppServer({SONETTO_FUSED_PROJECT:binding});await ready();
  } else {
    assert.equal((await rpc('v4/command',enqueueAction(projection))).status,'accepted');
  }
  const queued=await query(id,key);
  assert.equal(queued.result.type,'managedQueueCompaction');
  assert.equal(queued.result.state,mode==='held'?'held':'queued');
  assert.equal(queued.result.sourceTurnId,undefined);
  assert.equal(queued.result.queueItemId,id);
  const mixed=await snapshot();
  assert.deepEqual(mixed.queue.items.map(row=>[row.queueItemId,row.kind]),[[q1,'sendText'],[id,'compact']]);
  assert.equal(mixed.queue.items[1].modelSelection.options.reasoningLevel,'medium');
  assert.ok(mixed.control.queueDelete.items.some(row=>row.queueItemId===id));
  assert.ok(!mixed.control.queueEdit.items.some(row=>row.queueItemId===id));
  let source, promotion;
  if(mode==='held') {
    const reorder=mixed.control.queueReorder;
    const moved=await rpc('v4/command',command(mixed,randomUUID(),'reorderQueueItem',{
      managedQueueReorderVersion:1,queueItemId:id,beforeQueueItemId:q1,expectedQueueVersion:reorder.queueVersion,
      expectedSegmentVersion:reorder.segments[0].segmentVersion,observation:reorder.segments[0].observation,
    }));
    assert.equal(moved.status,'accepted');
    const reordered=await snapshot();
    assert.deepEqual(reordered.queue.items.map(row=>row.queueItemId),[id,q1]);
    const promote=keyFor(reordered.control.queueCompaction.items[0].promote);
    const promoteId=randomUUID();
    const mixedMarker=await app.request('v4/command',command(reordered,randomUUID(),'sendQueuedNow',
      {...promote,managedQueueCompactionVersion:1,managedQueueSendNowVersion:1}));
    assert.ok(mixedMarker.error?.code===-32602 || mixedMarker.result?.status==='rejected');
    const selected=await rpc('v4/command',command(reordered,promoteId,'sendQueuedNow',{...promote,managedQueueCompactionVersion:1}));
    assert.equal(selected.result.state,'selected');
    assert.equal(selected.result.queueItemId,id);
    const held=await snapshot();
    assert.equal(held.queue.items[0].dispatch.state,'reserved');
    assert.equal(held.control.queuePolicy.canResume,false);
    promotion={id:promoteId,key:promote};
    source=earlier.id;
  } else {
    await complete(job,worker);
    const q1Worker=randomUUID(),{job:preceding}=await claim(q1Worker);
    assert.equal(preceding.instruction,'Original Q1');
    await complete(preceding,q1Worker);
    source=preceding.id;
  }
  const compactWorker=randomUUID(),{compact}=await claim(compactWorker);
  assert.equal(compact.commandId,id);
  assert.equal(compact.context.previousJob,source);
  const active=await snapshot();
  assert.equal(active.control.activeWorks[0].foregroundExecutionId,id);
  assert.equal(active.control.activeWorks[0].kind,'compact');
  assert.equal(active.inputRouting.mode,'enqueue');
  const activeRead=await query(id,key);
  assert.equal(activeRead.result.sourceTurnId,source);
  assert.equal(activeRead.result.state,'running');
  let tail;
  if(mode==='stop') {
    tail=await append(active,id,'Ordinary tail while maintenance runs');
    const stop=await rpc('v4/command',command(active,randomUUID(),'stop',{
      expectedForegroundExecutionId:id,managedStopCommandVersion:1,
    }));
    assert.equal(stop.result.disposition,'stoppedByCommand');
    assert.equal((await query(id,key)).result.state,'stopping');
  }
  const proof={version:1,commandId:id,sessionId:nativeId,sdkCommandId:'cmd-gateway-fixture',commandSeq:1,doneSeq:2,outcome:'noop'};
  await apiCall('POST','/v1/harness/Vertin/'+id+'/compact-exit',{
    version:1,sessionId:task,launchNonce:compact.launchNonce,worker:compactWorker,generation:null,affinity,isolated:true,
    ...(mode==='stop'?{}:{proof}),
  },auth);
  const terminal=await query(id,key);
  assert.equal(terminal.result.state,mode==='stop'?'unknown':'noop');
  assert.equal(terminal.result.sourceTurnId,source);
  const final=await snapshot();
  if(mode==='stop') assert.deepEqual(final.queue.items.map(row=>[row.queueItemId,row.managedQueueState]),[[tail,'held']]);
  if(promotion) {
    const same=await query(promotion.id,promotion.key);
    assert.equal(same.result.sourceTurnId,source);
    assert.equal(same.result.queueItemId,id);
    assert.equal(same.result.state,'noop');
    assert.equal(final.queue.autoDrain,false);
    assert.equal(final.inputRouting.mode,'choice');
    assert.deepEqual(final.queue.items.map(row=>row.queueItemId),[q1]);
    const resume=await rpc('v4/command',command(final,randomUUID(),'setAutoDrain',{
      managedQueueResumeVersion:1,autoDrain:true,expectedQueueVersion:final.control.queuePolicy.queueVersion,
    }));
    assert.equal(resume.result.disposition,'armed');
    const {job:resumed}=await claim(randomUUID());
    assert.equal(resumed.instruction,'Original Q1');
    assert.equal(resumed.context.expectedNativeSessionId,nativeId);
  }
  assert.deepEqual(hCalls.filter(item=>item.method==='POST').map(item=>[item.path,item.body.operation]),
    [...(removed?[[pathFor(removed.id),'enqueue']]:[]),[path,'enqueue'],...(promotion?[[pathFor(promotion.id),'promote']]:[])]);
  const originalKeys=new Map([[path,key],...[promotion,removed].flatMap(item=>item?[[pathFor(item.id),item.key]]:[])]);
  assert.ok(hCalls.filter(item=>item.method==='GET').every(item=>item.observation===originalKeys.get(item.path)?.observation));
});

test('managed queue reorder recognizes only scoped, consistent H offers and leaves older H read-only',async t=>{
  const ids=[randomUUID(),randomUUID()], action=randomUUID();
  const queueVersion='a'.repeat(64),segmentVersion='b'.repeat(64),observation='payload.'+'s'.repeat(43);
  const items=ids.map(queueItemId=>({queueItemId}));
  const queueCommands=ids.map((commandId,index)=>({
    commandId,sessionId:session,foregroundExecutionId:turn.id,message:'queued '+index,state:'queued',admittedAt:index+1,
  }));
  const segment={segmentVersion,itemIds:ids,endBeforeQueueItemId:null,observation,expiresAt:Date.now()+60_000};
  const options={capabilities:{managedQueueCommandVersion:1},turns:[{...turn,status:'running',owned:1}],
    guideState:{queueExecutionId:turn.id,queueCommands,queueReorder:{queueVersion,items,segments:[segment]}}};
  const stub=await startStub(options);t.after(()=>closeStub(stub));
  const {openProjectHost}=await import(pathToFileURL(join(runtime.app,'project-gateway.bundle.mjs')).href);
  const host=await openProjectHost(writeBinding('managed-queue-reorder-offers',
    'http://127.0.0.1:'+stub.server.address().port),{managed:true,ordinaryTask:true},session);
  const read=async()=> (await host.snapshot()).snapshot;
  const key={queueItemId:ids[0],beforeQueueItemId:null,expectedQueueVersion:queueVersion,
    expectedSegmentVersion:segmentVersion,observation};
  const command=(snapshot,payload={...key,managedQueueReorderVersion:1})=>({
    ...commandEnvelope(action,'reorderQueueItem',payload),
    sessionId:host.sessionId,baseLogEpoch:snapshot.logEpoch,baseRevision:snapshot.revision,
  });
  const old=await read();
  assert.equal(old.control.managedQueueCommandVersion,1);
  assert.equal(old.control.managedQueueReorderVersion,undefined);
  assert.equal(old.control.queueReorder,undefined);
  const before=stub.counters.requests;
  assert.equal(await host.queueReorderReceipt(action,key),null);
  assert.equal(stub.counters.requests,before);
  assert.equal((await host.action(command(old))).status,'rejected');

  options.capabilities.managedQueueReorderVersion=1;
  const current=await read();
  assert.equal(current.control.managedQueueReorderVersion,1);
  assert.deepEqual(current.control.queueReorder,{queueVersion,items,segments:[segment]});
  assert.equal((await host.action(command(current,{queueItemId:ids[0],beforeQueueItemId:null}))).status,'rejected');
  assert.equal((await host.action({...command(current),baseLogEpoch:'different-epoch'})).status,'stale');

  options.guideState.queueReorder.items=[...items].reverse();
  const inconsistent=await read();
  assert.equal(inconsistent.control.managedQueueReorderVersion,1);
  assert.equal(inconsistent.control.queueReorder,undefined);
  options.guideState.queueReorder.items=items;
  options.guideState.queueReorder.segments=[{...segment,endBeforeQueueItemId:ids[0]}];
  assert.equal((await read()).control.queueReorder,undefined);
  assert.deepEqual(stub.posts,[]);
});

test('managed Host admission rejects unmatched origin metadata before any H request',async t=>{
  const stub=await startStub({capabilities:{managedQueueCommandVersion:1}});
  t.after(()=>closeStub(stub));
  const binding=writeBinding('managed-admission-origin','http://127.0.0.1:'+stub.server.address().port);
  const app=startAppServer({SONETTO_FUSED_PROJECT:binding});
  t.after(()=>app.stop());
  await app.waitFor(m=>m.params?.phase==='ready','managed origin startup');
  const currentRequests=stub.counters.requests;
  for(const managed of [
    {managedQueueCommandVersion:1,requestedDelivery:'queue'},
    {managedGuideCommandVersion:1,requestedDelivery:'guide'},
  ]) {
    const payload={...managed,expectedForegroundExecutionId:turn.id,text:'Not admitted',inputOrigin:'mobile'};
    const envelope={...commandEnvelope(randomUUID(),'sendText',payload),
      workspace:{workspacePath:workspace,workspaceKey:workspace}};
    for(const invalid of [envelope,{...envelope,inputOrigin:'desktop'}]) {
      const result=await app.request('v4/command',invalid);
      assert.equal(result.error?.code,-32602);
      assert.equal(result.error?.message,'invalid managed guide intent');
    }
  }
  assert.equal(stub.counters.requests,currentRequests);
});

test('managed native queue Edit keeps the original pencil, composer, lock and cold receipt',{
  skip:!process.env.SONETTO_TEST_QUEUE_EDIT || !process.env.SONETTO_TEST_H_CHECKOUT || !process.env.SONETTO_TEST_CHROMIUM,
  timeout:150000,
},async t=>{
  const {nativeQueueEdit}=await import('./test-support/queue-edit-native.mjs');
  return nativeQueueEdit(t,{hRoot:process.env.SONETTO_TEST_H_CHECKOUT,checkout:CHECKOUT,
    workspace,profile,appServer:join(runtime.app,'server.mjs'),fixture:realProjectFixture,commandEnvelope,closeStub});
});

test('managed native artifact opens the original verified project file from its installed worker copy',{
  skip:!process.env.SONETTO_TEST_PROJECT_ARTIFACT || !process.env.SONETTO_TEST_H_CHECKOUT || !process.env.SONETTO_TEST_CHROMIUM,
  timeout:130000,
},async t=>{
  const {nativeProjectArtifact}=await import('./test-support/project-artifact-native.mjs');
  return nativeProjectArtifact(t,{hRoot:process.env.SONETTO_TEST_H_CHECKOUT,checkout:CHECKOUT,
    profile,appServer:join(runtime.app,'server.mjs'),fixture:realProjectFixture});
});

test('managed queue Edit and its receipt fail closed against older H',async t=>{
  const stub=await startStub({capabilities:{managedQueueCommandVersion:1}});
  t.after(()=>closeStub(stub));
  const {openProjectHost}=await import(pathToFileURL(join(runtime.app,'project-gateway.bundle.mjs')).href);
  const host=await openProjectHost(writeBinding('managed-edit-older-H','http://127.0.0.1:'+stub.server.address().port),
    {managed:true,ordinaryTask:true},session);
  const {snapshot}=await host.snapshot();
  assert.equal(snapshot.control.managedQueueEditVersion,undefined);
  assert.equal(snapshot.control.queueEdit,undefined);
  const id=randomUUID();
  const key={op:'lock',queueItemId:randomUUID(),itemVersion:'a'.repeat(64),editorId:'local-editor',clientId:'local-client',
    observation:'opaque.'+'b'.repeat(43)};
  const prior=stub.counters.requests;
  assert.equal(await host.queueEditReceipt(id,key),null);
  assert.equal(stub.counters.requests,prior);
  const {op,clientId,...target}=key;
  const answer=await host.action({...commandEnvelope(id,'lockQueueItemEdit',{...target,managedQueueEditVersion:1}),
    clientId,sessionId:host.sessionId,baseRevision:snapshot.revision,baseLogEpoch:snapshot.logEpoch});
  assert.equal(answer.status,'rejected');
  assert.equal(answer.reasonCode,'sonetto.queue.edit.notSubmitted');
  assert.deepEqual(stub.posts,[]);
});
