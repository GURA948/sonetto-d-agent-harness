import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, rmdir } from 'node:fs/promises';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { DevelopmentService } from '../dist/development.js';
import { ExecutorFault } from '../dist/development-executor.js';
import { MockDevelopmentExecutor } from '../dist/mock-development-executor.js';
import { StateStore } from '../dist/state.js';
import { request } from './helpers.mjs';
import { supervisionFixture, startInput } from './p3a-helpers.mjs';

async function deleteSide(f, id) {
  const preview = await request(f.api, 'GET', `/v1/sessions/${id}/deletion`);
  assert.equal(preview.status, 200);
  const result = await request(f.api, 'POST', `/v1/sessions/${id}/delete`, { version: preview.body.version, decision: 'delete_and_cancel' });
  assert.equal(result.status, 200);
}

function held(store, id) {
  return Boolean(store.db.prepare('SELECT 1 FROM development_writers WHERE taskId=?').get(id));
}

function state(store, taskId) {
  const row = store.db.prepare('SELECT status,payload FROM development_tasks WHERE id=?').get(taskId);
  return { ...JSON.parse(row.payload), status: row.status };
}

test('a deleted side conversation reconciles late admission under one lease without materializing results', async (t) => {
  const entered = Promise.withResolvers(), unblock = Promise.withResolvers(), interrupts = [];
  let starts = 0;
  const f = await supervisionFixture(t, { adapter: ({ store, now }) => new class extends MockDevelopmentExecutor {
    async start(request, signal, guard) {
      starts++;
      const snapshot = await super.start(request, signal, guard);
      entered.resolve(snapshot); await unblock.promise; return snapshot;
    }
    async interrupt(handle, turnId, signal) {
      interrupts.push({ ...handle, turnId }); return super.interrupt(handle, turnId, signal);
    }
  }(store, now, 1000) });
  t.after(() => unblock.resolve());
  const session = f.chat.createSession({ kind: 'side' }), task = f.development.create(startInput(session.id));
  const dispatching = f.development.tick(), admission = await entered.promise;
  await deleteSide(f, session.id);
  const competing = Promise.all([f.development.tick(), f.development.sync(task.id), f.development.tick()]);
  assert.ok(held(f.store, task.id));
  assert.equal(interrupts.length, 0);
  f.advance();
  unblock.resolve(); await dispatching; await competing; await f.development.tick();

  assert.equal(starts, 1);
  assert.deepEqual(interrupts, [{ threadId: admission.threadId, workspace: admission.workspace, turnId: admission.turnId }]);
  const [native] = await f.adapter.discover(admission, new AbortController().signal);
  assert.equal(native.phase, 'interrupted');
  assert.equal(state(f.store, task.id).turnId, admission.turnId);
  assert.equal(held(f.store, task.id), false);
  assert.deepEqual(await readdir(admission.workspace), []);
  assert.equal((await request(f.api, 'GET', `/v1/development-tasks/${task.id}`)).status, 404);
});

test('cleanup can use the late direct receipt after the controller times out', { timeout: 9000 }, async (t) => {
  const entered = Promise.withResolvers(), unblock = Promise.withResolvers();
  const f = await supervisionFixture(t, { adapter: ({ store, now }) => new class extends MockDevelopmentExecutor {
    async start(request, signal, guard) {
      const snapshot = await super.start(request, signal, guard);
      entered.resolve(snapshot); await unblock.promise; return snapshot;
    }
    async discover(query, signal) {
      // Workspace discovery has not learned of the admission yet. Reading its exact returned thread works.
      if (query.cancellation && !query.threadId) return [];
      return super.discover(query, signal);
    }
  }(store, now, 1000) });
  t.after(() => unblock.resolve());
  const session = f.chat.createSession({ kind: 'side' }), task = f.development.create(startInput(session.id));
  const dispatching = f.development.tick(), admitted = await entered.promise;
  await deleteSide(f, session.id);
  // The service timeout is deliberately unreferenced outside a running server.
  const keepAlive = setTimeout(() => {}, 6500);
  try { await dispatching; } finally { clearTimeout(keepAlive); }
  assert.ok(held(f.store, task.id));
  assert.equal(state(f.store, task.id).threadId, null);

  unblock.resolve(); await setImmediate(); await f.development.tick();
  const [native] = await f.adapter.discover(admitted, new AbortController().signal);
  assert.equal(native.phase, 'interrupted');
  assert.equal(native.receipts.length, 1);
  assert.equal(held(f.store, task.id), false);
});

