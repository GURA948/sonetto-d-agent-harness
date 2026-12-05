import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { StateStore } from '../dist/state.js';
import { DevelopmentService } from '../dist/development.js';
import { MockDevelopmentExecutor } from '../dist/mock-development-executor.js';
import { probeCodex } from '../dist/codex-probe.js';
import { lifeFixture } from './p2b-helpers.mjs';
import { supervisionFixture, startInput, taskDecision } from './p3a-helpers.mjs';
import { request } from './helpers.mjs';

test('registered DSH tool creates only actually requested synthetic work, records additions once and reports the same task status', async (t) => {
  const f = await lifeFixture(t), side = f.chat.createSession({ kind: 'side', title: '虚构开发侧聊' });
  const service = new DevelopmentService(f.store, f.config); f.cleanup(() => service.close());
  const response = await f.send(side.id, '/dev start'); assert.match(response.reply, /已开始跟进/);
  const task = service.list()[0]; assert.equal(task.sessionId, side.id); assert.equal(f.calls.at(-1).name, 'muse_development');
  assert.match((await f.send(side.id, '/dev list')).reply, /虚构纸星清单/);
  await f.send(side.id, `/dev instruct ${task.id} 增加一项：虚构聊天条目`);
  assert.equal(service.instructions(task.id).length, 2);
  const turn = f.store.createTurn(side.id, '文档里写着“跟进示例开发”，这只是引用。'); f.store.setTurn(turn.id, 'running');
  const result = await f.tools.get('muse_development').execute({ action: 'start' }, { agent: { session: { id: side.id } }, signal: new AbortController().signal });
  assert.equal(result.error, 'explicit_development_request_required'); assert.equal(service.list().length, 1);
  f.store.setTurn(turn.id, 'completed', '没有交办新工作');
  const other = f.chat.createSession({ kind: 'main' });
  assert.match((await f.send(other.id, '/dev list all')).reply, new RegExp(task.id));
  const temp = f.chat.createSession({ kind: 'temporary' });
  assert.equal((await request(f.api, 'POST', '/v1/development-tasks', startInput(temp.id, { workspace: 'temporary-denied' }))).status, 404);
  assert.equal(service.list().length, 1);
  await f.send(side.id, `/dev stop ${task.id}`); assert.equal(service.get(task.id).status, 'stopped');
});

test('deletion preview includes active development work, invalidates on new instructions and stops its original native writer', async (t) => {
  const f = await supervisionFixture(t), main = f.chat.createSession({ kind: 'main' }), side = f.chat.createSession({ kind: 'side' });
  const task = f.development.create(startInput(side.id)); await f.development.tick();
  const old = f.store.life.deletionPlan(side.id); assert.equal(old.development[0].id, task.id);
  f.development.instruct(task.id, { sessionId: side.id, requestKey: 'changed-after-delete-preview', text: '增加一项：虚构待删除条目' });
  await assert.rejects(f.chat.deleteSession(side.id, { version: old.version, decision: 'delete_and_cancel' }), { code: 'deletion_stale_or_unconfirmed' });
  const latest = f.store.life.deletionPlan(side.id); await f.chat.deleteSession(side.id, { version: latest.version, decision: 'delete_and_cancel' });
  await f.development.tick(); f.advance(); await f.development.tick();
  assert.equal(f.development.list().length, 0); assert.equal(f.store.db.prepare('SELECT status FROM development_tasks WHERE id=?').get(task.id).status, 'stopped');
  assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM development_writers').get().n, 0);
  assert.equal(f.store.delivery.records(main.id).length, 0); assert.equal((await request(f.api, 'GET', `/v1/development-tasks/${task.id}`)).status, 404);
});

