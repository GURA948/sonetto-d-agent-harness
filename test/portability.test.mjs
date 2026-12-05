import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir, symlink, link, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { zipSync } from 'fflate';
import { portabilityFixture } from './p4a-helpers.mjs';
import { startInput, taskDecision } from './p3a-helpers.mjs';
import { enableMonitor } from './p2d-helpers.mjs';
import { confirmTable, enableReminder } from './p2c-helpers.mjs';
import { request, rawRequest } from './helpers.mjs';
import { StateStore } from '../dist/state.js';
import { initializeProjectHarnessSchema } from '../dist/project-harness-schema.js';
import { FileService } from '../dist/files.js';
import { SyncService } from '../dist/sync.js';
import { ConversationService } from '../dist/conversation.js';
import { createLogger } from '../dist/logger.js';
import { PortabilityService } from '../dist/portability.js';
import { sampleFiles } from '../dist/sample-files.js';
import { hashBytes, readZip, verifyArchive, makeArchive } from '../dist/safe-archive.js';

test('files: five locally generated formats preview and download identical versioned originals from chat, including restart', async (t) => {
  const f = await portabilityFixture(t), session = f.store.createSession();
  const turn = f.chat.send(session.id, '虚构文件演练'); await f.chat.settled();
  const result = await request(f.api, 'POST', '/v1/files/samples', { sessionId: session.id, turnId: turn.id, decision: 'create_samples' });
  assert.equal(result.status, 201); assert.equal(result.body.files.length, 5);
  const expected = ['native', 'document', 'table', 'native', 'slides'];
  for (const [i, file] of result.body.files.entries()) {
    const preview = await request(f.api, 'GET', `/v1/files/${file.id}/preview?version=${file.version}`);
    assert.equal(preview.body.content.mode, expected[i]); assert.equal(preview.body.file.turnId, turn.id);
    const original = await rawRequest(f.api, 'GET', preview.body.downloadUrl);
    assert.equal(hashBytes(original.bytes), file.version); assert.deepEqual(original.bytes, sampleFiles()[i].bytes);
    assert.match(original.headers['content-disposition'], /attachment/);
    assert.equal((await request(f.api, 'GET', `/v1/files/${file.id}/preview?version=old`)).status, 409);
    if (file.kind === 'xlsx') assert.deepEqual(preview.body.content.sheets[0].rows[1], ['青绿纸片', '12']);
  }
  const next = new StateStore(f.config.dataDir, f.now); f.cleanup(() => next.close());
  assert.equal(next.db.prepare('SELECT COUNT(*) AS n FROM delivered_files').get().n, 5);
  assert.equal((await request(f.api, 'POST', '/v1/files/samples', { sessionId: session.id, turnId: turn.id, decision: 'create_samples' })).body.files.length, 5);
  assert.equal(f.files.list().length, 5);
});

test('files: unavailable Office preview retains original; MIME mismatch, paths, symlink/hardlink and cross-session sources fail closed', async (t) => {
  const f = await portabilityFixture(t), a = f.store.createSession(), b = f.store.createSession(), turn = f.store.createTurn(b.id, '虚构他处附件');
  assert.throws(() => f.files.add({ sessionId: a.id, turnId: turn.id, name: 'a.txt', bytes: Buffer.from('fiction') }), /file_source_mismatch/);
  for (const name of ['../unsafe.txt', 'x.svg', '.env', 'a.pdf']) assert.throws(() => f.files.add({ sessionId: a.id, name, bytes: Buffer.from('<script>fiction</script>') }));
  const file = f.files.add({ sessionId: a.id, name: 'fiction.doc', bytes: Buffer.from('invented legacy document') });
  assert.equal(f.files.preview(file.id, file.version).content.mode, 'unavailable');
  assert.deepEqual(f.files.get(file.id, file.version).bytes, Buffer.from('invented legacy document'));
  await writeFile(join(f.files.directory(), 'another'), 'invented');
  await import('node:fs/promises').then((fs) => fs.unlink(join(f.files.directory(), file.version)));
  await symlink('another', join(f.files.directory(), file.version));
  assert.throws(() => f.files.get(file.id, file.version));
  await import('node:fs/promises').then((fs) => fs.unlink(join(f.files.directory(), file.version)));
  await link(join(f.files.directory(), 'another'), join(f.files.directory(), file.version));
  assert.throws(() => f.files.get(file.id, file.version), /file_path_unsafe/);
});

test('export: exact selected turns plus linked originals are readable offline; temporary and forgotten text stay outside', async (t) => {
  const f = await portabilityFixture(t), a = f.store.createSession(), b = f.store.createSession();
  const one = f.chat.send(a.id, '虚构选择的这一段'); await f.chat.settled();
  f.chat.send(a.id, '虚构未选择的另一段'); await f.chat.settled();
  f.chat.send(b.id, '虚构其他会话'); await f.chat.settled();
  const temporary = f.chat.createSession({ kind: 'temporary' }); f.chat.send(temporary.id, 'TEMP-INVENTED-883'); await f.chat.settled();
  const samples = f.files.samples({ sessionId: a.id, turnId: one.id, decision: 'create_samples' });
  const fact = f.store.life.writeMemory({ sessionId: a.id, key: '虚构标记', value: '虚构选择的', sourceTurnId: one.id, expectedVersion: null }); f.store.life.forget(fact.key, fact.version);
  const archive = f.portability.export({ selection: { kind: 'conversation', sessionId: a.id, turnIds: [one.id] } });
  const { files, manifest } = verifyArchive(f.portability.download(archive.id, archive.version).bytes, 'export');
  const html = files['chat.html'].toString();
  assert.match(html, /\[已更正或忘记\]/); for (const value of ['虚构选择的', '虚构未选择的另一段', '虚构其他会话', 'TEMP-INVENTED-883']) assert.ok(!html.includes(value));
  assert.equal(manifest.details.turns, 1); assert.equal(manifest.details.files, 5);
  for (const file of samples) assert.ok(html.includes(file.id));
  assert.throws(() => f.portability.export({ selection: { kind: 'conversation', sessionId: a.id, turnIds: [f.store.turns(b.id)[0].id] } }), /invalid_export_scope/);
  assert.throws(() => f.portability.export({ selection: { kind: 'conversation', sessionId: temporary.id } }), /session_not_found/);
});

