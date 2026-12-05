import { browserInteger, browserTarget } from './browser-operation-schema.js';
import type { BrowserArguments, BrowserOperationDefinition } from './browser-operation-schema.js';

const elementFields = { ref: 'string', scope: 'string' } as const;
// BrowserOperationCatalogKt.java:10, 13–15 and BrowserKeyChords.java:7.
const DEFAULT_SCROLL_PIXELS = 600;
const MAX_SCROLL_PIXELS = 10_000;
const MAX_WAIT_MS = 30_000;
const MAX_HISTORY_DELTA = 10;
const MAX_KEY_CHORDS = 16;

type KeyChord = { key: string; modifiers: readonly string[] };

const namedKeys = new Map([
  ['enter', 'Enter'], ['return', 'Enter'], ['tab', 'Tab'], ['escape', 'Escape'], ['esc', 'Escape'],
  ['backspace', 'Backspace'], ['delete', 'Delete'], ['arrowup', 'ArrowUp'], ['up', 'ArrowUp'],
  ['arrowdown', 'ArrowDown'], ['down', 'ArrowDown'], ['arrowleft', 'ArrowLeft'], ['left', 'ArrowLeft'],
  ['arrowright', 'ArrowRight'], ['right', 'ArrowRight'], ['home', 'Home'], ['end', 'End'],
  ['pageup', 'PageUp'], ['pagedown', 'PageDown'], ['space', 'Space'], ['insert', 'Insert'],
]);

const keyModifiers = new Map([
  ['shift', 'Shift'], ['control', 'Control'], ['ctrl', 'Control'], ['alt', 'Alt'], ['option', 'Alt'],
  ['meta', 'Meta'], ['cmd', 'Meta'], ['command', 'Meta'],
]);

// Kotlin trims Java whitespace and space characters, then Java Pattern splits on ASCII whitespace.
const kotlinWhitespace = '[\\u0009-\\u000d\\u001c-\\u0020\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000]';
const chordSequenceEdges = new RegExp(`^${kotlinWhitespace}+|${kotlinWhitespace}+$`, 'gu');

function keyChords(keys: string): KeyChord[] | null {
  const tokens = keys.replace(chordSequenceEdges, '').split(/[ \t\n\v\f\r]+/u);
  if (tokens.length > MAX_KEY_CHORDS) return null;

  const chords: KeyChord[] = [];
  for (const token of tokens) {
    let keyToken = '+';
    let modifierTokens: string[] = [];
    if (token !== '+') {
      if (token.endsWith('++')) {
        modifierTokens = token.slice(0, -2).split('+');
      } else {
        modifierTokens = token.split('+');
        keyToken = modifierTokens.pop() ?? '';
      }
    }
    const key = namedKeys.get(keyToken.toLowerCase()) ?? (keyToken.length <= 2 && [...keyToken].length === 1 ? keyToken : null);
    if (key === null) return null;
    const modifiers = new Set<string>();
    for (const modifierToken of modifierTokens) {
      const modifier = keyModifiers.get(modifierToken.toLowerCase());
      if (!modifier) return null;
      modifiers.add(modifier);
    }
    chords.push({ key, modifiers: [...modifiers] });
  }
  return chords;
}

// For these ASCII enums the only extra character matches in Java equalsIgnoreCase are the two Turkish forms of I.
function enumToken(value: string): string {
  return value.replace(/[\u0130\u0131]/gu, 'i').toLowerCase();
}

function readCommand(args: BrowserArguments): BrowserArguments | null {
  const target = browserTarget(args);
  if (target === undefined) return null;
  const read = (args.read as string).toLowerCase();
  if (read === 'text' || read === 'html') return { ...target, read };
  if (!target) return null;
  if (read === 'checked' || read === 'value') return { ...target, read };
  return read === 'attribute' && typeof args.attribute === 'string' ? { ...target, read, attribute: args.attribute } : null;
}

const simpleElementStates = new Set(['visible', 'hidden', 'enabled', 'disabled', 'checked', 'unchecked']);

