import {
  browserInteger, browserRecord, browserTarget,
  type BrowserArguments, type BrowserOperationDefinition,
} from './browser-operation-schema.js';

interface BrowserPoint {
  x: number;
  y: number;
}

interface CoordinateScope {
  document: string;
  viewport: string;
}

const captureFields = {
  max_width: 'integer', max_height: 'integer', image_format: 'string',
} as const;
const coordinateScopeField = { coordinate_scope: 'object' } as const;

// BrowserVisualOperationsKt.java:13–17,80–125 and classes6.dex 0x6b75f0.
function captureOptions(args: BrowserArguments): BrowserArguments | null {
  const format = args.image_format ?? 'jpeg';
  if (format !== 'jpeg' && format !== 'png') return null;
  const options: BrowserArguments = { image_format: format };
  for (const key of ['max_width', 'max_height'] as const) {
    if (args[key] === undefined) continue;
    const size = browserInteger(args[key], 1, 4096);
    if (size === null) return null;
    options[key] = size;
  }
  return options;
}

function point(input: unknown): BrowserPoint | null {
  const record = browserRecord(input);
  if (!record || Object.keys(record).length !== 2 || !Object.hasOwn(record, 'x') || !Object.hasOwn(record, 'y')) return null;
  const { x, y } = record;
  if (typeof x !== 'number' || !Number.isFinite(x) || typeof y !== 'number' || !Number.isFinite(y)) return null;
  return { x, y };
}

function coordinateScope(input: unknown): CoordinateScope | null {
  const record = browserRecord(input);
  if (!record || Object.keys(record).length !== 2 || !Object.hasOwn(record, 'document') || !Object.hasOwn(record, 'viewport')) return null;
  const { document, viewport } = record;
  if (typeof document !== 'string' || typeof viewport !== 'string') return null;
  return { document, viewport };
}

export const visualOperations = {
  'browser.capture': {
    optional: captureFields,
    build: captureOptions,
  },
  'browser.capture_challenge': {
    required: { ref: 'string', scope: 'string', expected_document: 'string' },
    optional: captureFields,
    build(args) {
      const target = browserTarget(args);
      const options = captureOptions(args);
      if (!target || !options) return null;
      return { ...options, ...target, expected_document: args.expected_document };
    },
  },
  'browser.click_at': {
    required: { point: 'object', ...coordinateScopeField },
    optional: { button: 'string', double: 'boolean' },
    observesAfter: true,
    build(args) {
      const position = point(args.point);
      const scope = coordinateScope(args.coordinate_scope);
      if (!position || !scope) return null;
      const button = args.button ?? 'left';
      if (button !== 'left' && button !== 'middle' && button !== 'right') return null;
      return { point: position, coordinate_scope: scope, button, clicks: args.double === true ? 2 : 1 };
    },
  },
  'browser.pointer_path': {
    required: { action: 'string', points: 'array', ...coordinateScopeField },
    optional: { motion_profile: 'string', click_hold_ms: 'integer', challenge_proof: 'string' },
    observesAfter: true,
    build(args) {
      const { action, points, challenge_proof } = args;
      if (action !== 'click' && action !== 'hover' && action !== 'drag') return null;
      const scope = coordinateScope(args.coordinate_scope);
      if (!scope || !Array.isArray(points) || points.length < 1 || points.length > 256) return null;
      const profile = args.motion_profile ?? 'subtle';
      if (profile !== 'subtle' && profile !== 'natural') return null;
      const positions: BrowserPoint[] = [];
      // classes6.dex 0x6b7a64: a malformed point rejects the whole path.
      for (const input of points) {
        const position = point(input);
        if (!position) return null;
        positions.push(position);
      }
      const path: BrowserArguments = { action, points: positions, coordinate_scope: scope, motion_profile: profile };
      if (args.click_hold_ms !== undefined) {
        const hold = browserInteger(args.click_hold_ms, 0, 1000);
        if (hold === null) return null;
        path.click_hold_ms = hold;
      }
      if (challenge_proof !== undefined) path.challenge_proof = challenge_proof;
      return path;
    },
  },
} satisfies Record<string, BrowserOperationDefinition>;
