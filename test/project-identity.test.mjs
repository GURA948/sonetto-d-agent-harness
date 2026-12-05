import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { ConversationService } from '../dist/conversation.js';
import { createLogger } from '../dist/logger.js';
import { ProjectHarnessChat } from '../dist/project-harness-chat.js';
import { startServer } from '../dist/server.js';
import { startService } from '../dist/service-lifecycle.js';
import { fixture } from './helpers.mjs';

const project = 'Identity fixture';
const managedProject = 'Managed identity fixture';
const env = {
  MUSE_HARNESS_PROJECT: project,
  MUSE_HARNESS_SONETTO_TOKEN: randomUUID(),
  MUSE_HARNESS_VERTIN_TOKEN: randomUUID(),
};

test('GET /v1/sessions exposes projectId, workspace, guraSessionId and holder, with a null gura until a manager exists', async t => {
  const { config, store, cleanup } = await fixture(t);
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  cleanup(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const chat = ProjectHarnessChat.configured(store, env);
  const { sessions } = chat.ensureProject(project);
  const managed = chat.ensureProject(managedProject).sessions;
  const workspaceId = randomUUID();
  store.db.prepare('INSERT INTO harness_managed_workspaces VALUES(?,?,?)').run(managedProject, 'Sonetto', workspaceId);

  const conversation = new ConversationService(store, { close: async () => {}, run: () => { throw Error('unused'); } }, createLogger());
  const server = await startService(async () => () => startServer({ ...config, port: 0, pairingToken: 'o'.repeat(43) }, conversation));
  cleanup(() => server.stop());
  const base = 'http://127.0.0.1:' + server.server.address().port;
  const list = async () => (await (await fetch(base + '/v1/sessions')).json()).sessions;
  let rows = await list();
  const fixed = rows.find(row => row.id === sessions.Sonetto);
  const managedRow = rows.find(row => row.id === managed.Sonetto);
  assert.equal(fixed.projectId, project);
  assert.equal(fixed.workspace, project);
  assert.equal(fixed.guraSessionId, null);
  assert.equal(fixed.holder, null);
  assert.equal(managedRow.projectId, managedProject);
  assert.equal(managedRow.workspace, workspaceId);
  assert.equal(managedRow.guraSessionId, null);
  assert.equal(managedRow.holder, null);

  chat.send(sessions.Sonetto, 'Choose the manager for this project');
  rows = await list();
  const chosen = rows.find(row => row.id === sessions.Sonetto);
  assert.equal(chosen.guraSessionId, sessions.Sonetto);
  assert.equal(chosen.holder, 'Sonetto');
});