test('project export captures actual delivered task originals and chat; new artifact versions cannot use an old capture request', async (t) => {
  const f = await portabilityFixture(t), session = f.store.createSession(), row = f.development.create(startInput(session.id));
  await f.development.tick(); f.advance(); await f.development.tick();
  const task = f.development.get(row.id); await f.development.prepareTrial(row.id, taskDecision(task, 'deliver_trial'));
  const files = await f.files.captureTask(row.id, task.artifactVersion, task.targetRevision); assert.equal(files.length, 2);
  const archive = f.portability.export({ selection: { kind: 'project', taskId: row.id } });
  const verified = verifyArchive(f.portability.download(archive.id, archive.version).bytes, 'export');
  assert.equal(verified.manifest.details.selection.taskId, row.id);
  for (const file of files) assert.ok(Object.values(verified.files).some((bytes) => hashBytes(bytes) === file.version));
  const beforeChange = f.development.get(row.id);
  f.development.changeTarget(row.id, { sessionId: session.id, version: beforeChange.version, target: '虚构的另一个试用目标', decision: 'change_trial_target' });
  await f.development.tick();
  const retargeted = f.development.get(row.id);
  assert.notEqual(retargeted.artifactVersion, task.artifactVersion);
  await f.development.prepareTrial(row.id, taskDecision(retargeted, 'deliver_trial'));
  assert.throws(() => f.portability.export({ selection: { kind: 'project', taskId: row.id } }), /development_trial_not_ready/);
  const deliveredAgain = await f.files.captureTask(row.id, retargeted.artifactVersion, retargeted.targetRevision);
  assert.equal(deliveredAgain.find((file) => file.name === 'index.html').id, files.find((file) => file.name === 'index.html').id);
  const retargetedExport = f.portability.export({ selection: { kind: 'project', taskId: row.id } });
  assert.equal(verifyArchive(f.portability.download(retargetedExport.id, retargetedExport.version).bytes, 'export').manifest.details.files, 2);
  f.development.instruct(row.id, { sessionId: session.id, requestKey: 'new-version', text: '增加一项：虚构新纸片' });
  await assert.rejects(f.files.captureTask(row.id, task.artifactVersion, task.targetRevision), /development_artifact_stale/);
  assert.throws(() => f.portability.export({ selection: { kind: 'project', taskId: row.id } }), /development_trial_not_ready/);
});

