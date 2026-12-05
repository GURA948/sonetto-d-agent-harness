import assert from 'node:assert/strict';
import test from 'node:test';
import { BrowserFixtureOperations } from '../dist/browser-fixture-operations.js';

const date = Date.parse('2026-11-15T08:00:00Z');

function scenario() {
  const runtime = new BrowserFixtureOperations();
  const task = { id: 'task', sessionId: 'conversation', version: 'version-1', status: 'running', synthetic: true,
    pageId: 'page', browserSessionId: 'browser-session', url: 'https://browser.example.invalid/verification-demo',
    title: '合成验证演练', reason: '', verified: false, frameAvailable: true, sessionValid: true, lastRecheckedAt: null,
    createdAt: date, sourceTurnId: null, lease: null };
  async function run(name, params = {}, { observe = false, signal = new AbortController().signal } = {}) {
    const command = { name: `browser.${name}`, params, observeAfter: observe ? { renderFence: 'best_effort', failureContext: '' } : null };
    const result = await runtime.execute(task, command, 'fixture-operation', signal);
    assert.equal(result.kind, 'reported');
    assert.equal(result.report.operationId, 'fixture-operation');
    return result.report;
  }
  return { run, task, runtime };
}

const receipt = (report) => {
  assert.equal(report.receipt.kind, 'available');
  return report.receipt.receipt;
};

test('fixture observes and reads typed data, edits only the addressed field, and preserves null attributes', async () => {
  const { run } = scenario();
  const observed = receipt(await run('observe')).observation;
  const target = (ref) => ({ ref, scope: observed.scope });
  assert.match(observed.text, /@e1 演练草稿/);
  assert.notEqual(observed.document, observed.scope);
  const info = receipt(await run('info'));
  assert.equal(info.document, observed.document);
  assert.notEqual(info.metadata.viewport.scope, observed.scope);

  assert.match(receipt(await run('read', { read: 'text' })).text, /提交演练/);
  const emptyAttribute = receipt(await run('read', { ...target('@e1'), read: 'attribute', attribute: '' }));
  assert.deepEqual(emptyAttribute.value, { kind: 'attribute', name: '', value: null });
  assert.equal(emptyAttribute.resolution, 'UNCHANGED');

  const filled = await run('fill', { ...target('@e1'), text: '<第一行>', append: false, submit: false }, { observe: true });
  assert.equal(receipt(filled).observedValue, '<第一行>');
  assert.equal(filled.observation.kind, 'available');
  assert.equal(receipt(await run('read', { ...target('@e1'), read: 'value' })).value.value, '<第一行>');
  assert.match(receipt(await run('read', { read: 'html' })).text, /&lt;第一行&gt;/);
  assert.equal(receipt(await run('fill', { ...target('@e1'), text: '追加', append: true, submit: false })).observedValue, '<第一行>追加');
  assert.equal(receipt(await run('fill', { ...target('@e1'), text: '', append: false, submit: false })).observedValue, '');
  const refusedSelection = await run('select', { ...target('@e2'), value: 'other' });
  assert.equal(refusedSelection.outcome.kind, 'rejected');
  assert.deepEqual(receipt(refusedSelection), { kind: 'selectRefused', options: ['', 'paper'] });
  assert.equal(receipt(await run('select', { ...target('@e2'), value: 'paper' })).changed, true);
  assert.equal(receipt(await run('check', { ...target('@e3'), checked: true })).checked, true);
  assert.equal(receipt(await run('check', { ...target('@e3'), checked: false })).checked, false);
});

test('fixture wait covers all predicates and an abortable delay, distinguishing timeout from partial action', async () => {
  const { run } = scenario();
  const { scope } = receipt(await run('observe')).observation;
  const element = async (ref, state, extra) => receipt(await run('wait', { mode: 'element', ref, scope, state, timeout_ms: 1, ...extra })).matched;
  assert.equal(receipt(await run('wait', { mode: 'text', text: '提交演练', absent: false })).matched, true);
  assert.equal(receipt(await run('wait', { mode: 'text', text: '不存在的内容', absent: true })).matched, true);
  assert.equal(await element('@e1', 'visible'), true);
  assert.equal(await element('@e5', 'hidden'), true);
  assert.equal(await element('@e4', 'enabled'), true);
  assert.equal(await element('@e3', 'unchecked'), true);
  await run('check', { ref: '@e3', scope, checked: true });
  assert.equal(await element('@e3', 'checked'), true);
  assert.equal(await element('@e1', 'value', { value: '' }), true);
  assert.equal(receipt(await run('wait', { mode: 'delay', delay_ms: 1, timeout_ms: 1 })).matched, true);

  const timedOut = await run('wait', { mode: 'text', text: '不存在的内容', timeout_ms: 1 });
  assert.equal(timedOut.outcome.failure.code, 'TIMEOUT');
  assert.equal(timedOut.effect, 'NOT_STARTED');
  assert.equal(receipt(timedOut).matched, false);
  const abort = new AbortController();
  const enteredWait = run('wait', { mode: 'delay', delay_ms: 2000 }, { signal: abort.signal });
  abort.abort();
  await assert.rejects(enteredWait, { name: 'AbortError' });

  const clicked = await run('click', { ref: '@e4', scope, button: 'left', clicks: 2 }, { observe: true });
  assert.deepEqual(clicked.outcome, { kind: 'interrupted', failure: { code: 'NOT_ACTIONABLE', detail: { reason: 'disabled_after_first_click' } } });
  assert.equal(clicked.effect, 'PARTIALLY_COMPLETED');
  assert.equal(clicked.settlement, 'SETTLED');
  assert.equal(receipt(clicked).kind, 'action');
  assert.equal(await element('@e4', 'disabled'), true);
  assert.equal(await element('@e5', 'visible'), true);
});

