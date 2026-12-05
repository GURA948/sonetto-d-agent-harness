import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { MAX_TEXT_BYTES, fileChangeLineCount, revision } from '../project-edit.mjs';

// Persistent operation receipts for create_project_file / edit_project_text.
// The key is derived only from the logical operation, so a retry gets the same
// receipt even when DSH assigns a new tool call id.
export const FILE_RECEIPT_VERSION = 1;

export const textHash = value => createHash('sha256').update(value, 'utf8').digest('hex');
const keyHash = parts => createHash('sha256').update(JSON.stringify(parts), 'utf8').digest('hex');

export function fileReceiptDirectory(env = process.env) {
  const configured = env.MUSE_HARNESS_FILE_RECEIPTS;
  if (configured) return configured;
  return env.MUSE_HARNESS_EDIT_JOURNAL || undefined;
}

// Creation ownership is tracked separately from completed receipts: the marker
// must be durable before the file is opened, while the done receipt is written
// only after the file exists. A per-job receipt directory still shares this
// directory across jobs, so a second session cannot claim another session's
// identical creation.
export function fileReceiptOwnersDirectory(env = process.env) {
  const configured = env.MUSE_HARNESS_FILE_RECEIPT_OWNERS;
  if (configured) return configured;
  return fileReceiptDirectory(env);
}

export function createReceiptKey({ session, target, text }) {
  return keyHash(['create', session, target, textHash(text)]);
}

export function createOwnerKey({ session, target, text }) {
  return keyHash(['create-owner', session, target, textHash(text)]);
}

export function editReceiptKey({ session, target, before, oldText, newText }) {
  return keyHash(['edit', session, target, before, textHash(oldText), textHash(newText)]);
}

const validHash = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const validReceipt = receipt => Boolean(receipt) && receipt.version === FILE_RECEIPT_VERSION &&
  (receipt.kind === 'create' || receipt.kind === 'edit') &&
  typeof receipt.session === 'string' && typeof receipt.target === 'string' &&
  (receipt.before === null || validHash(receipt.before)) && validHash(receipt.after) &&
  (receipt.state === 'pending' || receipt.state === 'done') &&
  receipt.result && typeof receipt.result === 'object' && !Array.isArray(receipt.result) &&
  typeof receipt.createdAt === 'string';

const receiptName = key => validHash(key) ? key + '.json' : undefined;