test('SQLite reopen uses the accepted follow-up receipt to stop the new turn on the original thread', async (t) => {
  let accepted;
  const f = await supervisionFixture(t, { adapter: ({ store, now }) => new class extends MockDevelopmentExecutor {
    async continue(handle, instruction, signal, guard) {
      accepted = await super.continue(handle, instruction, signal, guard);
      throw new ExecutorFault('unknown');
    }
  }(store, now, 1000) });
  const session = f.chat.createSession({ kind: 'side' }), task = f.development.create(startInput(session.id));
  await f.development.tick(); f.advance(); await f.development.tick();
  const original = f.development.get(task.id);
  f.development.instruct(task.id, { sessionId: session.id, requestKey: 'follow-up', text: '继续核对虚构条目' });
  await f.development.tick();
  assert.equal(accepted.threadId, original.threadId);
  assert.notEqual(accepted.turnId, original.turnId);
  assert.equal(state(f.store, task.id).turnId, original.turnId);
  await deleteSide(f, session.id);
  await f.development.close();

  const reopened = new StateStore(f.config.dataDir, f.now);
  const adapter = new MockDevelopmentExecutor(reopened, f.now, 1000), next = new DevelopmentService(reopened, f.config, [adapter], [], f.now);
  try {
    assert.ok(held(reopened, task.id));
    await next.tick(); await next.tick();
    const [native] = await adapter.discover(accepted, new AbortController().signal);
    assert.equal(native.phase, 'interrupted');
    assert.equal(native.turnId, accepted.turnId);
    assert.equal(state(reopened, task.id).turnId, accepted.turnId);
    assert.equal(held(reopened, task.id), false);
    assert.equal(native.receipts.length, 2);
  } finally {
    await next.close(); reopened.close();
  }
});

test('cleanup waits for exact terminal evidence while replies are empty, ambiguous, mismatched or external', async (t) => {
  let admission, response = 'real', interrupts = 0;
  const f = await supervisionFixture(t, { adapter: ({ store, now }) => new class extends MockDevelopmentExecutor {
    async start(request, signal, guard) {
      admission = await super.start(request, signal, guard);
      throw new ExecutorFault('unknown');
    }
    async discover(query, signal) {
      if (!query.cancellation || response === 'real') return super.discover(query, signal);
      if (response === 'empty') return [];
      if (response === 'ambiguous') return [admission, { ...admission, threadId: 'another_thread' }];
      if (response === 'other-turn') return [{ ...admission, turnId: 'other_turn' }];
      return [{ ...admission, owned: false }];
    }
    async interrupt(handle, turnId, signal) {
      interrupts++; return super.interrupt(handle, turnId, signal);
    }
    finishExternally(snapshot) {
      return super.interrupt(snapshot, snapshot.turnId, new AbortController().signal);
    }
  }(store, now, 1000) });
  const side = f.chat.createSession({ kind: 'side' }), task = f.development.create(startInput(side.id));
  await f.development.tick(); await deleteSide(f, side.id);
  for (response of ['empty', 'ambiguous', 'other-turn', 'external']) {
    await f.development.tick();
    assert.ok(held(f.store, task.id), response);
    assert.equal(interrupts, 0);
  }
  response = 'real';
  await f.adapter.finishExternally(admission);
  await f.development.tick();
  assert.equal(interrupts, 0);
  assert.equal(held(f.store, task.id), false);
});

test('deleted queued work releases its reservation and known work cannot recreate a missing directory', async (t) => {
  const f = await supervisionFixture(t), queuedSide = f.chat.createSession({ kind: 'side' });
  const queuedTask = f.development.create(startInput(queuedSide.id, { workspace: 'queued-to-delete' }));
  const instruction = f.development.instructions(queuedTask.id)[0];
  f.store.db.prepare("UPDATE development_instructions SET status='cancelled' WHERE id=?").run(instruction.id);
  await deleteSide(f, queuedSide.id); await f.development.tick();
  assert.equal(f.store.db.prepare('SELECT status FROM development_instructions WHERE id=?').get(instruction.id).status, 'cancelled');
  assert.equal(held(f.store, queuedTask.id), false);

  const admittedSide = f.chat.createSession({ kind: 'side' });
  const admittedTask = f.development.create(startInput(admittedSide.id, { workspace: 'missing-to-delete' }));
  await f.development.tick();
  const workspace = join(f.config.workspaceDir, 'development', admittedTask.workspace);
  await rmdir(workspace);
  await deleteSide(f, admittedSide.id); await f.development.tick();
  await assert.rejects(readdir(workspace), { code: 'ENOENT' });
  assert.ok(held(f.store, admittedTask.id));
});
