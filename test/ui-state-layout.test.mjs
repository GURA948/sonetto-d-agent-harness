import assert from 'node:assert/strict';
import test from 'node:test';
import { until } from './helpers.mjs';
import { openSecondary, openTrialDom, trialFixture, FIXED_NOW } from './p1d-helpers.mjs';

function domEvent(document, name) {
  const event = document.createEvent('Event');
  event.initEvent(name, true, true);
  return event;
}

test('latest uses a strict 16 px threshold, waits 250 ms, and returns keyboard focus to the transcript', async (t) => {
  const f = await trialFixture(t);
  const main = f.store.createSession({ kind: 'main' });
  const turn = f.store.createTurn(main.id, '合成滚动记录');
  f.store.setTurn(turn.id, 'completed', '这是可阅读的旧消息。');
  const timers = new Map();
  let focused = null;
  const dom = await openTrialDom(t, f.api, () => FIXED_NOW, (window) => {
    const add = window.setTimeout, cancel = window.clearTimeout;
    let next = -1;
    window.setTimeout = (fn, ms, ...args) => {
      if (ms !== 250) return add(fn, ms, ...args);
      const handle = next--;
      timers.set(handle, () => { timers.delete(handle); fn(...args); });
      return handle;
    };
    window.clearTimeout = (handle) => { if (timers.has(handle)) timers.delete(handle); else cancel(handle); };
  });
  const transcript = await until(() => dom.document.querySelector('.transcript .message-assistant')?.closest('.transcript'));
  let top = 500;
  Object.defineProperties(transcript, {
    scrollHeight: { value: 1000 }, clientHeight: { value: 500 },
    scrollTop: { get() { return top; }, set(value) { top = Math.max(0, Math.min(500, value)); } },
    focus: { value() { focused = this; } },
  });
  const scroll = (value) => { transcript.scrollTop = value; transcript.dispatchEvent(domEvent(dom.document, 'scroll')); };
  const button = () => dom.document.querySelector('.back-to-latest');
  scroll(484);
  scroll(483);
  const reveal = await until(() => timers.values().next().value);
  assert.equal(Boolean(button()), false);
  reveal();
  dom.click(await until(button));
  await until(() => !button());
  assert.equal(transcript.scrollTop, 500);
  assert.equal(focused, transcript);

  scroll(483);
  await until(() => timers.size > 0);
  scroll(484);
  await until(() => timers.size === 0);
  assert.equal(Boolean(button()), false);

  dom.click(dom.document.querySelector('.message-assistant .message-options-trigger'));
  const forkAction = await until(() => [...dom.document.querySelectorAll('[role="menuitem"]')].find((row) => row.textContent === '从回复另开侧聊'));
  dom.click(forkAction);
  const cancel = await until(() => dom.document.querySelector('.fork-panel button[type="button"]'));
  scroll(483);
  (await until(() => timers.values().next().value))();
  assert.equal(Boolean(button()), false);
  dom.click(cancel);
  await until(button);

  const newer = f.store.createTurn(main.id, '新来的合成消息');
  f.store.setTurn(newer.id, 'completed', '合成的第二个回复。');
  scroll(498);
  dom.click(dom.document.querySelector('[aria-label="刷新页面数据"]'));
  await until(() => dom.document.querySelector(`[data-turn-id="${newer.id}"]`));
  assert.equal(transcript.scrollTop, 498);
});

test('user grouping includes the 120 second boundary and separates text after an assistant reply', async (t) => {
  let now = FIXED_NOW;
  const f = await trialFixture(t, {}, () => now);
  const main = f.store.createSession({ kind: 'main' });
  const append = (offset, text, reply = null) => {
    now = FIXED_NOW + offset;
    const turn = f.store.createTurn(main.id, text);
    f.store.setTurn(turn.id, 'completed', reply);
    return turn.id;
  };
  const ids = [
    append(0, '连续合成一'),
    append(120_000, '连续合成二'),
    append(240_001, '另一组的消息', '此处有助手消息'),
    append(240_002, '助手回复之后'),
  ];
  const dom = await openTrialDom(t, f.api, () => now);
  await until(() => dom.document.querySelectorAll('.turn').length === 4);
  assert.deepEqual(ids.map((id) => dom.document.querySelector(`[data-turn-id="${id}"]`).getAttribute('data-user-group')),
    ['first', 'last', 'standalone', 'standalone']);
});

