import { constants } from 'node:fs';
import { open } from 'node:fs/promises';

export class SourceError extends Error {
  constructor(readonly reason: 'file_unavailable' | 'invalid_file') { super(reason); }
}

/** Bounded regular local files only; never leak file paths, contents or native errors. */
export async function readSourceJson(path: string): Promise<unknown> {
  let file;
  try { file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK); }
  catch { throw new SourceError('file_unavailable'); }
  try {
    const limit = 262_144;
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > limit) throw new SourceError('invalid_file');
    const bytes = Buffer.alloc(limit + 1);
    let size = 0;
    while (size < bytes.length) {
      const { bytesRead } = await file.read(bytes, size, bytes.length - size, size);
      if (!bytesRead) break;
      size += bytesRead;
    }
    if (size > limit) throw new SourceError('invalid_file');
    return JSON.parse(bytes.subarray(0, size).toString('utf8')) as unknown;
  } catch (error) {
    if (error instanceof SourceError) throw error;
    throw new SourceError('invalid_file');
  } finally { await file.close(); }
}

export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new SourceError('invalid_file');
  return value as Record<string, unknown>;
}

export function onlyKeys(row: Record<string, unknown>, keys: readonly string[]): void {
  if (Object.keys(row).some((key) => !keys.includes(key))) throw new SourceError('invalid_file');
}

export function sourceText(value: unknown, max = 120): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\x00-\x1f\x7f]/.test(value)) throw new SourceError('invalid_file');
  return value.trim();
}

export function sourceInteger(value: unknown, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) throw new SourceError('invalid_file');
  return value;
}
