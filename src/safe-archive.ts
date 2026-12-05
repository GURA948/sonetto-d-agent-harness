import { zipSync } from 'fflate';
import { inflateRawSync } from 'node:zlib';
import { AppError } from './errors.js';
import { createHash } from 'node:crypto';

export const hashBytes = (value: Uint8Array | string) => createHash('sha256').update(value).digest('hex');
export const ARCHIVE_LIMIT = 32 * 1024 * 1024;
export function archivePath(name: string): boolean {
  return typeof name === 'string' && name.length <= 240 && /^[a-zA-Z0-9_.\[\]\-/]+$/.test(name) && !name.startsWith('/') && name.split('/').every((part) => part !== '.' && part !== '..' && part !== '' && (!part.startsWith('.') || part === '.rels'));
}
const crcTable = Array.from({ length: 256 }, (_, i) => { let n = i; for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1; return n >>> 0; });
export function crc32(data: Uint8Array): number { let n = 0xffffffff; for (const byte of data) n = crcTable[(n ^ byte) & 255]! ^ (n >>> 8); return (n ^ 0xffffffff) >>> 0; }

/** Validate central AND local headers before decompression. No filesystem extraction, workers or ZIP64. */
export function readZip(input: Uint8Array, limit = ARCHIVE_LIMIT, maxEntries = 2000): Record<string, Buffer> {
  const bytes = Buffer.from(input);
  const invalid = () => new AppError('archive_invalid', 400);
  if (bytes.length > limit || bytes.length < 22) throw invalid();
  let end = bytes.length - 22;
  const floor = Math.max(0, end - 65535);
  while (end >= floor && bytes.readUInt32LE(end) !== 0x06054b50) end--;
  if (end < floor || end + 22 + bytes.readUInt16LE(end + 20) !== bytes.length || bytes.readUInt16LE(end + 4) || bytes.readUInt16LE(end + 6)) throw invalid();
  const count = bytes.readUInt16LE(end + 10), centralSize = bytes.readUInt32LE(end + 12), centralStart = bytes.readUInt32LE(end + 16);
  if (!count || count > maxEntries || count !== bytes.readUInt16LE(end + 8) || centralStart + centralSize !== end) throw invalid();
  const result: Record<string, Buffer> = Object.create(null), ranges: [number, number][] = [];
  let offset = centralStart, total = 0;
  for (let i = 0; i < count; i++) {
    if (offset + 46 > end || bytes.readUInt32LE(offset) !== 0x02014b50) throw invalid();
    const flags = bytes.readUInt16LE(offset + 8), method = bytes.readUInt16LE(offset + 10), crc = bytes.readUInt32LE(offset + 16);
    const compressed = bytes.readUInt32LE(offset + 20), size = bytes.readUInt32LE(offset + 24), n = bytes.readUInt16LE(offset + 28);
    const extra = bytes.readUInt16LE(offset + 30), comment = bytes.readUInt16LE(offset + 32), local = bytes.readUInt32LE(offset + 42);
    const attributes = bytes.readUInt32LE(offset + 38), mode = (attributes >>> 16) & 0xf000;
    if (offset + 46 + n + extra + comment > end || flags & ~0x808 || ![0, 8].includes(method) || [0xa000, 0x4000].includes(mode) || bytes.readUInt16LE(offset + 34)) throw invalid();
    const name = bytes.subarray(offset + 46, offset + 46 + n).toString('utf8');
    if (!archivePath(name) || Object.hasOwn(result, name) || size > limit || (total += size) > limit || local + 30 > centralStart || bytes.readUInt32LE(local) !== 0x04034b50) throw invalid();
    const ln = bytes.readUInt16LE(local + 26), le = bytes.readUInt16LE(local + 28), start = local + 30 + ln + le;
    if (bytes.readUInt16LE(local + 6) !== flags || bytes.readUInt16LE(local + 8) !== method || start + compressed > centralStart || bytes.subarray(local + 30, local + 30 + ln).toString('utf8') !== name) throw invalid();
    if (!(flags & 8) && (bytes.readUInt32LE(local + 14) !== crc || bytes.readUInt32LE(local + 18) !== compressed || bytes.readUInt32LE(local + 22) !== size)) throw invalid();
    if (ranges.some(([a, b]) => local < b && start + compressed > a)) throw invalid();
    ranges.push([local, start + compressed]);
    let data: Uint8Array;
    try { const source = bytes.subarray(start, start + compressed); data = method === 0 ? source : inflateRawSync(source, { maxOutputLength: size + 1 }); }
    catch { throw invalid(); }
    if (data.length !== size || crc32(data) !== crc) throw invalid();
    result[name] = Buffer.from(data); offset += 46 + n + extra + comment;
  }
  if (offset !== end) throw invalid(); return result;
}

export interface ArchiveManifest { format: 'muse-local'; version: 1; kind: 'export' | 'backup'; createdAt: number; entries: { path: string; size: number; sha256: string }[]; details: Record<string, unknown> }
export function makeArchive(kind: ArchiveManifest['kind'], files: Record<string, Uint8Array>, details: Record<string, unknown>, now: number): Buffer {
  const entries = Object.entries(files).map(([path, bytes]) => { if (!archivePath(path) || path === 'manifest.json') throw new AppError('archive_invalid'); return { path, size: bytes.length, sha256: hashBytes(bytes) }; });
  const manifest: ArchiveManifest = { format: 'muse-local', version: 1, kind, createdAt: now, entries, details };
  const metadata = Buffer.from(JSON.stringify(manifest));
  if (entries.reduce((sum, item) => sum + item.size, metadata.length) > ARCHIVE_LIMIT || entries.length > 1999) throw new AppError('archive_too_large', 413);
  const archive = zipSync({ ...files, 'manifest.json': metadata }, { level: 6 });
  if (archive.length > ARCHIVE_LIMIT) throw new AppError('archive_too_large', 413);
  return Buffer.from(archive);
}
export function verifyArchive(input: Uint8Array, kind: ArchiveManifest['kind']) {
  const files = readZip(input); let manifest: ArchiveManifest;
  try { manifest = JSON.parse(files['manifest.json']!.toString('utf8')) as ArchiveManifest; } catch { throw new AppError('archive_invalid'); }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest) || manifest.format !== 'muse-local' || manifest.version !== 1 || manifest.kind !== kind || !Array.isArray(manifest.entries) || !Number.isSafeInteger(manifest.createdAt) || !manifest.details || typeof manifest.details !== 'object' || Array.isArray(manifest.details)) throw new AppError('archive_invalid');
  const seen = new Set<string>();
  for (const entry of manifest.entries) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry) || typeof entry.path !== 'string' || !Number.isSafeInteger(entry.size) || entry.size < 0 || typeof entry.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(entry.sha256) || !archivePath(entry.path) || entry.path === 'manifest.json' || seen.has(entry.path) || files[entry.path]?.length !== entry.size || hashBytes(files[entry.path]!) !== entry.sha256) throw new AppError('archive_checksum_failed');
    seen.add(entry.path);
  }
  if (seen.size + 1 !== Object.keys(files).length) throw new AppError('archive_invalid');
  return { files, manifest };
}
