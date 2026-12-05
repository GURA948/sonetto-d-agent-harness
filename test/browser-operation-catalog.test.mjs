import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { BrowserTakeoverService, SimulatedBrowser } from '../dist/browser-takeover.js';
import { browserCapabilities, browserNavigationUrl, remainingBrowserBudget } from '../dist/browser-operation-catalog.js';
import { controlBody, deferred, followupFixture, takeControl } from './p2d-helpers.mjs';
import { request } from './helpers.mjs';

const url = 'https://browser.example.invalid/verification-demo';
const command = (operation, args = {}, invocation_id) => ({
  name: `browser.${operation}`, args, ...(invocation_id ? { invocation_id } : {}),
});

async function httpOperations(t, f) {
  const server = createServer(f.api);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve, reject) => server.close((err) => err ? reject(err) : resolve())));
  const address = `http://127.0.0.1:${server.address().port}`;
  return async (session, value) => {
    const response = await fetch(address + (session ? `/v1/sessions/${session}/browser-operations` : '/v1/browser-operations'), session ? {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: typeof value === 'string' ? value : JSON.stringify(value),
    } : {});
    return { status: response.status, body: await response.json() };
  };
}

test('catalog advertises the exact 19 operations plus 3 session commands and validates wire JSON before running', async (t) => {
  const f = await followupFixture(t);
  const conversation = f.store.createSession().id;
  const invoke = await httpOperations(t, f);
  const { body } = await invoke();
  assert.deepEqual(body.capabilities, browserCapabilities());
  const names = ['open', 'close', 'status', 'observe', 'info', 'read', 'wait', 'click', 'hover', 'focus', 'fill', 'select',
    'check', 'press', 'scroll', 'navigate', 'history', 'reload', 'capture', 'capture_challenge', 'click_at', 'pointer_path'];
  assert.deepEqual(body.capabilities.map(({ name }) => name).sort(), names.map((name) => `browser.${name}`).sort());
  for (const capability of body.capabilities) {
    assert.equal(capability.timeoutMs, 30_000);
    assert.deepEqual(capability.permissions, []);
    if (!['browser.status', 'browser.open'].includes(capability.name)) assert.equal(capability.required.session_id, 'string');
  }
  for (const invalid of [
    command('INFO', { session_id: 'x' }), command('info'), command('info', []), command('info', { session_id: null }),
    command('info', { session_id: 'x', observe_after: false }), command('info', { session_id: 4 }),
    command('history', { session_id: 'x', delta: '1' }), command('history', { session_id: 'x', delta: JSON.rawJSON('1.0') }),
    command('history', { session_id: 'x', delta: JSON.rawJSON('1e0') }), command('history', { session_id: 'x', delta: JSON.rawJSON('9223372036854775808') }),
    command('close', { session_id: 'x' }), { ...command('status'), unexpected: true },
  ]) {
    assert.deepEqual(await invoke(conversation, invalid), { status: 400, body: { error: 'invalid_arguments' } });
  }
  assert.deepEqual(await invoke(conversation, '[1]'), { status: 400, body: { error: 'invalid_json' } });
  assert.deepEqual(await invoke(conversation, command('info', { session_id: 'unknown' })), {
    status: 404, body: { error: 'stale_session' },
  });
  const large = await invoke(conversation, command('open', { url: 'x'.repeat(65_536) }));
  assert.equal(large.status, 413);
  assert.equal(f.browsers.list().length, 0);
});

