import { constants, closeSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { AppError } from './errors.js';

export function privateDirectory(root: string, parts: string[] = [], create = true): string {
  if (create) mkdirSync(root, { recursive: true, mode: 0o700 });
  if (lstatSync(root).isSymbolicLink()) throw new AppError('file_path_unsafe');
  const base = realpathSync(root); let path = base;
  for (const part of parts) {
    if (!/^[a-zA-Z0-9_-]+$/.test(part)) throw new AppError('file_path_unsafe');
    path = join(path, part);
    if (create) mkdirSync(path, { recursive: true, mode: 0o700 });
    if (lstatSync(path).isSymbolicLink() || realpathSync(path) !== path) throw new AppError('file_path_unsafe');
  }
  return path;
}
export function readLocal(root: string, name: string, max = 8 * 1024 * 1024): Buffer {
  const base = realpathSync(root), path = join(base, name), rel = relative(base, path);
  if (!rel || isAbsolute(rel) || rel.startsWith(`..${sep}`) || rel === '..' || realpathSync(dirname(path)) !== dirname(path)) throw new AppError('file_path_unsafe');
  const entry = lstatSync(path);
  if (!entry.isFile() || entry.nlink !== 1 || realpathSync(path) !== path) throw new AppError('file_path_unsafe');
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const before = fstatSync(fd);
    if (!before.isFile() || before.nlink !== 1 || before.size > max || before.dev !== entry.dev || before.ino !== entry.ino) throw new AppError('file_path_unsafe');
    const bytes = readFileSync(fd), after = fstatSync(fd);
    if (bytes.length !== before.size || after.mtimeMs !== before.mtimeMs || after.size !== before.size) throw new AppError('file_changed', 409);
    return bytes;
  } finally { closeSync(fd); }
}
export function writePrivate(path: string, bytes: Uint8Array): void { writeFileSync(path, bytes, { mode: 0o600, flag: 'wx' }); }
