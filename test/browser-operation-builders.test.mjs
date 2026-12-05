import assert from 'node:assert/strict';
import test from 'node:test';
import { parseBrowserCatalogCommand } from '../dist/browser-operation-catalog.js';

const element = { ref: '@e12', scope: 'observe-1' };
const parse = (name, args) => parseBrowserCatalogCommand(`browser.${name}`, args);
const params = (name, args) => {
  const command = parse(name, args);
  assert.ok(command, `${name} rejected valid input`);
  return command.params;
};

test('read defaults to a page target and requires a complete element target for attribute, value and checked', () => {
  assert.deepEqual(params('read', { read: 'TEXT' }), { read: 'text' });
  assert.deepEqual(params('read', { read: 'html', attribute: 'unused' }), { read: 'html' });
  assert.deepEqual(params('read', { ...element, read: 'Attribute', attribute: '' }), { ...element, read: 'attribute', attribute: '' });
  for (const read of ['text', 'html', 'value', 'checked']) {
    assert.deepEqual(params('read', { ...element, read, attribute: 'unused' }), { ...element, read });
  }
  for (const args of [
    { read: 'checked' }, { read: ' text' }, { read: 'attribute', ...element },
    { read: 'text', ref: '@e12' }, { read: 'text', scope: 'observe-1' },
  ]) assert.equal(parse('read', args), null);
});

test('wait enforces one mode and validates both millisecond limits', () => {
  assert.deepEqual(params('wait', { text: '' }), { mode: 'text', text: '', absent: false });
  assert.deepEqual(params('wait', { text: 'ready', absent: true, state: 'unused', value: 'unused', timeout_ms: 1 }),
    { mode: 'text', text: 'ready', absent: true, timeout_ms: 1 });
  assert.deepEqual(params('wait', { delay_ms: 1, timeout_ms: 30_000, absent: true }),
    { mode: 'delay', delay_ms: 1, timeout_ms: 30_000 });
  assert.deepEqual(params('wait', { delay_ms: 30_000 }), { mode: 'delay', delay_ms: 30_000 });
  for (const state of ['visible', 'hidden', 'enabled', 'disabled', 'checked', 'unchecked']) {
    assert.deepEqual(params('wait', { ...element, state: state.toUpperCase(), absent: true }), { ...element, mode: 'element', state });
  }
  assert.deepEqual(params('wait', { ...element, state: 'VALUE', value: '' }), { ...element, mode: 'element', state: 'value', value: '' });
  for (const args of [
    {}, { text: 'ready', delay_ms: 1 }, { text: 'ready', ...element }, { text: 'ready', ref: '@e12' },
    { delay_ms: 1, ...element, state: 'visible' }, { ...element, state: 'value' },
    { ...element, state: 'absent' }, { ...element, state: 'visible ' },
    { delay_ms: 0 }, { delay_ms: 30_001 }, { text: 'ready', timeout_ms: 0 }, { text: 'ready', timeout_ms: 30_001 },
  ]) assert.equal(parse('wait', args), null);
});

test('scroll distinguishes edges, offsets, and revealing an element, and history rejects out-of-range steps', () => {
  assert.deepEqual(params('scroll', { edge: 'BOTTOM' }), { mode: 'edge', edge: 'bottom' });
  assert.deepEqual(params('scroll', { direction: 'UP' }), { mode: 'direction', direction: 'up', pixels: 600 });
  assert.deepEqual(params('scroll', { ...element, direction: 'left', pixels: 1 }), { ...element, mode: 'direction', direction: 'left', pixels: 1 });
  assert.deepEqual(params('scroll', { direction: 'right', pixels: 10_000 }), { mode: 'direction', direction: 'right', pixels: 10_000 });
  assert.deepEqual(params('scroll', element), { ...element, mode: 'element' });
  for (const args of [
    {}, { pixels: 1 }, { ...element, pixels: 1 }, { edge: 'top', ...element }, { edge: 'top', pixels: 1 },
    { edge: 'top', direction: 'left' }, { direction: 'left', scope: element.scope },
    { direction: 'left', pixels: 0 }, { direction: 'left', pixels: 10_001 }, { direction: 'left ' },
  ]) assert.equal(parse('scroll', args), null);
  for (const delta of [-10, -1, 1, 10]) assert.deepEqual(params('history', { delta }), { delta });
  for (const delta of [-11, 0, 11, 1.5, '1']) assert.equal(parse('history', { delta }), null);
});

