import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { ConversationService } from '../dist/conversation.js';
import { DshHost } from '../dist/dsh-host.js';
import { createLogger } from '../dist/logger.js';
import { apiHandler } from '../dist/server.js';
import { fixture, request, stdioAllowed, syntheticDshRun, until } from './helpers.mjs';

const logger = createLogger([], () => {});

test('the real DSH bridge publishes rechecked text before a single model step finishes', { timeout: 45_000 }, async (t) => {
  if (!await stdioAllowed(t)) return;
  const secret = 'synthetic-preview-secret';
  const model = 'deepseek-v4.1-flash';
  let modelResponse;
  const relay = createServer(async (req, res) => {
    for await (const _ of req) { /* Drain the synthetic input. */ }
    if (req.url !== '/v1/chat/completions') { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    modelResponse = res;
    frame(res, { role: 'assistant', reasoning_content: 'Private synthetic reasoning' });
    frame(res, { content: 'Draft **first** synthetic-preview-' });
  });
  function frame(res, delta, finish_reason = null) {
    const event = { id: 'synthetic-preview', object: 'chat.completion.chunk', created: 1, model,
      choices: [{ index: 0, delta, finish_reason }] };
    res.write(`data: ${JSON.stringify(event)}\n\n`);
  }
  t.after(() => { relay.closeAllConnections(); relay.close(); });
  await new Promise((resolve, reject) => relay.once('error', reject).listen(0, '127.0.0.1', resolve));
  const { config, store, cleanup } = await fixture(t, {
    MUSE_LLM_PROVIDER: 'auto', MUSE_LLM_MODEL: model, MUSE_LLM_API_KEY: secret,
    MUSE_LLM_BASE_URL: `http://127.0.0.1:${relay.address().port}`, MUSE_TURN_TIMEOUT_MS: '25000',
  });
  const chat = new ConversationService(store, new DshHost(config), logger, [secret]);
  cleanup(() => chat.close());
  const api = apiHandler(config, chat);
  const session = chat.createSession({});
  const turn = chat.send(session.id, 'Synthetic streaming preview');
  const syncPath = `/v1/sync?sessionId=${session.id}`;
  const read = (path, token) => request(api, 'GET', path, undefined, { 'x-sonetto-sync': token });
  const first = await until(async () => {
    const result = (await read(syncPath, '1')).body;
    return result.session.turns[0]?.streamingReply === 'Draft **first** ' && result;
  }, 20_000);
  assert.equal(modelResponse.writableEnded, false);
  assert.equal(first.session.turns[0].reply, null);
  assert.equal(first.session.turns[0].status, 'running');
  assert.equal(store.turn(turn.id).reply, null);
  assert.equal('streamingReply' in store.turn(turn.id), false);
  assert.equal((await request(api, 'GET', `/v1/turns/${turn.id}`)).body.streamingReply, 'Draft **first** ');
  const increment = `${syncPath}&cursor=${encodeURIComponent(first.cursor)}`;
  assert.equal((await read(increment, first.snapshotToken)).body.unchanged, true);

  frame(modelResponse, { content: 'secret plus **second**.' });
  const second = await until(async () => {
    const result = (await read(increment, first.snapshotToken)).body;
    return result.session?.turns[0]?.streamingReply === 'Draft **first** [REDACTED] plus **second**.' && result;
  });
  assert.equal(second.cursor, first.cursor);
  assert.notEqual(second.snapshotToken, first.snapshotToken);
  frame(modelResponse, {}, 'stop');
  modelResponse.end('data: [DONE]\n\n');
  await chat.settled();
  const done = (await read(increment, second.snapshotToken)).body.session.turns[0];
  assert.equal(done.reply, 'Draft **first** [REDACTED] plus **second**.');
  assert.equal(done.status, 'completed');
  assert.equal('streamingReply' in done, false);
});

test('drafts cannot bypass forgotten values, current context, revocation, cancellation or deletion', async (t) => {
  const { config, store, cleanup } = await fixture(t);
  let preview, finish;
  const host = { async close() { finish?.(); }, async run(id, message, resume, observe, runtimeId, observer) {
    preview = observer;
    await new Promise((resolve) => { finish = resolve; });
    return syntheticDshRun(id, 'Synthetic final text.');
  } };
  const chat = new ConversationService(store, host, logger);
  cleanup(() => chat.close());
  const session = chat.createSession({});
  const fact = store.life.writeMemory({ sessionId: session.id, key: 'Synthetic history', value: 'SyntheticHiddenValue', expectedVersion: null });
  store.life.forget(fact.key, fact.version);
  store.life.protect(['Hidden']);
  const api = apiHandler(config, chat);
  const active = chat.send(session.id, 'Synthetic context test');
  const read = async (id) => (await request(api, 'GET', `/v1/turns/${id}`)).body;
  await until(() => preview);
  preview.update('Draft SyntheticHidden');
  assert.equal((await read(active.id)).streamingReply, 'Draft ');
  preview.update('Draft SyntheticHiddenValue.');
  assert.equal((await read(active.id)).streamingReply, 'Draft [已更正或忘记].');
  store.life.writeMemory({ sessionId: session.id, key: 'Changed context', value: 'new', expectedVersion: null });
  assert.equal('streamingReply' in await read(active.id), false);
  finish(); await chat.settled();
  assert.equal((await read(active.id)).status, 'interrupted');

  preview = undefined;
  const revoked = chat.send(session.id, 'Synthetic permission test');
  await until(() => preview);
  preview.update('Permission draft.');
  assert.equal((await read(revoked.id)).streamingReply, 'Permission draft.');
  const grant = store.permissions.list()[0];
  store.permissions.change(grant.scope, { version: grant.version, decision: 'revoke' });
  assert.equal('streamingReply' in await read(revoked.id), false);
  finish(); await chat.settled();
  assert.equal((await read(revoked.id)).status, 'interrupted');

  preview = undefined;
  const cancelled = chat.send(session.id, 'Synthetic cancel test');
  await until(() => preview);
  preview.update('Cancelled draft.');
  assert.equal((await read(cancelled.id)).streamingReply, 'Cancelled draft.');
  await chat.cancelTurn(cancelled.id);
  preview.update('Late draft.');
  await chat.settled();
  const stopped = await read(cancelled.id);
  assert.equal(stopped.status, 'cancelled');
  assert.match(stopped.reply, /Cancelled draft\./);
  assert.doesNotMatch(stopped.reply, /Late draft\./);
  assert.equal('streamingReply' in stopped, false);

  preview = undefined;
  const side = chat.createSession({ kind: 'side' });
  const removed = chat.send(side.id, 'Synthetic deletion test');
  await until(() => preview);
  preview.update('Deleted draft.');
  assert.equal((await read(removed.id)).streamingReply, 'Deleted draft.');
  const { version } = (await request(api, 'GET', `/v1/sessions/${side.id}/deletion`)).body;
  assert.equal((await request(api, 'POST', `/v1/sessions/${side.id}/delete`, { version, decision: 'delete_and_cancel' })).status, 200);
  preview.update('Late deleted draft.');
  await chat.settled();
  assert.equal((await request(api, 'GET', `/v1/turns/${removed.id}`)).status, 404);
  assert.equal((await request(api, 'GET', `/v1/sync?sessionId=${side.id}`)).status, 404);
});

test('Host shutdown wins while preview transport startup is pending', async (t) => {
  const { config } = await fixture(t);
  let launched = false;
  const host = new DshHost(config, () => { launched = true; throw new Error('unexpected launch'); });
  const pending = assert.rejects(host.start(), /DSH Host/);
  await host.close();
  await pending;
  assert.equal(launched, false);
});

test('temporary reply previews end on cancellation and never enter persisted turns', async (t) => {
  const { config, store, cleanup } = await fixture(t);
  let publish, finish;
  const temporaryModel = { async close() { finish?.(); }, async reply(turns, signal, onText) {
    publish = onText;
    await new Promise((resolve) => { finish = resolve; });
    return 'Temporary final.';
  } };
  const chat = new ConversationService(store, { async close() {}, async run() { assert.fail('temporary chat uses no persistent Host'); } }, logger, [], temporaryModel);
  cleanup(() => chat.close());
  const api = apiHandler(config, chat);
  const session = chat.createSession({ kind: 'temporary' });
  const turn = chat.send(session.id, 'Synthetic temporary query');
  await until(() => publish);
  publish('Temporary draft.');
  const open = (await request(api, 'GET', `/v1/sessions/${session.id}`)).body.turns[0];
  assert.equal(open.streamingReply, 'Temporary draft.');
  assert.equal(open.reply, null);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM turns').get().n, 0);
  assert.equal((await request(api, 'GET', `/v1/sync?sessionId=${session.id}`)).status, 404);
  await chat.cancelTurn(turn.id);
  publish('Temporary late draft.');
  finish(); await chat.settled();
  assert.equal('streamingReply' in (await request(api, 'GET', `/v1/turns/${turn.id}`)).body, false);
});