export async function readFileReceipt(directory, key) {
  if (!directory) return undefined;
  const name = receiptName(key);
  if (!name) return undefined;
  let raw;
  try {
    raw = await readFile(join(directory, name), 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
  try {
    const receipt = JSON.parse(raw);
    return validReceipt(receipt) ? receipt : undefined;
  } catch {
    return undefined;
  }
}

export async function writeFileReceipt(directory, key, receipt) {
  if (!directory) return;
  const name = receiptName(key);
  if (!name) throw Error('Invalid file receipt key.');
  if (!validReceipt(receipt)) throw Error('Invalid file receipt.');
  await writeJsonAtomic(directory, name, receipt);
}

async function writeJsonAtomic(directory, name, value) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const target = join(directory, name);
  const temporary = target + '.tmp-' + process.pid + '-' + randomUUID();
  try {
    await writeFile(temporary, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
    await rename(temporary, target);
  } catch (error) {
    await unlink(temporary).catch(() => {});
    throw error;
  }
}

const validCreateOwner = owner => Boolean(owner) && owner.version === FILE_RECEIPT_VERSION &&
  owner.kind === 'create-owner' && typeof owner.session === 'string' && typeof owner.target === 'string' &&
  validHash(owner.textHash) && typeof owner.createdAt === 'string';

// Owner markers live in a dedicated subdirectory so receipt scans never treat
// them as completed operations. The key includes the session so concurrent
// sessions cannot overwrite each other's intent; findCreateOwners still lists
// every session's marker for the same target.
const ownerDirectory = directory => join(directory, 'owners');

export async function readCreateOwner(directory, key) {
  if (!directory) return undefined;
  const name = receiptName(key);
  if (!name) return undefined;
  let raw;
  try {
    raw = await readFile(join(ownerDirectory(directory), name), 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
  try {
    const owner = JSON.parse(raw);
    return validCreateOwner(owner) ? owner : undefined;
  } catch {
    return undefined;
  }
}

// Strict: a marker write failure must escape and stop the creation before
// open(target, 'wx') publishes any file effect.
export async function writeCreateOwner(directory, key, owner) {
  if (!directory) return;
  const name = receiptName(key);
  if (!name) throw Error('Invalid file creation owner key.');
  if (!validCreateOwner(owner)) throw Error('Invalid file creation owner.');
  await writeJsonAtomic(ownerDirectory(directory), name, owner);
}

export async function findCreateOwners(directory, { target }) {
  if (!directory) return [];
  let names;
  try {
    names = await readdir(ownerDirectory(directory));
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const found = [];
  for (const name of names) {
    if (!/^[0-9a-f]{64}\.json$/.test(name)) continue;
    let owner;
    try {
      owner = JSON.parse(await readFile(join(ownerDirectory(directory), name), 'utf8'));
    } catch {
      continue;
    }
    if (!validCreateOwner(owner) || owner.target !== target) continue;
    found.push({ key: name.slice(0, -5), owner });
  }
  return found;
}

export async function findEditReceipts(directory, { session, target, oldText, newText }) {
  if (!directory) return [];
  let names;
  try {
    names = await readdir(directory);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const oldTextHash = textHash(oldText), newTextHash = textHash(newText);
  const found = [];
  for (const name of names) {
    if (!/^[0-9a-f]{64}\.json$/.test(name)) continue;
    let receipt;
    try {
      receipt = JSON.parse(await readFile(join(directory, name), 'utf8'));
    } catch {
      continue;
    }
    if (!validReceipt(receipt) || receipt.kind !== 'edit' || receipt.session !== session ||
        receipt.target !== target || receipt.oldTextHash !== oldTextHash || receipt.newTextHash !== newTextHash)
      continue;
    found.push({ key: name.slice(0, -5), receipt });
  }
  return found;
}

export async function findCreateReceipts(directory, { target, text }) {
  if (!directory) return [];
  let names;
  try {
    names = await readdir(directory);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const digest = textHash(text);
  const found = [];
  for (const name of names) {
    if (!/^[0-9a-f]{64}\.json$/.test(name)) continue;
    let receipt;
    try {
      receipt = JSON.parse(await readFile(join(directory, name), 'utf8'));
    } catch {
      continue;
    }
    if (!validReceipt(receipt) || receipt.kind !== 'create' || receipt.target !== target || receipt.after !== digest)
      continue;
    found.push({ key: name.slice(0, -5), receipt });
  }
  return found;
}

export function staleFileError() {
  return Object.assign(new Error('File changed since your read. Read it again.'), { code: 'STALE_FILE' });
}

// Mirrors editProjectText's validation/transformation so the pending receipt can
// be written before editProjectText publishes its lock-file rename. The publish
// itself still goes through editProjectText's existing CAS chain.
export function planEditText(bytes, prior, oldText, newText) {
  if (!prior) throw Error('Read the lines to change in this session before editing.');
  if (revision(bytes) !== prior.revision) throw staleFileError();
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  if (text.includes('\0')) throw Error('Editing requires a UTF-8 text file.');
  const crlf = text.includes('\r\n') && !/(?<!\r)\n/.test(text);
  const lineEndings = value => crlf ? value.replace(/\r?\n/g, '\r\n') : value;
  const before = lineEndings(oldText), after = lineEndings(newText);
  const offset = text.indexOf(before);
  if (!before || before === after || offset < 0 || text.indexOf(before, offset + 1) !== -1)
    throw Error('Specify a unique, nonempty oldText and a different replacement.');
  if (!(prior.ranges ?? [prior]).some(range => offset >= range.start && offset + before.length <= range.end))
    throw Error('Read the range containing the replacement before editing.');
  const updated = text.slice(0, offset) + after + text.slice(offset + before.length);
  if (Buffer.byteLength(updated) > MAX_TEXT_BYTES) throw Error('Edited document exceeds the text reader limit.');
  const start = offset ? text.lastIndexOf('\n', offset - 1) + 1 : 0;
  const boundary = text.indexOf('\n', offset + before.length);
  const end = boundary === -1 ? text.length : boundary;
  const removed = text.slice(start, end);
  const inserted = text.slice(start, offset) + after + text.slice(offset + before.length, end);
  return { before: prior.revision, after: revision(updated), line: text.slice(0, start).split('\n').length,
    additions: fileChangeLineCount(inserted), deletions: fileChangeLineCount(removed),
    removed: removed.slice(0, 320), inserted: inserted.slice(0, 320),
    truncated: removed.length > 320 || inserted.length > 320 };
}