test('real loopback HTTP binds operations to the conversation, blocks automation through handoff, and replays an exact close', async (t) => {
  const adapter = new SimulatedBrowser();
  let adapterCalls = 0;
  const operate = adapter.operate.bind(adapter);
  adapter.operate = (...args) => { adapterCalls++; return operate(...args); };
  const f = await followupFixture(t, { browserAdapter: adapter });
  const conversation = f.store.createSession().id, other = f.store.createSession().id;
  const invoke = await httpOperations(t, f);
  const opened = await invoke(conversation, command('open', { url }));
  assert.equal(opened.status, 200);
  const { session_id, report } = opened.body;
  assert.equal(report.outcome.kind, 'finished');
  assert.equal(report.pageMetadata.metadata.url, url);
  assert.equal((await invoke(conversation, command('open', { url }))).body.error, 'session_in_use');
  assert.equal((await invoke(other, command('info', { session_id }))).body.error, 'stale_session');
  assert.deepEqual((await invoke(conversation, command('status'))).body, {
    session_id, available: true, control: 'agent', site: 'browser.example.invalid',
  });
  const observed = await invoke(conversation, command('observe', { session_id }));
  assert.equal(observed.body.report.receipt.receipt.kind, 'observed');
  const { scope, document } = observed.body.report.receipt.receipt.observation;
  const target = { ref: '@e1', scope };
  const filled = await invoke(conversation, command('fill', { session_id, ...target, text: 'synthetic-draft', observe_after: false }));
  assert.equal(filled.body.report.receipt.receipt.observedValue, 'synthetic-draft');
  assert.deepEqual(filled.body.report.observation, { kind: 'notRequested' });
  const read = await invoke(conversation, command('read', { session_id, ...target, read: 'attribute', attribute: '' }));
  assert.deepEqual(read.body.report.receipt.receipt.value, { kind: 'attribute', name: '', value: null });

  const before = adapterCalls;
  const challenge = await invoke(conversation, command('capture_challenge', { session_id, ...target, expected_document: document }));
  assert.deepEqual(challenge, { status: 409, body: { error: 'user_action_required' } });
  assert.equal(adapterCalls, before);
  const pending = f.browsers.list().find((row) => row.browserSessionId === session_id);
  assert.equal(pending.status, 'waiting_user');
  assert.equal((await invoke(conversation, command('observe', { session_id }))).body.error, 'user_action_required');
  const grant = await takeControl(f.browsers, pending);
  assert.equal((await invoke(conversation, command('status', { session_id }))).body.control, 'user');
  for (const value of [command('click', { session_id, ...target }), command('close', { session_id }, 'close-demo')]) {
    assert.equal((await invoke(conversation, value)).body.error, 'user_in_control');
  }
  assert.equal(adapterCalls, before);
  f.browsers.input(pending.id, { ...controlBody(grant), sequence: 1, action: 'complete_demo' });
  await f.browsers.handBack(pending.id, { ...controlBody(grant), decision: 'hand_back' });
  const stale = await invoke(conversation, command('click', { session_id, ...target }));
  assert.equal(stale.body.report.outcome.failure.code, 'STALE_REF');
  const attemptedProof = await invoke(conversation, command('pointer_path', {
    session_id, action: 'click', points: [{ x: 1, y: 2 }],
    coordinate_scope: { document, viewport: 'old' }, challenge_proof: 'synthetic-secret-proof',
  }));
  assert.equal(attemptedProof.body.error, 'user_action_required');
  assert.doesNotMatch(JSON.stringify(f.browsers.list()), /synthetic-draft|synthetic-secret-proof/);
  const close = command('close', { session_id }, 'close-demo');
  const closed = await invoke(conversation, close);
  assert.deepEqual(closed.body, { closed: true, receipt: { operationId: 'close-demo', sessionId: session_id, settlement: 'SETTLED' } });
  const replacement = await invoke(conversation, command('open', { url }));
  assert.notEqual(replacement.body.session_id, session_id);
  assert.deepEqual(await invoke(conversation, close), closed);
  assert.equal((await invoke(conversation, command('close', { session_id }, 'different'))).body.error, 'session_closed');
  assert.equal((await invoke(conversation, command('status'))).body.session_id, replacement.body.session_id);
});

test('refused and missing host replies stay distinct; faults and oversized observation cannot erase known effects', async (t) => {
  const adapter = new SimulatedBrowser();
  const operate = adapter.operate.bind(adapter);
  const f = await followupFixture(t, { browserAdapter: adapter });
  const conversation = f.store.createSession().id;
  const invoke = await httpOperations(t, f);
  const { body: { session_id } } = await invoke(conversation, command('open', { url }));
  const action = command('reload', { session_id });
  adapter.operate = async () => null;
  assert.deepEqual(await invoke(conversation, action), { status: 503, body: { error: 'host_unavailable' } });
  adapter.operate = async () => ({ kind: 'refused' });
  assert.deepEqual(await invoke(conversation, action), { status: 409, body: { error: 'unavailable' } });
  adapter.operate = async () => { throw new Error('synthetic-private-page'); };
  assert.deepEqual(await invoke(conversation, action), { status: 502, body: { error: 'browser_operation_failed' } });
  adapter.operate = async (...args) => {
    const result = await operate(...args);
    result.report.page.pageId = 'other-private-page';
    return result;
  };
  assert.deepEqual(await invoke(conversation, action), { status: 409, body: { error: 'stale_browser_report' } });
  adapter.operate = async (...args) => {
    const result = await operate(...args);
    result.report.receipt.receipt.resolution = 'HEALED';
    return result;
  };
  assert.equal((await invoke(conversation, action)).body.report.receipt.receipt.resolution, 'HEALED');
  adapter.operate = async (...args) => {
    const result = await operate(...args);
    result.report.observation.observation.text = 'x'.repeat(522_240);
    return result;
  };
  const oversized = await invoke(conversation, action);
  assert.equal(oversized.status, 200);
  assert.deepEqual(oversized.body.report.outcome, { kind: 'finished' });
  assert.equal(oversized.body.report.effect, 'COMPLETED');
  assert.equal(oversized.body.report.settlement, 'SETTLED');
  assert.deepEqual(oversized.body.report.observation, { kind: 'unavailable', reason: 'TOO_LARGE' });
});

