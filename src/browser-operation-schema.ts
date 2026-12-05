export type BrowserArguments = Record<string, unknown>;
export type BrowserFieldType = 'string' | 'integer' | 'number' | 'boolean' | 'object' | 'array';
export type BrowserFields = Readonly<Record<string, BrowserFieldType>>;

export interface BrowserOperationDefinition {
  required?: BrowserFields;
  optional?: BrowserFields;
  observesAfter?: boolean;
  build(args: BrowserArguments): BrowserArguments | null;
}

export function browserRecord(input: unknown): BrowserArguments | null {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return null;
  const prototype = Object.getPrototypeOf(input);
  return prototype === Object.prototype || prototype === null ? input as BrowserArguments : null;
}

export function browserInteger(input: unknown, min: number, max: number): number | null {
  if (typeof input === 'bigint') return input >= BigInt(min) && input <= BigInt(max) ? Number(input) : null;
  return typeof input === 'number' && Number.isSafeInteger(input) && input >= min && input <= max ? input : null;
}

export function browserTarget(args: BrowserArguments): { ref: string; scope: string } | null | undefined {
  if (args.ref === undefined && args.scope === undefined) return null;
  if (typeof args.ref === 'string' && typeof args.scope === 'string') return { ref: args.ref, scope: args.scope };
  return undefined;
}

export function validateBrowserFields(
  input: unknown, required: BrowserFields = {}, optional: BrowserFields = {},
): BrowserArguments | null {
  const object = browserRecord(input);
  if (!object || Object.keys(required).some((key) => !Object.hasOwn(object, key))) return null;
  for (const [key, value] of Object.entries(object)) {
    const type = Object.hasOwn(required, key) ? required[key] : Object.hasOwn(optional, key) ? optional[key] : undefined;
    if (!type || !fieldMatches(type, value)) return null;
  }
  return object;
}

function fieldMatches(type: BrowserFieldType, value: unknown): boolean {
  switch (type) {
    case 'integer':
      return typeof value === 'bigint'
        ? value >= -9_223_372_036_854_775_808n && value <= 9_223_372_036_854_775_807n
        : typeof value === 'number' && Number.isSafeInteger(value);
    case 'number': return typeof value === 'number' && Number.isFinite(value);
    case 'object': return browserRecord(value) !== null;
    case 'array': return Array.isArray(value);
    default: return typeof value === type;
  }
}