function waitCommand(args: BrowserArguments): BrowserArguments | null {
  const target = browserTarget(args);
  if (target === undefined) return null;
  const modeCount = Number(target !== null) + Number(args.text !== undefined) + Number(args.delay_ms !== undefined);
  if (modeCount !== 1) return null;

  const timeout = args.timeout_ms === undefined ? undefined : browserInteger(args.timeout_ms, 1, MAX_WAIT_MS);
  if (timeout === null) return null;
  const options = timeout === undefined ? {} : { timeout_ms: timeout };
  if (args.text !== undefined) return { ...options, mode: 'text', text: args.text, absent: args.absent === true };
  if (args.delay_ms !== undefined) {
    const delay = browserInteger(args.delay_ms, 1, MAX_WAIT_MS);
    return delay === null ? null : { ...options, mode: 'delay', delay_ms: delay };
  }
  if (!target || typeof args.state !== 'string') return null;
  const state = args.state.toLowerCase();
  if (state === 'value' && typeof args.value === 'string') return { ...options, ...target, mode: 'element', state, value: args.value };
  return simpleElementStates.has(state) ? { ...options, ...target, mode: 'element', state } : null;
}

function scrollCommand(args: BrowserArguments): BrowserArguments | null {
  const target = browserTarget(args);
  if (target === undefined) return null;
  if (typeof args.edge === 'string') {
    const edge = enumToken(args.edge);
    if (target || args.direction !== undefined || args.pixels !== undefined || (edge !== 'top' && edge !== 'bottom')) return null;
    return { mode: 'edge', edge };
  }
  if (typeof args.direction === 'string') {
    const direction = enumToken(args.direction);
    if (!['up', 'down', 'left', 'right'].includes(direction)) return null;
    const pixels = args.pixels === undefined ? DEFAULT_SCROLL_PIXELS : browserInteger(args.pixels, 1, MAX_SCROLL_PIXELS);
    return pixels === null ? null : { ...target, mode: 'direction', direction, pixels };
  }
  return target && args.pixels === undefined ? { ...target, mode: 'element' } : null;
}

export const nonvisualOperations = {
  'browser.observe': { optional: { failure_context: 'string' }, build: () => ({}) },
  'browser.info': { build: () => ({}) },
  'browser.read': {
    required: { read: 'string' }, optional: { ...elementFields, attribute: 'string' }, build: readCommand,
  },
  'browser.wait': {
    optional: { ...elementFields, text: 'string', absent: 'boolean', state: 'string', value: 'string', delay_ms: 'integer', timeout_ms: 'integer' },
    build: waitCommand,
  },
  'browser.click': {
    required: elementFields, optional: { button: 'string', double: 'boolean' }, observesAfter: true,
    build(args) {
      const button = args.button === undefined ? 'left' : enumToken(args.button as string);
      if (!['left', 'middle', 'right'].includes(button)) return null;
      return { ...browserTarget(args), button, clicks: args.double === true ? 2 : 1 };
    },
  },
  'browser.hover': { required: elementFields, observesAfter: true, build: (args) => browserTarget(args) ?? null },
  'browser.focus': { required: elementFields, observesAfter: true, build: (args) => browserTarget(args) ?? null },
  'browser.fill': {
    required: { ...elementFields, text: 'string' }, optional: { append: 'boolean', submit: 'boolean' }, observesAfter: true,
    build: (args) => ({ ...browserTarget(args), text: args.text, append: args.append === true, submit: args.submit === true }),
  },
  'browser.select': {
    required: { ...elementFields, value: 'string' }, observesAfter: true,
    build: (args) => ({ ...browserTarget(args), value: args.value }),
  },
  'browser.check': {
    required: { ...elementFields, checked: 'boolean' }, observesAfter: true,
    build: (args) => ({ ...browserTarget(args), checked: args.checked }),
  },
  'browser.press': {
    required: { keys: 'string' }, optional: elementFields, observesAfter: true,
    build(args) {
      const target = browserTarget(args);
      if (target === undefined) return null;
      const keys = keyChords(args.keys as string);
      return keys === null ? null : { ...target, keys };
    },
  },
  'browser.scroll': {
    optional: { ...elementFields, edge: 'string', direction: 'string', pixels: 'integer' }, observesAfter: true, build: scrollCommand,
  },
  'browser.navigate': {
    required: { url: 'string' }, observesAfter: true,
    build: (args) => ({ url: args.url }),
  },
  'browser.history': {
    required: { delta: 'integer' }, observesAfter: true,
    build(args) {
      const delta = browserInteger(args.delta, -MAX_HISTORY_DELTA, MAX_HISTORY_DELTA);
      return delta === null || delta === 0 ? null : { delta };
    },
  },
  'browser.reload': { observesAfter: true, build: () => ({}) },
} satisfies Record<string, BrowserOperationDefinition>;