test('fixture input, history and reload preserve synthetic page identity and invalidate stale element targets', async () => {
  const { run, task } = scenario();
  const { scope, document } = receipt(await run('observe')).observation;
  assert.equal(receipt(await run('hover', { ref: '@e1', scope })).transition.changed, true);
  assert.equal(receipt(await run('focus', { ref: '@e1', scope })).focused, true);
  await run('press', { keys: [{ key: '字', modifiers: [] }, { key: 'Enter', modifiers: [] }] });
  assert.equal(receipt(await run('read', { ref: '@e1', scope, read: 'value' })).value.value, '字');
  assert.match(receipt(await run('observe')).observation.text, /演练已提交/);
  assert.equal((await run('navigate', { url: task.url })).outcome.kind, 'finished');
  assert.equal((await run('history', { delta: -1 })).outcome.failure.detail.reason, 'history_unavailable');
  assert.equal((await run('navigate', { url: 'https://outside.example/' })).outcome.failure.code, 'NAVIGATION_BLOCKED');
  assert.equal((await run('navigate', { url: 'https://user:pass@browser.example.invalid/other' })).outcome.failure.code, 'NAVIGATION_BLOCKED');
  const navigation = await run('navigate', { url: 'https://browser.example.invalid/keep-working' });
  assert.notEqual(navigation.document, document);
  assert.equal(navigation.page.pageId, task.pageId);
  assert.equal((await run('read', { ref: '@e1', scope, read: 'value' })).outcome.failure.code, 'STALE_REF');
  await run('history', { delta: -1 });
  assert.equal(receipt(await run('info')).metadata.url, task.url);
  await run('history', { delta: 1 });
  assert.equal(receipt(await run('info')).metadata.url, 'https://browser.example.invalid/keep-working');
  const before = receipt(await run('observe')).observation.scope;
  await run('reload');
  assert.notEqual(receipt(await run('observe')).observation.scope, before);
});

test('fixture distinguishes capture releases, rotates coordinate scopes, and reserves verification for takeover', async () => {
  const { run, task, runtime } = scenario();
  const ordinary = (await run('capture', { image_format: 'jpeg', max_width: 1, max_height: 1 })).capture.capture;
  assert.equal(ordinary.image.encoded.mimeType, 'JPEG');
  assert.deepEqual([...Buffer.from(ordinary.image.encoded.base64, 'base64').subarray(0, 2)], [0xff, 0xd8]);
  assert.equal(ordinary.image.width, 1);
  assert.equal(ordinary.image.height, 1);
  const image = (await run('capture', { image_format: 'png' })).capture.capture;
  assert.equal(image.image.encoded.mimeType, 'PNG');
  assert.deepEqual(image.region, { x: 120, y: 240, width: 800, height: 600 });
  const location = { x: image.region.x + (0.25 / image.image.width) * image.region.width,
    y: image.region.y + (0.25 / image.image.height) * image.region.height };
  const args = { coordinate_scope: image.scope, point: location, button: 'left', clicks: 1 };
  assert.equal((await run('click_at', args)).outcome.kind, 'finished');
  assert.equal((await run('pointer_path', { coordinate_scope: image.scope, points: [location], action: 'hover' })).outcome.kind, 'finished');
  assert.equal((await run('click_at', { ...args, point: { x: 0, y: 0 } })).outcome.failure.code, 'NOT_ACTIONABLE');
  await run('scroll', { mode: 'direction', direction: 'down', pixels: 600 });
  assert.equal(receipt(await run('info')).metadata.viewport.scrollY, 600);
  assert.equal((await run('click_at', args)).outcome.failure.code, 'STALE_PAGE_REFERENCE');

  const latest = (await run('capture', { image_format: 'png' })).capture.capture;
  task.version = 'version-after-handoff';
  assert.equal((await run('click_at', { ...args, coordinate_scope: latest.scope })).outcome.failure.code, 'STALE_PAGE_REFERENCE');
  const challenge = await run('capture_challenge');
  assert.equal(challenge.outcome.failure.detail.reason, 'user_action_required');
  assert.equal(challenge.capture, null);
  const proof = await run('pointer_path', { challenge_proof: '' });
  assert.equal(proof.outcome.failure.detail.reason, 'user_action_required');

  task.frameAvailable = false;
  const hidden = await run('capture');
  assert.equal(hidden.outcome.kind, 'finished');
  assert.deepEqual(hidden.capture, { kind: 'withheld', reason: 'AUTHORITY_UNAVAILABLE' });
  const changed = await run('reload', {}, { observe: true });
  assert.equal(changed.outcome.kind, 'finished');
  assert.deepEqual(changed.observation, { kind: 'unavailable', reason: 'AUTHORITY_UNAVAILABLE' });
  runtime.forget(task.browserSessionId);
  assert.notEqual((await run('info')).document, changed.document);
});