test('element input preserves empty values and explicit false, normalizes click buttons, and reports observation by default', () => {
  assert.deepEqual(params('click', element), { ...element, button: 'left', clicks: 1 });
  assert.deepEqual(params('click', { ...element, button: 'mIdDlE', double: true }), { ...element, button: 'middle', clicks: 2 });
  assert.deepEqual(params('click', { ...element, button: 'RİGHT', double: false }), { ...element, button: 'right', clicks: 1 });
  assert.equal(parse('click', { ...element, button: 'unknown' }), null);
  assert.equal(parse('click', { ...element, button: 'right ' }), null);
  assert.deepEqual(params('fill', { ...element, text: '' }), { ...element, text: '', append: false, submit: false });
  assert.deepEqual(params('fill', { ...element, text: 'hello', append: true, submit: true }), { ...element, text: 'hello', append: true, submit: true });
  assert.deepEqual(params('select', { ...element, value: '' }), { ...element, value: '' });
  assert.deepEqual(params('check', { ...element, checked: false }), { ...element, checked: false });
  const mutations = {
    click: element, hover: element, focus: element, fill: { ...element, text: 'q' },
    select: { ...element, value: 'a' }, check: { ...element, checked: true }, press: { keys: 'Enter' },
    scroll: { edge: 'top' }, navigate: { url: 'https://browser.example.invalid' }, history: { delta: 1 }, reload: {},
  };
  for (const [name, args] of Object.entries(mutations)) {
    assert.equal(parse(name, args).observeAfter.renderFence, 'best_effort');
    assert.equal(parse(name, { ...args, observe_after: false, failure_context: 'ctx' }).observeAfter, null);
    assert.equal(parse(name, { ...args, failure_context: '  opaque  ' }).observeAfter.failureContext, '  opaque  ');
  }
  const observe = parse('observe', { failure_context: ' ctx ' });
  assert.equal(observe.observeAfter, null);
  assert.equal(observe.params.options.renderFence, 'best_effort');
  assert.equal(observe.params.options.failureContext, ' ctx ');
  assert.equal(parse('info', {}).observeAfter, null);
});

test('press preserves code points, normalizes aliases and rejects an invalid chord anywhere in the sequence', () => {
  assert.deepEqual(params('press', { ...element, keys: '\u00a0Control+SHIFT+ctrl+💡\tCtrl++  +\nreturn ESC Left Z\u3000' }), {
    ...element,
    keys: [
      { key: '💡', modifiers: ['Control', 'Shift'] }, { key: '+', modifiers: ['Control'] },
      { key: '+', modifiers: [] }, { key: 'Enter', modifiers: [] }, { key: 'Escape', modifiers: [] },
      { key: 'ArrowLeft', modifiers: [] }, { key: 'Z', modifiers: [] },
    ],
  });
  assert.deepEqual(params('press', { keys: 'Option+Cmd+space' }), { keys: [{ key: 'Space', modifiers: ['Alt', 'Meta'] }] });
  assert.equal(params('press', { keys: new Array(16).fill('Enter').join(' ') }).keys.length, 16);
  for (const keys of ['', ' \n\t ', 'Enter Hyper+z', 'Enter\u00a0Tab', 'Ctrl+', 'Ctrl+++', '+Enter', new Array(17).fill('x').join(' ')]) {
    assert.equal(parse('press', { keys }), null, JSON.stringify(keys));
  }
  assert.equal(parse('press', { keys: 'Tab', scope: 'single' }), null);
});
