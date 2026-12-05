import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { ConversationService } from '../dist/conversation.js';
import { createLogger } from '../dist/logger.js';
import { ProjectHarnessChat } from '../dist/project-harness-chat.js';
import { startServer } from '../dist/server.js';
import { startService } from '../dist/service-lifecycle.js';
import { fixture } from './helpers.mjs';

const project = 'Usage fixture';
const env = {
  MUSE_HARNESS_PROJECT: project,
  MUSE_HARNESS_SONETTO_TOKEN: randomUUID(),
  MUSE_HARNESS_VERTIN_TOKEN: randomUUID(),
};

test('turn, session and application daily usage expose verifiable per-model request totals', async t => {
  const { config, store, cleanup } = await fixture(t);
  const owner = 'o'.repeat(43);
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
  const task = chat.send(sessions.Sonetto, 'Collect the model request ledger');
  const worker = randomUUID();
  assert.equal(chat.claim('Sonetto', project, worker).job.id, task.id);
  const update = (seq, activity) => chat.update('Sonetto', task.id, { worker, seq, kind: 'activity', activity });
  update(1, { kind: 'modelStart', id: 'request-a', provider: 'project-gateway', model: 'deepseek-v4.1-flash' });
  update(2, { kind: 'modelEnd', id: 'request-a', provider: 'project-gateway', model: 'deepseek-v4.1-flash',
    usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 7, reasoningTokens: 4 } });
  update(3, { kind: 'modelStart', id: 'request-b', provider: 'project-gateway', model: 'deepseek-v4-pro' });
  update(4, { kind: 'modelEnd', id: 'request-b', provider: 'project-gateway', model: 'deepseek-v4-pro',
    usage: { inputTokens: 200, outputTokens: 30, cacheWriteTokens: 5 } });
  store.db.prepare("UPDATE harness_model_requests SET localDate='2026-11-25' WHERE requestId='request-a'").run();
  store.db.prepare("UPDATE harness_model_requests SET localDate='2026-11-26' WHERE requestId='request-b'").run();

  const conversation = new ConversationService(store, { close: async () => {}, run: () => { throw Error('unused'); } }, createLogger());
  const server = await startService(async () => () => startServer({ ...config, port: 0, pairingToken: owner }, conversation));
  cleanup(() => server.stop());
  const base = 'http://127.0.0.1:' + server.server.address().port;
  const call = async (path, token = owner) => {
    const response = await fetch(base + path, { headers: token === undefined ? {} : { authorization: 'Bearer ' + token } });
    return { status: response.status, body: await response.json() };
  };

  const turn = await call('/v1/turns/' + task.id);
  assert.equal(turn.status, 200);
  assert.equal(turn.body.usage.requests, 2);
  assert.equal(turn.body.usage.inputTokens, 300);
  assert.equal(turn.body.usage.outputTokens, 50);
  assert.equal(turn.body.usage.totalTokens, 362);
  assert.equal(turn.body.usage.models.reduce((sum, row) => sum + row.requests, 0), turn.body.usage.requests);
  assert.equal(turn.body.usage.models.reduce((sum, row) => sum + row.totalTokens, 0), turn.body.usage.totalTokens);

  const session = await call('/v1/sessions/' + sessions.Sonetto + '/usage');
  assert.equal(session.status, 200);
  assert.equal(session.body.sessionId, sessions.Sonetto);
  assert.equal(session.body.requests, 2);
  assert.deepEqual(session.body.models.map(row => row.model), ['deepseek-v4-pro', 'deepseek-v4.1-flash']);
  assert.equal(session.body.totalTokens, 362);
  assert.equal((await call('/v1/sessions/' + sessions.Sonetto + '/usage', 'bad-token')).status, 401);

  const daily = await call('/v1/usage/daily?from=2026-11-25&to=2026-11-26');
  assert.equal(daily.status, 200);
  assert.deepEqual(daily.body.days.map(row => [row.localDate, row.requests, row.totalTokens]), [
    ['2026-11-25', 1, 127], ['2026-11-26', 1, 235]]);
  assert.equal(daily.body.totals.requests, 2);
  assert.equal(daily.body.totals.inputTokens, 300);
  assert.equal(daily.body.totals.outputTokens, 50);
  assert.equal(daily.body.totals.totalTokens, 362);
  assert.equal((await call('/v1/usage/daily?date=not-a-date')).status, 400);
});