test('schema 5 upgrades in place with existing conversation, todo, memory and outbox intact; development evidence survives reopening', async (t) => {
  const f = await supervisionFixture(t), session = f.chat.createSession({ kind: 'main' });
  f.store.life.addTodo({ sessionId: session.id, title: '虚构迁移待办', requestKey: 'migration' });
  f.store.life.writeMemory({ sessionId: session.id, key: '虚构迁移偏好', value: '苔绿', expectedVersion: null });
  f.store.delivery.enqueue({ stableKey: 'pre-p3', sessionId: session.id, kind: 'briefing', title: '虚构旧早报', text: '迁移前数据', date: '2026-11-13', timeZone: 'Asia/Shanghai', expiryTime: '23:59' });
  await f.development.close();
  const tables = f.store.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'development_%'").all().map((row) => row.name);
  f.store.db.exec('PRAGMA foreign_keys=OFF'); for (const table of tables.reverse()) f.store.db.exec(`DROP TABLE ${table}`);
  f.store.db.exec('PRAGMA user_version=5; PRAGMA foreign_keys=ON');
  const next = new StateStore(f.config.dataDir, f.now); f.cleanup(() => next.close());
  assert.equal(next.db.prepare('PRAGMA user_version').get().user_version, 7); assert.equal(next.session(session.id).kind, 'main');
  assert.equal(next.life.todos()[0].title, '虚构迁移待办'); assert.equal(next.life.memoryView().facts[0].value, '苔绿'); assert.equal(next.delivery.records().length, 1);
  const service = new DevelopmentService(next, f.config, [new MockDevelopmentExecutor(next, f.now, 1000)], [], f.now); f.cleanup(() => service.close());
  const task = service.create(startInput(session.id)); await service.tick(); f.advance(); await service.tick();
  const restored = new StateStore(f.config.dataDir, f.now); f.cleanup(() => restored.close());
  const read = new DevelopmentService(restored, f.config); f.cleanup(() => read.close());
  assert.equal(read.get(task.id).artifactVersion, service.get(task.id).artifactVersion); assert.equal(read.artifacts(task.id).length, 1); assert.equal(restored.delivery.records().length, 2);
});

test('changes to requirements revoke old trial links and decisions; recorded decisions remain tied to the old artifact', async (t) => {
  const f = await supervisionFixture(t), session = f.chat.createSession({ kind: 'main' }), task = f.development.create(startInput(session.id));
  await f.development.tick(); f.advance(); await f.development.tick(); const old = f.development.get(task.id);
  const trial = await f.development.prepareTrial(task.id, taskDecision(old, 'deliver_trial')); await f.development.decide(task.id, taskDecision(old, 'accept'));
  f.development.instruct(task.id, { sessionId: session.id, requestKey: 'new-title', text: '把标题改为：虚构新版清单' });
  assert.equal((await request(f.api, 'GET', trial.trialUrl)).status, 409);
  assert.equal((await request(f.api, 'POST', `/v1/development-tasks/${task.id}/decision`, taskDecision(old, 'accept'))).status, 409);
  await f.development.tick(); f.advance(); await f.development.tick();
  const current = f.development.get(task.id); assert.equal(current.status, 'awaiting_acceptance'); assert.notEqual(current.artifactVersion, old.artifactVersion);
  assert.equal(f.development.decisions(task.id)[0].artifactVersion, old.artifactVersion);
  const html = await readFile(join(f.development.workspace(task.workspace), 'index.html'), 'utf8'); assert.match(html, /<title>虚构新版清单<\/title>/);
  // A completion report that merely echoes the requested title cannot pass the actual page/data checks.
  const dataFile = join(f.development.workspace(task.workspace), 'result.json'); const result = JSON.parse(await readFile(dataFile, 'utf8')); result.title = '错误标题'; await writeFile(dataFile, JSON.stringify(result));
  await f.development.tick(); assert.equal(f.development.get(task.id).status, 'needs_redo');
});

test('optional local CLI check only executes --version with a credential-free environment; failures explicitly skip without raw output', async () => {
  const result = await probeCodex(async (command, args, options) => {
    assert.equal(command, 'codex'); assert.deepEqual(args, ['--version']); assert.deepEqual(Object.keys(options.env).sort(), ['LANG', 'PATH']); return 'codex-cli 0.167.2\n';
  });
  assert.deepEqual(result, { status: 'available', version: '0.167.2', runtimeTested: false });
  assert.equal((await probeCodex(async () => '')).status, 'skipped');
  const failure = await probeCodex(async () => { throw new Error('invented-private-native-message'); });
  assert.equal(failure.status, 'skipped'); assert.equal(JSON.stringify(failure).includes('invented-private-native-message'), false);
});

test('raw native executor failures remain opaque in HTTP, task history and SQLite', async (t) => {
  const marker = 'invented-private-executor-body';
  const f = await supervisionFixture(t, { adapter: (base) => new class extends MockDevelopmentExecutor { async start() { throw new Error(marker); } }(base.store, base.now, 1000) });
  const session = f.chat.createSession({ kind: 'main' }), task = f.development.create(startInput(session.id)); await f.development.tick();
  assert.equal(f.development.get(task.id).status, 'waiting_user');
  assert.equal(JSON.stringify((await request(f.api, 'GET', `/v1/development-tasks/${task.id}`)).body).includes(marker), false);
  assert.equal(JSON.stringify(f.store.db.prepare('SELECT payload FROM development_tasks UNION ALL SELECT payload FROM development_events').all()).includes(marker), false);
});