test('backup: all P1–P3 tables, memory versions, originals, workspace and settings restore into isolated directories with execution paused', async (t) => {
  const f = await portabilityFixture(t), session = f.store.createSession();
  const turn = f.chat.send(session.id, '虚构完整恢复演练'); await f.chat.settled();
  const literal = f.store.createTurn(session.id, '虚构备注，保留 @workspace 这段原文');
  f.store.setTurn(literal.id, 'completed', '虚构回复');
  f.store.db.prepare('INSERT INTO turn_dsh_boundaries VALUES(?,?,?,?,?,?,?,?)').run(literal.id, 'local-runtime', 'local-context', 'local-message', 0, 1, 2, 3);
  f.store.life.addTodo({ sessionId: session.id, title: '虚构未完成事项', requestKey: 'carry' });
  f.store.life.writeMemory({ sessionId: session.id, key: '纸色', value: '虚构青绿', expectedVersion: null });
  const first = f.store.life.memory('纸色'); f.store.life.writeMemory({ sessionId: session.id, key: first.key, value: '虚构暖白', expectedVersion: first.version });
  confirmTable(f.imports, session.id); enableReminder(f.reminders, session.id); enableMonitor(f.monitors, session.id); await f.monitors.tick();
  await f.briefings.tick(); await f.worker.tick();
  const task = f.development.create(startInput(session.id)); await f.development.tick(); f.advance(); await f.development.tick();
  const checked = f.development.get(task.id); await f.development.prepareTrial(task.id, taskDecision(checked, 'deliver_trial')); await f.files.captureTask(task.id, checked.artifactVersion, checked.targetRevision);
  f.files.samples({ sessionId: session.id, turnId: turn.id, decision: 'create_samples' });
  const backup = f.portability.backup(), bytes = f.portability.download(backup.id, backup.version).bytes, verified = verifyArchive(bytes, 'backup');
  const packed = JSON.parse(verified.files['data/state.json']);
  assert.deepEqual(Object.keys(packed.tables).sort(), f.store.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT IN ('phone_installations','phone_write_journal','approval_hms_registrations','approval_hms_preferences','approval_push_revocations','turn_dsh_boundaries','turn_fork_requests','turn_fork_bindings','connector_session_bindings','connector_openbao_grants')").all().map((row) => row.name).sort());
  assert.equal(packed.tables.connector_session_bindings, undefined);
  assert.equal(packed.tables.connector_openbao_grants, undefined);
  assert.equal(packed.tables.turn_dsh_boundaries, undefined);
  assert.ok(packed.tables.memory_revisions.length >= 2); assert.ok(packed.tables.monitor_hits.length); assert.ok(packed.tables.development_artifacts.length);
  assert.ok(!verified.files['data/state.json'].toString().includes(f.config.workspaceDir));
  assert.equal(packed.tables.development_tasks[0].workspace, '@workspace/development/paper-star');
  assert.equal(JSON.parse(packed.tables.development_mock_runs[0].payload).workspace, '@workspace/development/paper-star');
  const restored = f.portability.restore({ archiveBase64: bytes.toString('base64'), decision: 'restore_isolated' });
  const targetDir = join(f.config.dataDir, restored.directory), target = new StateStore(targetDir, f.now); f.cleanup(() => target.close());
  assert.equal(target.db.prepare('SELECT COUNT(*) AS n FROM connector_session_bindings').get().n, 0);
  assert.equal(target.db.prepare('SELECT COUNT(*) AS n FROM connector_openbao_grants').get().n, 0);
  assert.equal(target.db.prepare('SELECT COUNT(*) AS n FROM turn_dsh_boundaries').get().n, 0);
  assert.equal(target.db.prepare('SELECT COUNT(*) AS n FROM approval_hms_registrations').get().n, 0);
  assert.equal(target.db.prepare('SELECT COUNT(*) AS n FROM approval_hms_preferences').get().n, 0);
  assert.equal(target.db.prepare('SELECT COUNT(*) AS n FROM approval_push_revocations').get().n, 0);
  assert.equal(restored.counts.files, 7); assert.equal(restored.counts.tasks, 1); assert.equal(restored.paused, true); assert.match(restored.needsLogin[0], /重新登录/);
  assert.equal(target.life.memory('纸色').value, '虚构暖白'); assert.equal(target.life.todos().length, 1);
  assert.equal(target.permissions.list().some((row) => row.granted), false);
  assert.equal(target.db.prepare('SELECT status FROM development_tasks').get().status, 'waiting_user');
  assert.equal(target.turn(literal.id).message, literal.message);
  const restoredWorkspace = join(targetDir, 'workspace', 'development', 'paper-star');
  assert.equal(target.db.prepare('SELECT workspace FROM development_tasks').get().workspace, restoredWorkspace);
  const mockRun = target.db.prepare('SELECT workspace,payload FROM development_mock_runs').get();
  assert.equal(mockRun.workspace, restoredWorkspace);
  assert.equal(JSON.parse(mockRun.payload).workspace, restoredWorkspace);
  assert.equal(target.db.prepare('SELECT COUNT(*) AS n FROM delivery_outbox WHERE status IN (\'pending\',\'attempting\',\'accepted\')').get().n, 0);
  assert.equal(target.db.prepare('PRAGMA foreign_key_check').all().length, 0);
  for (const file of f.files.list()) assert.equal(hashBytes(await readFile(join(targetDir, 'files', file.version))), file.version);
  assert.ok(existsSync(join(targetDir, 'workspace', 'development', 'paper-star', 'index.html')));
  assert.equal(f.development.get(task.id).status, 'awaiting_acceptance');
  assert.ok(!restored.directory.startsWith('/'));
});

test('restore: later forgetting, deletion and revocation win over a previously downloaded backup; files cannot resurrect forgotten values', async (t) => {
  const f = await portabilityFixture(t), main = f.store.createSession(), side = f.store.createSession();
  const fact = f.store.life.writeMemory({ sessionId: main.id, key: '虚构旧事实', value: 'OLD-INVENTED-772', expectedVersion: null });
  f.files.add({ sessionId: main.id, name: 'invented.txt', bytes: Buffer.from('OLD-INVENTED-772') });
  const backup = f.portability.tick(), bytes = f.portability.download(backup.id, backup.version).bytes;
  f.store.life.forget(fact.key, fact.version);
  const plan = f.store.life.deletionPlan(side.id); f.store.life.deleteSession(side.id, plan.version, 'delete_and_cancel');
  const grant = f.store.permissions.get('site:fixture-price'); f.store.permissions.change(grant.scope, { version: grant.version, decision: 'revoke' });
  assert.throws(() => f.portability.download(backup.id, backup.version), /archive_stale/);
  const restored = f.portability.restore({ archiveBase64: bytes.toString('base64'), decision: 'restore_isolated' });
  const target = new StateStore(join(f.config.dataDir, restored.directory), f.now); f.cleanup(() => target.close());
  assert.equal(target.life.memories().length, 0); assert.equal(target.life.memory(fact.key).status, 'forgotten');
  assert.throws(() => target.session(side.id), /session_not_found/); assert.equal(target.permissions.get(grant.scope).granted, 0);
  assert.equal(target.db.prepare('SELECT COUNT(*) AS n FROM delivered_files').get().n, 0);
  assert.equal(restored.withheldCount, 1);
  const fresh = f.portability.tick(), freshBytes = f.portability.download(fresh.id, fresh.version).bytes;
  assert.notEqual(fresh.id, backup.id, 'replace an invalidated daily copy on the same date');
  assert.equal(fresh.dailyDate, backup.dailyDate);
  assert.equal(f.portability.tick().id, fresh.id, 'keep one downloadable daily snapshot');
  const text = Object.values(verifyArchive(freshBytes, 'backup').files).map((bytes) => bytes.toString()).join('');
  assert.ok(!text.includes('OLD-INVENTED-772'));
});

test('backup keeps branch history links but never restores local fork execution receipts', async t => {
  const f = await portabilityFixture(t), parent = f.store.createSession(), child = f.store.createSession();
  const turn = f.store.createTurn(parent.id, 'branch source');
  f.store.setTurn(turn.id, 'completed', 'source reply');
  f.store.db.prepare('INSERT INTO conversation_branches VALUES(?,?,?,?,?)').run(child.id, parent.id, turn.id, 1, 0);
  f.store.db.prepare('INSERT INTO turn_fork_requests VALUES(?,?,?,?,?,?,?,?,?,?)').run(
    'request', parent.id, turn.id, 'local-runtime', '{}', 'null', 'unknown', Date.now(), 'after', 0);
  initializeProjectHarnessSchema(f.store.db);
  f.store.db.prepare('INSERT INTO harness_workbench_stop_commands VALUES(?,?,?,?,?,?)')
    .run('stop-command', 'user:fixture', parent.id, 'fixture-project', turn.id, 'stoppedByCommand');
  f.store.db.prepare('INSERT INTO harness_completed_display_reasoning VALUES(?,?,?,?,?,?,?,?,?,?)')
    .run(turn.id,parent.id,'fixture-project','Sonetto','fixture-pairing','session-version',1,'context','row','local thought');
  f.store.db.prepare(`INSERT INTO harness_guide_jobs(job,lease,session,project,instance,context,lastSeen)
    VALUES(?,?,?,?,?,?,?)`).run(turn.id,'lease',parent.id,'fixture-project','instance','context',Date.now());
  f.store.db.prepare(`INSERT INTO harness_guide_commands(commandId,job,actor,message,fingerprint,admittedAt,state)
    VALUES(?,?,?,?,?,?,?)`).run('guide-command',turn.id,'user:fixture','approved local text','fingerprint',Date.now(),'queued');
  f.store.db.prepare(`INSERT INTO harness_guide_queue_admissions VALUES(?,2,'context',NULL,NULL,3)`).run('guide-command');
  f.store.db.exec('UPDATE harness_queue_admission_order SET lastOrder=2');
  f.store.db.prepare(`INSERT INTO harness_queue_stop_attempts(job,lease,actor,sessionId,project,context,generation,launchNonce,exited)
    VALUES(?,?,?,?,?,?,NULL,?,1)`)
    .run(turn.id,'worker-lease','user:fixture',parent.id,'fixture-project','context','old-launch');
  f.store.db.prepare(`INSERT INTO harness_queue_stop_batches VALUES(?,?,?,?,1)`)
    .run('stop-command',turn.id,'worker-lease','queue-version');
  f.store.db.prepare(`INSERT INTO harness_queue_stop_members VALUES(?,?)`).run('stop-command','queue-command');
  f.store.db.prepare(`INSERT INTO harness_queue_resume_commands VALUES(?,?,?,?)`)
    .run('resume-action','stop-command','previous-version','queue-version');
  f.store.db.prepare(`INSERT INTO harness_queue_commands
    (commandId,actor,sessionId,project,foregroundExecutionId,message,fingerprint,context,admittedAt,admissionOrder,state)
    VALUES(?,?,?,?,?,?,?,?,?,1,'queued')`)
    .run('queue-command','user:fixture',parent.id,'fixture-project',turn.id,'approved queue text','fingerprint','context',Date.now());
  f.store.db.prepare(`INSERT INTO harness_queue_item_edits(commandId,revision,text,lockId,editorId,clientId) VALUES(?,2,?,?,?,?)`)
    .run('queue-command','local effective queue text','original-edit-lock','fixture-editor','fixture-client');
  f.store.db.prepare(`INSERT INTO harness_queue_send_now_commands
    (commandId,sessionId,project,stopId,lease,launchNonce,autoDrain,waitUntil,state) VALUES(?,?,?,?,?,?,1,?,'waitingForExit')`)
    .run('send-now-command',parent.id,'fixture-project','stop-command','worker-lease','old-launch',Date.now());
  const backup = f.portability.backup(), bytes = f.portability.download(backup.id, backup.version).bytes;
  const packed = JSON.parse(verifyArchive(bytes, 'backup').files['data/state.json']);
  assert.equal(packed.tables.conversation_branches.length, 1);
  assert.equal(packed.tables.turn_fork_requests, undefined);
  assert.equal(packed.tables.harness_workbench_stop_commands, undefined);
  assert.equal(packed.tables.harness_completed_display_reasoning, undefined);
  assert.equal(packed.tables.harness_guide_jobs, undefined);
  assert.equal(packed.tables.harness_guide_commands, undefined);
  assert.equal(packed.tables.harness_guide_queue_admissions, undefined);
  assert.equal(packed.tables.harness_queue_commands, undefined);
  assert.equal(packed.tables.harness_queue_admission_order, undefined);
  assert.equal(packed.tables.harness_queue_item_edits, undefined);
  const localStopTables=['harness_queue_stop_attempts','harness_queue_stop_batches','harness_queue_stop_members',
    'harness_queue_resume_commands','harness_queue_send_now_commands'];
  for (const name of localStopTables) assert.equal(packed.tables[name],undefined);
  const receipt = f.portability.restore({ archiveBase64: bytes.toString('base64'), decision: 'restore_isolated' });
  const restored = new StateStore(join(f.config.dataDir, receipt.directory), f.now); f.cleanup(() => restored.close());
  assert.equal(restored.db.prepare('SELECT parentSessionId FROM conversation_branches WHERE sessionId=?').get(child.id).parentSessionId, parent.id);
  assert.equal(restored.db.prepare('SELECT COUNT(*) n FROM turn_fork_requests').get().n, 0);
  assert.equal(restored.db.prepare('SELECT COUNT(*) n FROM harness_workbench_stop_commands').get().n, 0);
  assert.equal(restored.db.prepare('SELECT COUNT(*) n FROM harness_completed_display_reasoning').get().n, 0);
  assert.equal(restored.db.prepare('SELECT COUNT(*) n FROM harness_guide_jobs').get().n, 0);
  assert.equal(restored.db.prepare('SELECT COUNT(*) n FROM harness_guide_commands').get().n, 0);
  assert.equal(restored.db.prepare('SELECT COUNT(*) n FROM harness_guide_queue_admissions').get().n, 0);
  assert.equal(restored.db.prepare('SELECT COUNT(*) n FROM harness_queue_commands').get().n, 0);
  assert.equal(restored.db.prepare('SELECT lastOrder FROM harness_queue_admission_order WHERE id=1').get().lastOrder, 0);
  assert.equal(restored.db.prepare('SELECT COUNT(*) n FROM harness_queue_item_edits').get().n, 0);
  for (const name of localStopTables) assert.equal(restored.db.prepare(`SELECT COUNT(*) n FROM ${name}`).get().n,0);
  assert.equal(restored.db.prepare('PRAGMA foreign_key_check').all().length, 0);
});

test('restore: an older local copy cannot undo the newer backup’s forget and deletion records', async (t) => {
  const older = await portabilityFixture(t), current = await portabilityFixture(t);
  const session = older.store.createSession({ kind: 'main' });
  const turn = older.chat.send(session.id, 'SYNTHETIC-OLD-LOCAL-149'); await older.chat.settled();
  const memory = older.store.life.writeMemory({ sessionId: session.id, key: '虚构较旧本地记号', value: turn.message, sourceTurnId: turn.id, expectedVersion: null });
  new SyncService(older.store, older.chat, older.now).editTurn(turn.id, { version: older.chat.turn(turn.id).messageVersion, message: 'SYNTHETIC-OLDER-EDIT-149' });
  const imported = older.portability.backup();
  const copy = current.portability.restore({ archiveBase64: older.portability.download(imported.id, imported.version).bytes.toString('base64'), decision: 'restore_isolated' });
  current.advance(1000);
  const dataDir = join(current.config.dataDir, copy.directory);
  const next = new StateStore(dataDir, current.now); current.cleanup(() => next.close());
  const chat = new ConversationService(next, { async close() {}, async run() { assert.fail('restoring does not run chat'); } }, createLogger([], () => {}));
  const nextPortability = new PortabilityService(next, { ...current.config, workspaceDir: join(dataDir, 'workspace') }, new FileService(next), current.now);
  next.life.forget(memory.key, next.life.memory(memory.key).version);
  new SyncService(next, chat, current.now).editTurn(turn.id, { version: chat.turn(turn.id).messageVersion, decision: 'delete_message' }, true);
  const backup = nextPortability.backup();
  const recovered = older.portability.restore({ archiveBase64: nextPortability.download(backup.id, backup.version).bytes.toString('base64'), decision: 'restore_isolated' });
  const result = new StateStore(join(older.config.dataDir, recovered.directory), older.now);
  older.cleanup(() => result.close());
  assert.equal(result.life.memory(memory.key).status, 'forgotten');
  assert.equal(result.turns(session.id).length, 0);
  assert.ok(older.store.life.memory(memory.key).value, 'the isolated restore does not change the live copy');
});

test('restore: invalid checksums, unknown schema, archive paths and failed imports never modify the current data or publish partial targets', async (t) => {
  const f = await portabilityFixture(t), session = f.store.createSession(), backup = f.portability.backup(), bytes = f.portability.download(backup.id, backup.version).bytes;
  const content = verifyArchive(bytes, 'backup'), payload = JSON.parse(content.files['data/state.json']);
  const attempt = (raw) => assert.throws(() => f.portability.restore({ archiveBase64: Buffer.from(raw).toString('base64'), decision: 'restore_isolated' }));
  const damaged = Buffer.from(bytes); damaged[60] ^= 255; attempt(damaged);
  attempt(zipSync({ '../outside': Buffer.from('invented') }));
  const changed = { ...content.files }; delete changed['manifest.json']; payload.schemaVersion = 99; changed['data/state.json'] = Buffer.from(JSON.stringify(payload)); attempt(makeArchive('backup', changed, {}, f.now()));
  payload.schemaVersion = 7; payload.tables.todos.push({ id: 'bad' }); changed['data/state.json'] = Buffer.from(JSON.stringify(payload)); attempt(makeArchive('backup', changed, {}, f.now()));
  assert.equal(f.store.session(session.id).id, session.id);
  const directory = join(f.config.dataDir, 'restore-tests'); assert.equal(existsSync(directory), false);
  // A checksum-valid but foreign-key-invalid package reaches the stage and is rolled back.
  payload.tables.todos = []; payload.tables.turns.push({ id: 'broken', sessionId: 'missing', status: 'completed', message: 'invented', reply: null, createdAt: 1, updatedAt: 1 });
  changed['data/state.json'] = Buffer.from(JSON.stringify(payload)); attempt(makeArchive('backup', changed, {}, f.now()));
  assert.deepEqual(await readdir(directory), []); assert.equal(f.store.turns(session.id).length, 0);
});

test('daily snapshots: once per configured local day including restart, failed unsafe workspace snapshots do not leave an archive', async (t) => {
  const f = await portabilityFixture(t); f.store.createSession(); const a = f.portability.tick(); assert.equal(f.portability.tick().id, a.id);
  f.advance(86400000); const b = f.portability.tick(); assert.notEqual(a.id, b.id); assert.equal(f.portability.list().length, 2);
  await mkdir(join(f.config.workspaceDir, 'unsafe')); await symlink(f.config.timetableFile, join(f.config.workspaceDir, 'unsafe', 'link.json'));
  assert.throws(() => f.portability.backup(), /backup_unsafe_file/); assert.equal(f.portability.list().length, 2);
});

test('a failed restore receipt leaves the live database and published copy list unchanged', async (t) => {
  const f = await portabilityFixture(t);
  f.store.createSession();
  const backup = f.portability.backup();
  const bytes = f.portability.download(backup.id, backup.version).bytes;
  f.store.db.exec("CREATE TRIGGER test_restore_receipt_failure BEFORE INSERT ON restore_receipts BEGIN SELECT RAISE(ABORT, 'fixture failure'); END");
  assert.throws(() => f.portability.restore({ archiveBase64: bytes.toString('base64'), decision: 'restore_isolated' }), /restore_failed/);
  assert.deepEqual(await readdir(join(f.config.dataDir, 'restore-tests')), []);
  assert.equal(f.store.sessions().length, 1);
  assert.deepEqual(f.portability.receipts(), []);
});

test('daily snapshot admits a normal file over four MiB and a later failure does not block the service', async (t) => {
  const f = await portabilityFixture(t);
  const path = join(f.config.workspaceDir, 'synthetic-large.dat');
  const largeSample = Buffer.alloc(5 * 1024 * 1024, 65);
  await writeFile(path, largeSample);
  const archived = f.portability.tick();
  assert.equal(archived.details.workspaceFiles, 1);
  f.advance(86400000);
  await writeFile(path, Buffer.alloc(33 * 1024 * 1024, 65));
  assert.doesNotThrow(() => f.portability.start());
  f.cleanup(() => f.portability.close());
  assert.ok(f.portability.backupIssue());
  assert.equal(f.portability.list().length, 1);
  assert.ok(f.store.createSession().id);
  f.portability.close();
  await writeFile(path, Buffer.from('synthetic recovery'));
  f.portability.start();
  assert.equal(f.portability.backupIssue(), null);
  assert.equal(f.portability.list().length, 2);
});

test('project v7 backups restore into an unconfigured installation with isolated ownership and paused workers', async t => {
  const source=await portabilityFixture(t), receiver=await portabilityFixture(t);
  const {ProjectHarnessChat}=await import('../dist/project-harness-chat.js');
  const {randomUUID}=await import('node:crypto');
  const project='Project backup',env={MUSE_HARNESS_PROJECT:project,MUSE_HARNESS_VERTIN_TOKEN:randomUUID(),MUSE_HARNESS_SONETTO_TOKEN:randomUUID()};
  const chat=ProjectHarnessChat.configured(source.store,env);
  const roots=chat.ensureProject(project).sessions;
  const task=chat.createTask(roots.Vertin,randomUUID(),'a'.repeat(64)).session;
  const planRequest=randomUUID(),planFingerprint='b'.repeat(64);
  const plan=chat.createTask(roots.Vertin,planRequest,planFingerprint,'1',undefined,true).session;
  const turn=chat.send(task,'current work',randomUUID());
  assert.equal(chat.claim('Vertin',project,randomUUID()).job.id,turn.id);
  const ordinary=receiver.portability.backup();
  const ordinaryBytes=receiver.portability.download(ordinary.id,ordinary.version).bytes;
  const restore=(service,bytes)=>service.restore({archiveBase64:bytes.toString('base64'),decision:'restore_isolated'});
  assert.equal(restore(source.portability,ordinaryBytes).paused,true);
  const archive=source.portability.backup();
  const bytes=source.portability.download(archive.id,archive.version).bytes;
  const files={...verifyArchive(bytes,'backup').files};
  delete files['manifest.json'];
  const changed=change=>{
    const state=JSON.parse(files['data/state.json']);
    change(state.tables);
    return makeArchive('backup',{...files,'data/state.json':Buffer.from(JSON.stringify(state))},{},source.now());
  };
  for(const invalid of [
    x=>{x.harness_project_tasks[0].planEnabled=2;},x=>{x.harness_project_tasks[0].planEnabled=null;},
    x=>{x.harness_project_tasks[0].planEnabled='0';},x=>{delete x.harness_project_tasks[0].state;},
    x=>{x.harness_project_tasks[0].unknown=0;},x=>{x.harness_project_tasks[0].root=roots.Sonetto;},
    x=>{x.harness_jobs[0].project='other';},x=>{x.unknown_table=[];},x=>{delete x.harness_activity;},
  ]) assert.throws(()=>restore(receiver.portability,changed(invalid)),{code:'backup_data_invalid'});
  assert.equal(existsSync(join(receiver.config.dataDir,'restore-tests')),false);
  for(const [input,expected] of [[bytes,1],[changed(x=>{for(const row of x.harness_project_tasks) delete row.planEnabled;}),0]]) {
    const receipt=restore(receiver.portability,input);
    assert.equal(receipt.paused,true);
    const recovered=new StateStore(join(receiver.config.dataDir,receipt.directory),source.now);
    try {
      const row=recovered.db.prepare('SELECT * FROM harness_project_tasks WHERE session=?').get(plan);
      assert.deepEqual([row.root,row.request,row.fingerprint,row.planEnabled],[roots.Vertin,planRequest,planFingerprint,expected]);
      assert.equal(recovered.turn(turn.id).status,'interrupted');
      assert.equal(recovered.db.prepare('SELECT lease FROM harness_jobs WHERE id=?').get(turn.id).lease,null);
      const reopened=ProjectHarnessChat.configured(recovered,env);
      assert.equal(reopened.claim('Vertin',project,randomUUID()).job,null);
      assert.equal(reopened.createTask(roots.Vertin,planRequest,planFingerprint,'1',undefined,!!expected).session,plan);
    } finally {recovered.close();}
  }
  assert.equal(source.store.turn(turn.id).status,'running');
  assert.equal(receiver.store.db.prepare("SELECT name FROM sqlite_schema WHERE name='harness_chats'").get(),undefined);
});

test('owned project selections resolve from public source text and portable references expire with their source',async t=>{
  const f=await portabilityFixture(t),receiver=await portabilityFixture(t);
  const {randomUUID}=await import('node:crypto');
  const {ProjectHarnessChat}=await import('../dist/project-harness-chat.js');
  const project='Selection archive',env={MUSE_HARNESS_PROJECT:project,MUSE_HARNESS_VERTIN_TOKEN:randomUUID(),MUSE_HARNESS_SONETTO_TOKEN:randomUUID()};
  const chat=ProjectHarnessChat.configured(f.store,env),root=chat.ensureProject(project).sessions.Vertin;
  const task=chat.createTask(root,randomUUID(),'a'.repeat(64)).session;
  const other=chat.createTask(root,randomUUID(),'b'.repeat(64)).session;
  const worker=randomUUID(),src=chat.send(task,'Pick the green needle',randomUUID());
  assert.equal(chat.claim('Vertin',project,worker).job.id,src.id);
  chat.update('Vertin',src.id,{worker,seq:1,kind:'completed',text:'done'});
  const selection={kind:'projectUserSelection',source:src.id,text:'green needle',comment:'annotated here'};
  const send=(session,ref)=>chat.submit(session,'Explain.',randomUUID(),undefined,undefined,ref);
  assert.throws(()=>send(other,selection),{code:'project_quote_unavailable'});
  assert.throws(()=>send(root,selection),{code:'project_quote_unsupported'});
  const target=send(task,selection);
  assert.equal(chat.workbench(task).turns.at(-1).userSelection,undefined);
  assert.equal(chat.workbench(task,undefined,false,undefined,true).turns.at(-1).userSelection.comment,selection.comment);
  const pack=()=>{const b=f.portability.backup();return f.portability.download(b.id,b.version).bytes};
  const archive=pack(),data=JSON.parse(verifyArchive(archive,'backup').files['data/state.json']);
  assert.equal(data.tables.harness_project_text_selections,undefined);
  const rows=data.tables.harness_user_selections;
  assert.equal(rows.length,1);assert.equal(rows[0].source,src.id);assert.equal(rows[0].turn,target.id);
  assert.equal(JSON.stringify(rows).includes(selection.text),false);
  const receipt=receiver.portability.restore({decision:'restore_isolated',archiveBase64:archive.toString('base64')});
  const recovered=new StateStore(join(receiver.config.dataDir,receipt.directory));
  try {
    const reopened=ProjectHarnessChat.configured(recovered,env);
    assert.equal(reopened.workbench(task,undefined,false,undefined,true).turns.at(-1).userSelection.text,selection.text);
  } finally {recovered.close();}
  f.store.db.prepare('INSERT INTO turn_annotations(turnId,version,deletedAt) VALUES(?,?,?)').run(src.id,randomUUID(),Date.now());
  assert.equal(chat.claim('Vertin',project,worker).job,null);
  assert.equal(f.store.turn(target.id).status,'interrupted');
  assert.equal(chat.workbench(task,undefined,false,undefined,true).turns.at(-1).userSelection,undefined);
  assert.deepEqual(JSON.parse(verifyArchive(pack(),'backup').files['data/state.json']).tables.harness_user_selections,
    [{turn:target.id,source:null,offset:null,length:null,digest:null,comment:null}]);
});

test('mixed project selection archives verify all references and withhold the entire group on privacy changes',async t=>{
  const f=await portabilityFixture(t),receiver=await portabilityFixture(t);
  const {randomUUID}=await import('node:crypto');
  const {ProjectHarnessChat}=await import('../dist/project-harness-chat.js');
  const project='Mixed selection archive';
  const env={MUSE_HARNESS_PROJECT:project,MUSE_HARNESS_VERTIN_TOKEN:randomUUID(),MUSE_HARNESS_SONETTO_TOKEN:randomUUID()};
  const chat=ProjectHarnessChat.configured(f.store,env),root=chat.ensureProject(project).sessions.Vertin;
  const task=chat.createTask(root,randomUUID(),'c'.repeat(64)).session;
  const other=chat.createTask(root,randomUUID(),'d'.repeat(64)).session;
  const worker=randomUUID(), workbench=(session=task)=>chat.workbench(session,undefined,false,undefined,true);
  const complete=(session,message,modelText)=>{
    const turn=chat.send(session,message,randomUUID());
    assert.equal(chat.claim('Vertin',project,worker).job.id,turn.id);
    chat.update('Vertin',turn.id,{worker,seq:1,kind:'completed',text:'Actual finish notice.',modelText});
    return workbench(session).turns.find(row=>row.id===turn.id);
  };
  const original=complete(task,'Original user excerpt follows.','First completed model paragraph. Second finished paragraph.');
  const comment='Synthetic "protected" note at C:\\fiction';
  const items=[
    {role:'assistant',...original.assistantSelectionSource,text:'Second finished paragraph',comment},
    {role:'user',...original.userSelectionSource,text:'user excerpt'},
    {role:'assistant',...original.assistantSelectionSource,text:'First completed model paragraph'},
  ];
  const foreign=complete(other,'Other user excerpt follows.','Other model answer.');
  const target=chat.submit(task,'Persist the references.',randomUUID(),undefined,undefined,
    {kind:'projectTextSelections',version:1,items});
  const pack=()=>{const b=f.portability.backup();return f.portability.download(b.id,b.version).bytes};
  const archive=pack(),files=verifyArchive(archive,'backup').files;
  delete files['manifest.json'];
  const readState=bytes=>JSON.parse(verifyArchive(bytes,'backup').files['data/state.json']);
  const groups='harness_project_text_selections', legacy='harness_user_selections';
  const data=readState(archive);
  const marker={turn:target.id,source:null,offset:null,length:null,digest:null,comment:null};
  assert.deepEqual(data.tables[legacy],[marker]);
  assert.equal(data.tables[groups][0].itemCount,3);
  const references=JSON.parse(data.tables[groups][0].selectionItems);
  assert.equal(references[0].comment,comment);
  for (const item of items)
    assert.equal(data.tables[groups][0].selectionItems.includes(item.text),false);
  const restore=bytes=>receiver.portability.restore({decision:'restore_isolated',archiveBase64:bytes.toString('base64')});
  const inspect=(bytes,expected)=>{
    const receipt=restore(bytes);
    const recovered=new StateStore(join(receiver.config.dataDir,receipt.directory));
    try {
      const fresh=ProjectHarnessChat.configured(recovered,env);
      const row=fresh.workbench(task,undefined,false,undefined,true).turns.find(item=>item.id===target.id);
      assert.equal(row.message,'Persist the references.');
      assert.deepEqual(row.textSelections,expected);
      assert.equal(row.userSelection,undefined);
      assert.equal(recovered.db.prepare('SELECT source FROM harness_user_selections WHERE turn=?').get(target.id).source,null);
      assert.equal(recovered.db.prepare(`SELECT count(*) AS count FROM ${groups}`).get().count,expected?1:0);
    } finally { recovered.close(); }
  };
  inspect(archive,items);
  const changed=mutate=>{
    const copy=structuredClone(data), group=copy.tables[groups][0];
    const rewrite=items=>{
      group.selectionItems=JSON.stringify(items);
      group.itemsDigest=hashBytes(group.selectionItems);
    };
    mutate(copy.tables,group,JSON.parse(group.selectionItems),rewrite);
    return makeArchive('backup',{...files,'data/state.json':Buffer.from(JSON.stringify(copy))},{},Date.now());
  };
  for (const corrupt of [
    (_tables,group)=>{group.itemCount--;},
    (_tables,group,items)=>{group.selectionItems=JSON.stringify(items.reverse());},
    (_tables,_group,items,rewrite)=>rewrite(items.slice(1)),
    (_tables,group,items,rewrite)=>{group.itemCount--;rewrite(items.slice(1));},
    (_tables,_group,items,rewrite)=>rewrite(items.reverse()),
    (_tables,_group,items,rewrite)=>rewrite([items[0],items[0],items[2]]),
    (_tables,_group,items,rewrite)=>rewrite([{...items[0],offset:items[0].offset+1},...items.slice(1)]),
    (_tables,_group,items,rewrite)=>rewrite([{...items[0],...foreign.assistantSelectionSource},...items.slice(1)]),
    (_tables,_group,items,rewrite)=>rewrite([{...items[0],text:'unexpected persisted selected text'},...items.slice(1)]),
    (tables)=>{tables[legacy]=[];},
    (tables)=>{const {source,offset,length,digest,comment}=references[1];tables[legacy][0]={...marker,source,offset,length,digest,comment};},
  ]) assert.throws(()=>restore(changed(corrupt)),{code:'backup_data_invalid'});

  receiver.store.life.protect([comment]);
  inspect(archive,undefined);
  f.store.life.protect([comment]);
  assert.equal(workbench().turns.find(row=>row.id===target.id).textSelections,undefined);
  const withheld=pack(),withheldState=readState(withheld);
  assert.equal(withheldState.tables[groups],undefined);
  assert.deepEqual(withheldState.tables[legacy],[marker]);
  assert.ok(!JSON.stringify(withheldState).includes(JSON.stringify(comment).slice(1,-1)));
  inspect(withheld,undefined);
  assert.equal(chat.claim('Vertin',project,worker).job,null);
  assert.equal(f.store.turn(target.id).status,'interrupted');
});
