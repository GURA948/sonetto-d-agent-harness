import { nonvisualOperations } from './browser-operation-builders.js';
import { visualOperations } from './browser-visual-operations.js';
import { browserRecord, validateBrowserFields } from './browser-operation-schema.js';
import type { BrowserArguments, BrowserFields, BrowserFieldType, BrowserOperationDefinition } from './browser-operation-schema.js';

// LocalBrowserCommands.java:16–22,90–106. Session management shares the catalog's budget.
export const BROWSER_OPERATION_TIMEOUT_MS = 30_000;
export const BROWSER_OPERATION_INPUT_BYTES = 65_536;
export const BROWSER_OPERATION_REPORT_BYTES = 522_240;
export const BROWSER_FIXTURE_ORIGIN = 'https://browser.example.invalid';
const catalog = { ...nonvisualOperations, ...visualOperations };
const observationFields = { observe_after: 'boolean', failure_context: 'string' } as const;
const sessionField = { session_id: 'string' } as const;
const sessionCommands = {
  'browser.open': { required: { url: 'string' }, optional: {} },
  'browser.close': { required: sessionField, optional: {} },
  'browser.status': { required: {}, optional: sessionField },
} as const satisfies Record<string, { required: BrowserFields; optional: BrowserFields }>;
const operationNames = Object.keys(catalog) as BrowserOperationName[];

export type BrowserOperationName = keyof typeof catalog;
export interface BrowserObserveOptions {
  signalDiagnostics: false;
  renderFence: 'best_effort';
  failureContext: string | null;
  query: null;
  capture: null;
  redactions: false;
  audio: false;
  listen: null;
}

export interface BrowserCatalogCommand {
  name: BrowserOperationName;
  params: BrowserArguments;
  observeAfter: BrowserObserveOptions | null;
}

export type BrowserDeviceCommand =
  | { kind: 'open'; url: string }
  | { kind: 'close'; sessionId: string }
  | { kind: 'status'; sessionId: string | null }
  | { kind: 'operation'; sessionId: string; command: BrowserCatalogCommand };

export function browserCapabilities() {
  return [
    ...Object.entries(sessionCommands).map(([name, fields]) => ({ name, ...fields })),
    ...operationNames.map((name) => {
      const definition: BrowserOperationDefinition = catalog[name];
      return { name, required: { ...sessionField, ...definition.required }, optional: optionalFields(definition) };
    }),
  ].map((fields) => ({ ...fields, permissions: [], timeoutMs: BROWSER_OPERATION_TIMEOUT_MS }));
}

const integerArguments = new Set(
  browserCapabilities().flatMap(({ required, optional }) =>
    Object.entries<BrowserFieldType>({ ...required, ...optional }).filter(([, type]) => type === 'integer').map(([key]) => key)),
);

// The device's Long parser accepts integer JSON tokens. JavaScript normally collapses 1, 1.0 and 1e0.
export function browserJsonArgument(key: string, value: unknown, context?: { source?: string }): unknown {
  if (typeof value !== 'number' || !context?.source || !integerArguments.has(key)) return value;
  const source = context.source;
  return source.length <= 20 && /^-?\d+$/.test(source) ? BigInt(source) : null;
}

function optionalFields(definition: BrowserOperationDefinition): BrowserFields {
  return definition.observesAfter ? { ...definition.optional, ...observationFields } : definition.optional ?? {};
}

function observeOptions(failureContext: unknown): BrowserObserveOptions {
  return {
    signalDiagnostics: false,
    renderFence: 'best_effort',
    failureContext: typeof failureContext === 'string' ? failureContext : null,
    query: null,
    capture: null,
    redactions: false,
    audio: false,
    listen: null,
  };
}

export function parseBrowserCatalogCommand(name: string, input: unknown): BrowserCatalogCommand | null {
  if (!Object.hasOwn(catalog, name)) return null;
  const operation = name as BrowserOperationName;
  const definition: BrowserOperationDefinition = catalog[operation];
  const args = validateBrowserFields(input, definition.required, optionalFields(definition));
  if (!args) return null;
  const { observe_after, failure_context, ...operationArguments } = args;
  const params = definition.build(operationArguments);
  if (!params) return null;
  if (operation === 'browser.observe') params.options = observeOptions(failure_context);
  const observeAfter = definition.observesAfter && observe_after !== false ? observeOptions(failure_context) : null;
  return { name: operation, params, observeAfter };
}

export function parseBrowserDeviceCommand(name: string, input: unknown): BrowserDeviceCommand | null {
  switch (name) {
    case 'browser.open': {
      const args = validateBrowserFields(input, sessionCommands[name].required);
      return args ? { kind: 'open', url: args.url as string } : null;
    }
    case 'browser.close': {
      const args = validateBrowserFields(input, sessionCommands[name].required);
      return args ? { kind: 'close', sessionId: args.session_id as string } : null;
    }
    case 'browser.status': {
      const args = validateBrowserFields(input, undefined, sessionCommands[name].optional);
      return args ? { kind: 'status', sessionId: (args.session_id as string | undefined) ?? null } : null;
    }
    default: {
      const object = browserRecord(input);
      if (!object || !Object.hasOwn(object, 'session_id')) return null;
      const { session_id, ...args } = object;
      if (typeof session_id !== 'string') return null;
      const command = parseBrowserCatalogCommand(name, args);
      return command ? { kind: 'operation', sessionId: session_id, command } : null;
    }
  }
}

export function remainingBrowserBudget(remainingMs: number, startedNs: bigint, nowNs: bigint): number {
  const elapsedMs = nowNs > startedNs ? (nowNs - startedNs) / 1_000_000n : 0n;
  return elapsedMs >= BigInt(remainingMs) ? 0 : remainingMs - Number(elapsedMs);
}

export function browserNavigationUrl(value: string): URL | null {
  // Reject characters and authority forms that the WHATWG URL parser would silently repair.
  if (value.length > 8192 || /[\u0000-\u0020\u007f\\<>"{}|^`]/u.test(value) || /%(?![0-9a-f]{2})/iu.test(value)) return null;
  const authority = /^https:\/\/([^/?#]+)/iu.exec(value)?.[1];
  if (!authority) return null;
  const endpoint = /^(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?::(\d*))?$/iu.exec(authority);
  if (!endpoint || (endpoint[2] && (+endpoint[2] < 1 || +endpoint[2] > 65535))) return null;
  try {
    const url = new URL(value);
    return url.hostname && url.protocol === 'https:' && !url.username && !url.password ? url : null;
  } catch { return null; }
}