test('main navigation exposes two roots while schedule and More still reach exact pending approvals', async (t) => {
  let now = FIXED_NOW;
  const f = await trialFixture(t, {}, () => now);
  const main = f.store.createSession({ kind: 'main' }), side = f.store.createSession({ kind: 'side', title: '合成侧聊' });
  const ask = (conversation, text) => {
    const turn = f.store.createTurn(conversation.id, text);
    f.store.setTurn(turn.id, 'running');
    return f.store.ask(f.store.createOperation(conversation.id, `call-${text}`, 'delete').id, 60_000);
  };
  const old = ask(main, '旧审批');
  now++;
  const latest = ask(side, '新审批');
  const dom = await openTrialDom(t, f.api, () => now);
  const nav = await until(() => {
    const buttons = [...dom.document.querySelectorAll('nav[aria-label="主要导航"] button')];
    return buttons.length && buttons;
  });
  assert.deepEqual(nav.map((button) => button.textContent.trim()), ['聊天', '日程']);
  await until(() => dom.document.querySelector('.composer-waiting'));
  dom.click(nav[1]);
  dom.click(await until(() => dom.document.querySelector('.schedule-pending')));
  const rows = await until(() => {
    const found = dom.document.querySelectorAll('.pending-approval-row');
    return found.length === 2 && found;
  });
  assert.deepEqual([...rows].map((row) => row.querySelector('[data-approval-id]').getAttribute('data-approval-id')), [latest.id, old.id]);
  assert.deepEqual([...rows].map((row) => row.hasAttribute('open')), [true, false]);
  await openSecondary(dom, 'development');
  await until(() => dom.document.querySelector('.app-shell').getAttribute('data-view') === 'development');
});

test('message copy uses the visible body and restores focus; clipboard failure offers manual recovery', async (t) => {
  const f = await trialFixture(t);
  const main = f.store.createSession({ kind: 'main' });
  const turn = f.store.createTurn(main.id, '合成复制原文');
  f.store.setTurn(turn.id, 'completed', '可用于验收的回复。');
  const copy = [];
  let fail = false, focused = null;
  const dom = await openTrialDom(t, f.api, () => FIXED_NOW, (window) => {
    Object.defineProperty(window.navigator, 'clipboard', { value: {
      async writeText(value) { if (fail) throw new Error('synthetic clipboard error'); copy.push(value); },
    } });
  });
  const trigger = await until(() => dom.document.querySelector('.message-assistant .message-options-trigger'));
  Object.defineProperty(trigger, 'focus', { value() { focused = trigger; } });
  const chooseCopy = async () => {
    dom.click(trigger);
    dom.click(await until(() => [...dom.document.querySelectorAll('[role="menuitem"]')].find((row) => row.textContent === '复制文字')));
  };
  await chooseCopy();
  await until(() => dom.document.querySelector('.chat-copy-status').textContent.includes('已复制'));
  assert.deepEqual(copy, ['可用于验收的回复。']);
  assert.equal(focused, trigger);
  fail = true;
  await chooseCopy();
  await until(() => dom.document.querySelector('.chat-copy-status').textContent.includes('手动复制'));
  assert.deepEqual(copy, ['可用于验收的回复。']);
});

test('opening an approval focuses its original card once, then allows following new messages', async (t) => {
  const f = await trialFixture(t);
  const main = f.store.createSession({ kind: 'main' });
  const turn = f.store.createTurn(main.id, '合成审批来源');
  f.store.setTurn(turn.id, 'running');
  const approval = f.store.ask(f.store.createOperation(main.id, 'call-layout-anchor', 'delete').id, 60_000);
  const arrivals = [];
  const dom = await openTrialDom(t, f.api, () => FIXED_NOW, (window) => {
    const create = window.document.createElement.bind(window.document);
    window.document.createElement = (tag, options) => {
      const element = create(tag, options);
      if (tag === 'article') Object.defineProperty(element, 'focus', { value() { arrivals.push(this); } });
      return element;
    };
  });
  const card = await until(() => dom.document.querySelector(`.transcript [data-approval-id="${approval.id}"]`));
  const transcript = card.closest('.transcript');
  let top = 0, height = 1000;
  Object.defineProperties(transcript, {
    clientHeight: { value: 500 }, scrollHeight: { get() { return height; } },
    scrollTop: { get() { return top; }, set(value) { top = Math.max(0, Math.min(height - 500, value)); } },
  });
  await openSecondary(dom, 'pending');
  const original = await until(() => dom.document.querySelector('.pending-approval-row .approval-context button'));
  dom.click(original);
  await until(() => arrivals.some((element) => element.getAttribute('data-approval-id') === approval.id));
  transcript.scrollTop = 500;
  transcript.dispatchEvent(domEvent(dom.document, 'scroll'));
  f.store.setTurn(turn.id, 'completed', '合成审批回执');
  const next = f.store.createTurn(main.id, '合成的新回合');
  f.store.setTurn(next.id, 'completed', '合成的新回复');
  height = 1100;
  dom.click(dom.document.querySelector('[aria-label="刷新页面数据"]'));
  await until(() => dom.document.querySelector(`.transcript [data-turn-id="${next.id}"]`));
  assert.equal(transcript.scrollTop, 600);
  assert.equal(arrivals.filter((element) => element.getAttribute('data-approval-id') === approval.id).length, 1);
});
