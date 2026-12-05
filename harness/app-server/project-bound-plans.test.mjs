import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { stageAppServer } from './stage-app-server.mjs';

const checkout = process.env.SONETTO_V4_CHECKOUT;
const project = 'Bound plan fixture';

function startApp(root, appDir, binding) {
  const child = spawn(process.execPath, [join(appDir, 'server.mjs')], { cwd: root,
    env: { HOME: root, USERPROFILE: root, ZCODE_HOME: join(root, 'zcode-home'),
      ZCODE_DATA_BASE_DIR: join(root, 'data'), ZCODE_SESSION_DB_PATH: join(root, 'storage.db'),
      SONETTO_APP_SERVER_STATE: join(root, 'legacy.json'), SONETTO_FUSED_STDIO: '1', SONETTO_FUSED_PROJECT: binding },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const exited = once(child, 'exit');
  let stderr = '', nextId = 0;
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  async function readUntil(predicate) {
    while (true) {
      const line = await lines.next();
      assert.equal(line.done, false, stderr);
      const message = JSON.parse(line.value);
      if (predicate(message)) return message;
    }
  }
  return {
    ready: () => readUntil(message => message.params?.phase === 'ready'),
    frame: subscription => readUntil(message => message.method === 'v4/conversation/frame' &&
      message.params?.subscriptionId === subscription),
    async call(method, params) {
      const id = ++nextId;
      child.stdin.write(JSON.stringify({ id, method, params }) + '\n');
      return readUntil(message => message.id === id);
    },
    async stop() { child.stdin.end(); await exited; },
  };
}

function fixtureTurn(position, name, { status = 'completed', planStatus = 'pending_review',
  withRow = true, withPlan = true, ended = 20 } = {}) {
  const id = randomUUID(), activityId = name + '-activity', markdown = '# ' + name + '\n\nKeep the original plan.';
  const plan = { turnId: id, activityId, name: 'ExitPlanMode', plan: markdown, status: planStatus };
  return { plan, turn: { id, position, createdAt: 10, updatedAt: 20, message: name, reply: null,
    assistant: 'Vertin', status, requestId: null, ...(withPlan ? { plan } : {}),
    activity: withRow ? [{ id: activityId, seq: 3, kind: 'tool', name: 'ExitPlanMode',
      input: JSON.stringify({ plan: markdown }), output: null, failed: 0, started: 10, ended, duration: null }] : [],
  } };
}

test('staged plans reader keeps canonical rows, frame watermark, project scope and cold reopen',
  { skip: !checkout && 'select the frozen native checkout', timeout: 15_000 }, async t => {
    const root = await mkdtemp(join(tmpdir(), 'bound-plans-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const appDir = join(root, 'app-server'), workspacePath = join(root, 'workspace'), otherPath = join(root, 'foreign');
    await Promise.all([mkdir(workspacePath), mkdir(otherPath)]);
    await stageAppServer({ source: import.meta.dirname, destination: appDir, checkout });
    const main = randomUUID(), task = randomUUID(), foreign = randomUUID();
    const sessions = new Map([main, task].map(session => [session, { session, project, role: 'Vertin', turns: [], plans: [] }]));
    const reads = [], writes = [];
    const server = createServer((request, response) => {
      const path = new URL(request.url, 'http://127.0.0.1').pathname;
      const [scope, session, endpoint] = path.slice('/v1/'.length).split('/');
      const send = (status, data) => response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(data));
      if (request.method !== 'GET') { writes.push(path); return send(405, {}); }
      reads.push(path);
      if (path === '/v1/models') return send(200, { data: [] });
      if (path === '/v1/approvals') return send(200, { approvals: [] });
      if (path === `/v1/sessions/${main}/workbench/tasks`) return send(200, { tasks: [
        { id: task, state: 'active', title: 'Independent task', createdAt: 10, updatedAt: 20, status: 'completed' },
      ] });
      if (scope === 'sessions' && endpoint === 'workbench' && sessions.has(session) && path.endsWith('/workbench'))
        return send(200, sessions.get(session));
      return send(404, { error: 'not_found' });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const binding = join(root, 'binding.json');
    await writeFile(binding, JSON.stringify({ origin: 'http://127.0.0.1:' + server.address().port,
      project, session: main, workspace: workspacePath, model: 'fixture-model' }));
    let app = startApp(root, appDir, binding);
    const params = id => ({ sessionId: 'sess_' + id, workspace: { workspacePath, workspaceKey: 'plan-fixture' } });
    const plans = id => app.call('v4/conversation/plans', params(id));
    const subscribe = async id => {
      const { result, error } = await app.call('v4/conversation/subscribe', { ...params(id),
        topic: 'conversation/sess_' + id, connectionId: 'plan-fixture', clientMode: 'desktop-continuous' });
      assert.equal(error, undefined);
      const { params: delivery } = await app.frame(result.ack.subscriptionId);
      await app.call('v4/conversation/unsubscribe', { subscriptionId: result.ack.subscriptionId });
      return delivery.frame;
    };

    try {
      await app.ready();
      const before = reads.length;
      const wrongWorkspace = await app.call('v4/conversation/plans', { ...params(main),
        workspace: { workspacePath: otherPath, workspaceKey: 'foreign' } });
      assert.equal(wrongWorkspace.error?.code, -32602);
      assert.equal(reads.length, before);
      assert.equal((await plans(foreign)).error?.code, -32602);
      assert.ok(reads.length>before);
      assert.ok(reads.slice(before).every(path=>path===`/v1/sessions/${main}/workbench/tasks`));

      const empty = (await plans(main)).result;
      const emptyFrame = await subscribe(main);
      assert.deepEqual(empty, { plans: [], atSeq: emptyFrame.toSeq, atLogEpoch: emptyFrame.payload.snapshot.logEpoch });
      const emptyTask = (await plans(task)).result;
      assert.deepEqual(emptyTask.plans, []);

      const early = fixtureTurn(101, 'Older retained tool action');
      const pendingOnly = fixtureTurn(102, 'Approval without visible tool', { withRow: false });
      const approved = fixtureTurn(103, 'Approved plan', { planStatus: 'approved' });
      const running = fixtureTurn(104, 'Streaming tool', { status: 'running', planStatus: 'planning', ended: null });
      const unregistered = fixtureTurn(105, 'Unregistered tool', { withPlan: false });
      const trimmed = fixtureTurn(1, 'Action outside H turn window', { withRow: false });
      const newerTurns = Array.from({ length: 24 }, (_, index) =>
        fixtureTurn(106 + index, 'Recent reply ' + index, { withRow: false, withPlan: false }).turn);
      sessions.get(task).turns = [early.turn, pendingOnly.turn, approved.turn, running.turn, unregistered.turn, ...newerTurns];
      sessions.get(task).plans = [approved.plan, pendingOnly.plan, running.plan, trimmed.plan];

      const directory = (await plans(task)).result;
      const taskFrame = await subscribe(task);
      const view = taskFrame.payload.snapshot;
      assert.equal(view.sessionId, 'sess_' + task);
      assert.notEqual(directory.atLogEpoch, empty.atLogEpoch);
      assert.equal(directory.atLogEpoch, emptyTask.atLogEpoch);
      assert.ok(directory.atSeq > emptyTask.atSeq);
      const visibleRows = view.rows.window.filter(row => row.kind === 'toolCall' &&
        [early.plan.activityId, approved.plan.activityId].includes(row.toolCallId));
      assert.deepEqual(directory, { plans: visibleRows.toReversed(), atSeq: taskFrame.toSeq, atLogEpoch: view.logEpoch });
      assert.ok(view.rows.window.slice(-60).every(row => row.turnId !== early.turn.id));
      assert.deepEqual(directory.plans.map(row => row.input.plan), [approved.plan.plan, early.plan.plan]);
      assert.ok(view.pendingInteractions.some(row => row.interactionId === 'plan:' + pendingOnly.plan.activityId));
      assert.deepEqual((await plans(main)).result, empty);

      await app.stop();
      app = startApp(root, appDir, binding);
      await app.ready();
      const reopened = (await plans(task)).result;
      const reopenedFrame = await subscribe(task);
      assert.deepEqual(reopened.plans, directory.plans);
      assert.notEqual(reopened.atLogEpoch, directory.atLogEpoch);
      assert.equal(reopened.atLogEpoch, reopenedFrame.payload.snapshot.logEpoch);
      assert.equal(reopened.atSeq, reopenedFrame.toSeq);
      assert.deepEqual(writes, []);
    } finally {
      await app.stop();
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
  });