test('revoking the site scope and deleting a conversation immediately stop its operation without leaking the fixture', async (t) => {
  const adapter = new SimulatedBrowser();
  const f = await followupFixture(t, { browserAdapter: adapter });
  const conversation = f.store.createSession({ kind: 'side' }).id;
  const { session_id } = await f.browsers.catalog(conversation, command('open', { url }));
  const operate = adapter.operate.bind(adapter);
  const scope = 'site:browser-demo';
  const pause = () => {
    const entered = deferred();
    adapter.operate = (_task, _command, _id, signal) => new Promise((resolve, reject) => {
      entered.resolve(signal);
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
    return entered.promise;
  };
  let entered = pause();
  const revoked = assert.rejects(f.browsers.catalog(conversation, command('info', { session_id })), /permission_or_memory_changed/);
  let signal = await entered;
  const before = f.store.permissions.get(scope);
  assert.equal((await request(f.api, 'POST', `/v1/permissions/${scope}`, { version: before.version, decision: 'revoke' })).status, 200);
  assert.equal(signal.aborted, true);
  await revoked;

  const after = f.store.permissions.get(scope);
  f.store.permissions.change(scope, { version: after.version, decision: 'grant' });
  const next = f.store.createSession({ kind: 'side' }).id;
  adapter.operate = operate;
  const replacement = await f.browsers.catalog(next, command('open', { url }));
  const released = deferred();
  adapter.forget = (id) => released.resolve(id);
  entered = pause();
  const deleted = assert.rejects(f.browsers.catalog(next, command('info', { session_id: replacement.session_id })), /browser_automation_paused/);
  signal = await entered;
  const plan = f.store.life.deletionPlan(next);
  assert.equal((await request(f.api, 'POST', `/v1/sessions/${next}/delete`, {
    version: plan.version, decision: 'delete_and_cancel',
  })).status, 200);
  assert.equal(signal.aborted, true);
  await deleted;
  assert.equal(await released.promise, replacement.session_id);
});

test('in-flight catalog work drains before control, and revoked authority or cancelled recheck cannot reopen an old page', async (t) => {
  const adapter = new SimulatedBrowser();
  const f = await followupFixture(t, { browserAdapter: adapter, settleTimeoutMs: 25 });
  const conversation = f.store.createSession().id;
  const { session_id } = await f.browsers.catalog(conversation, command('open', { url }));
  const row = f.browsers.list()[0];
  const entered = deferred(), finish = deferred();
  const operate = adapter.operate.bind(adapter);
  let workSignal;
  adapter.operate = async (task, input, id, signal) => {
    workSignal = signal;
    entered.resolve();
    await finish.promise;
    return operate(task, input, id, new AbortController().signal);
  };
  try {
    const pending = assert.rejects(f.browsers.catalog(conversation, command('reload', { session_id })), /permission_or_memory_changed/);
    await entered.promise;
    let waiting = f.browsers.needUser(row.id, row.version);
    assert.equal(workSignal.aborted, true);
    await assert.rejects(takeControl(f.browsers, waiting), /browser_still_pausing/);
    const scope = 'site:browser-demo', permission = f.store.permissions.get(scope);
    f.store.permissions.change(scope, { version: permission.version, decision: 'revoke' });
    finish.resolve();
    await pending;
    await assert.rejects(f.browsers.catalog(conversation, command('observe', { session_id })), /permission_or_memory_changed/);

    const restored = f.store.permissions.get(scope);
    f.store.permissions.change(scope, { version: restored.version, decision: 'grant' });
    f.browsers.cancel(row.id, { version: f.browsers.get(row.id).version, decision: 'cancel' });
    adapter.operate = operate;
    const next = await f.browsers.catalog(conversation, command('open', { url }));
    const active = f.browsers.list().find((item) => item.browserSessionId === next.session_id);
    waiting = f.browsers.needUser(active.id, active.version);
    const grant = await takeControl(f.browsers, waiting);
    const inspect = deferred(), inspecting = deferred();
    adapter.inspectAfterReturn = () => { inspecting.resolve(); return inspect.promise; };
    const handBack = f.browsers.handBack(active.id, { ...controlBody(grant), decision: 'hand_back' });
    await inspecting.promise;
    const rechecking = f.browsers.get(active.id);
    f.browsers.cancel(active.id, { version: rechecking.version, decision: 'cancel' });
    const allowed = f.store.permissions.get(scope);
    f.store.permissions.change(scope, { version: allowed.version, decision: 'revoke' });
    inspect.resolve({ browserSessionId: rechecking.browserSessionId, pageId: rechecking.pageId, sessionValid: true, verified: true });
    assert.equal((await handBack).status, 'cancelled');
    assert.equal((await f.browsers.catalog(conversation, command('status', { session_id: next.session_id }))).available, false);
  } finally {
    finish.resolve();
  }
});

test('optional session lookup and uncertain close do not affect a replacement; recovery marks volatile pages lost', async (t) => {
  const adapter = new SimulatedBrowser();
  const f = await followupFixture(t, { browserAdapter: adapter });
  const conversation = f.store.createSession().id;
  const { session_id } = await f.browsers.catalog(conversation, command('open', { url }));
  const entered = deferred(), finish = deferred();
  const operate = adapter.operate.bind(adapter);
  adapter.operate = async () => { entered.resolve(); return finish.promise; };
  const running = assert.rejects(f.browsers.catalog(conversation, command('info', { session_id })), /browser_automation_paused/);
  try {
    await entered.promise;
    const close = command('close', { session_id }, 'pending-close');
    assert.equal((await f.browsers.catalog(conversation, close)).receipt.settlement, 'PENDING');
    adapter.operate = operate;
    const next = await f.browsers.catalog(conversation, command('open', { url }));
    assert.notEqual(next.session_id, session_id);
    finish.resolve(null);
    await running;
    assert.equal((await f.browsers.catalog(conversation, close)).receipt.settlement, 'SETTLED');
    f.browsers.recover();
    await assert.rejects(f.browsers.catalog(conversation, command('status')), /no_session/);
    await assert.rejects(f.browsers.catalog(conversation, command('reload', { session_id: next.session_id })), /session_closed/);
    assert.equal((await f.browsers.catalog(conversation, close)).receipt.sessionId, session_id);
  } finally {
    finish.resolve(null);
  }
});

test('HTTPS URL policy preserves a fixture boundary and uses a monotonic whole-millisecond execution deadline', async (t) => {
  for (const invalid of ['https://user:pass@browser.example.invalid/', 'https://@browser.example.invalid/', 'https:\\browser.example.invalid',
    'https://browser.example.invalid/a b', 'https://browser.example.invalid/a\u0009b', 'https://browser.example.invalid:0/',
    'https://browser.example.invalid:65536/', 'https://browser.example.invalid/%ZZ', 'http://browser.example.invalid', 'about:blank',
    `https://browser.example.invalid/${'a'.repeat(8193)}`]) assert.equal(browserNavigationUrl(invalid), null, invalid);
  assert.equal(browserNavigationUrl('HTTPS://browser.example.invalid:65535/例子').pathname, '/%E4%BE%8B%E5%AD%90');
  assert.equal(remainingBrowserBudget(30, 0n, 999_999n), 30);
  assert.equal(remainingBrowserBudget(30, 0n, 1_000_000n), 29);
  assert.equal(remainingBrowserBudget(30, 0n, 30_000_000n), 0);
  assert.equal(remainingBrowserBudget(30, 1_000_000n, 0n), 30);

  const f = await followupFixture(t);
  const adapter = new SimulatedBrowser();
  let ticks = 0n;
  const service = new BrowserTakeoverService(f.store, adapter, f.now, 25, () => ticks);
  f.cleanup(() => service.close());
  const conversation = f.store.createSession().id;
  await assert.rejects(service.catalog(conversation, command('open', { url: 'https://outside.example.invalid/' })), /browser_fixture_only/);
  assert.equal(service.list().length, 0);
  const { session_id } = await service.catalog(conversation, command('open', { url }));
  const operate = adapter.operate.bind(adapter);
  adapter.operate = async (...args) => {
    const result = await operate(...args);
    ticks += 29_000_000_000n;
    return result;
  };
  await assert.rejects(service.catalog(conversation, command('info', { session_id })), /browser_operation_timeout/);
  const external = new AbortController();
  adapter.operate = async () => { external.abort(); return null; };
  await assert.rejects(service.catalog(conversation, command('info', { session_id }), external.signal), /browser_automation_paused/);
});
