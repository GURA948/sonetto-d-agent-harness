import { createHash, randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';
import { apply } from '../harness/tools.mjs';
import { createOwnerKey, writeCreateOwner } from '../harness/runtime/file-receipts.mjs';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');

function setEnvironment(t, key, value) {
  const previous = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
  t.after(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  });
}

function useReceipts(t, directory, owners = directory) {
  setEnvironment(t, 'MUSE_HARNESS_FILE_RECEIPTS', directory);
  setEnvironment(t, 'MUSE_HARNESS_FILE_RECEIPT_OWNERS', owners);
  setEnvironment(t, 'MUSE_HARNESS_EDIT_JOURNAL', undefined);
}

function useFallbackJournal(t, directory) {
  setEnvironment(t, 'MUSE_HARNESS_FILE_RECEIPTS', undefined);
  setEnvironment(t, 'MUSE_HARNESS_FILE_RECEIPT_OWNERS', undefined);
  setEnvironment(t, 'MUSE_HARNESS_EDIT_JOURNAL', directory);
}

function useNoReceipts(t) {
  setEnvironment(t, 'MUSE_HARNESS_FILE_RECEIPTS', undefined);
  setEnvironment(t, 'MUSE_HARNESS_FILE_RECEIPT_OWNERS', undefined);
  setEnvironment(t, 'MUSE_HARNESS_EDIT_JOURNAL', undefined);
}

async function fixture(t, { traceFailure = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'sonetto-file-receipts-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, 'workspace');
  await mkdir(workspace, { recursive: true });
  const trace = join(root, 'actions.jsonl');
  if (traceFailure) await mkdir(trace);
  const tools = new Map();
  apply({ on() {}, tools: { register(tool) { tools.set(tool.name, tool); } }, get() {} },
    { workspace, filePath: workspace, editable: true, trace });
  return { root, workspace, trace, tools, session: randomUUID() };
}

async function breakTrace(fx) {
  await rm(fx.trace, { force: true });
  await mkdir(fx.trace, { recursive: true });
}

async function call(fx, name, input, { session = fx.session, callId = randomUUID() } = {}) {
  return fx.tools.get(name).execute(input, { agent: { session: { id: session, header: {} }, options: {} },
    signal: new AbortController().signal, callId });
}

async function receiptFiles(directory) {
  try {
    return (await readdir(directory)).filter(name => /^[0-9a-f]{64}\.json$/.test(name)).sort();
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

async function readReceipts(directory) {
  const names = await receiptFiles(directory);
  return Promise.all(names.map(async name => ({ name, receipt: JSON.parse(await readFile(join(directory, name), 'utf8')) })));
}

async function ownerFiles(directory) {
  try {
    return (await readdir(join(directory, 'owners'))).filter(name => /^[0-9a-f]{64}\.json$/.test(name)).sort();
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

async function readOwners(directory) {
  const names = await ownerFiles(directory);
  return Promise.all(names.map(async name =>
    ({ name, owner: JSON.parse(await readFile(join(directory, 'owners', name), 'utf8')) })));
}

function captureErrors(t) {
  const previous = console.error;
  const messages = [];
  console.error = (...args) => { messages.push(args.map(String).join(' ')); };
  t.after(() => { console.error = previous; });
  return messages;
}

test('create_project_file stores a durable receipt and returns success when trace append fails', async t => {
  const fx = await fixture(t, { traceFailure: true });
  const receipts = join(fx.root, 'receipts');
  useReceipts(t, receipts);
  const errors = captureErrors(t);
  const result = await call(fx, 'create_project_file', { path: 'note.txt', text: 'Hello\n' });
  assert.equal(result.file, 'note.txt');
  assert.equal(result.additions, 1);
  assert.equal(result.sha256, digest('Hello\n'));
  assert.deepEqual(result.artifact, { relativePath: 'note.txt', sizeBytes: 6 });
  assert.equal(await readFile(join(fx.workspace, 'note.txt'), 'utf8'), 'Hello\n');
  const stored = await readReceipts(receipts);
  assert.equal(stored.length, 1);
  assert.equal(stored[0].receipt.version, 1);
  assert.equal(stored[0].receipt.kind, 'create');
  assert.equal(stored[0].receipt.state, 'done');
  assert.equal(stored[0].receipt.before, null);
  assert.equal(stored[0].receipt.after, result.sha256);
  assert.equal(stored[0].receipt.target, join(fx.workspace, 'note.txt'));
  assert.deepEqual(stored[0].receipt.result, result);
  assert.ok(errors.some(message => /trace/i.test(message)), 'trace failure should be logged without failing the tool');
});

test('repeating the same create returns the original result without EEXIST or a second receipt', async t => {
  const fx = await fixture(t);
  const receipts = join(fx.root, 'receipts');
  useReceipts(t, receipts);
  const first = await call(fx, 'create_project_file', { path: 'note.txt', text: 'Same bytes\n' });
  const bytes = await readFile(join(fx.workspace, 'note.txt'));
  const second = await call(fx, 'create_project_file', { path: 'note.txt', text: 'Same bytes\n' });
  assert.deepEqual(second, first);
  assert.deepEqual(await readFile(join(fx.workspace, 'note.txt')), bytes);
  assert.equal((await receiptFiles(receipts)).length, 1);
});

test("create recovers an identical existing file only with this session's durable ownership marker", async t => {
  const fx = await fixture(t);
  const receipts = join(fx.root, 'receipts');
  useReceipts(t, receipts);
  const target = join(fx.workspace, 'note.txt'), text = 'Interrupted\n';
  await writeCreateOwner(receipts, createOwnerKey({ session: fx.session, target, text }),
    { version: 1, kind: 'create-owner', session: fx.session, target, textHash: digest(text),
      createdAt: new Date().toISOString() });
  await writeFile(target, text);
  const result = await call(fx, 'create_project_file', { path: 'note.txt', text });
  assert.equal(result.file, 'note.txt');
  assert.equal(result.sha256, digest(text));
  assert.equal(await readFile(target, 'utf8'), text);
  const stored = await readReceipts(receipts);
  assert.equal(stored.length, 1);
  assert.equal(stored[0].receipt.state, 'done');
  assert.equal(stored[0].receipt.after, result.sha256);
  assert.deepEqual(stored[0].receipt.result, result);
  assert.equal((await readOwners(receipts)).length, 1);
});

test('create rejects an identical existing file that has no durable ownership record', async t => {
  const fx = await fixture(t);
  const receipts = join(fx.root, 'receipts');
  useReceipts(t, receipts);
  const target = join(fx.workspace, 'note.txt'), text = 'Unowned\n';
  await writeFile(target, text);
  await assert.rejects(call(fx, 'create_project_file', { path: 'note.txt', text }),
    error => error.code === 'EEXIST');
  assert.equal(await readFile(target, 'utf8'), text);
  assert.deepEqual(await receiptFiles(receipts), []);
  assert.deepEqual(await ownerFiles(receipts), []);
});

test('create rejects a missing path claimed by another session ownership marker', async t => {
  const fx = await fixture(t);
  const receipts = join(fx.root, 'receipts');
  useReceipts(t, receipts);
  const target = join(fx.workspace, 'claimed.txt'), text = 'Claimed\n', other = randomUUID();
  await writeCreateOwner(receipts, createOwnerKey({ session: other, target, text }),
    { version: 1, kind: 'create-owner', session: other, target, textHash: digest(text),
      createdAt: new Date().toISOString() });
  await assert.rejects(call(fx, 'create_project_file', { path: 'claimed.txt', text }),
    error => error.code === 'EEXIST');
  await assert.rejects(readFile(target), { code: 'ENOENT' });
  assert.deepEqual(await receiptFiles(receipts), []);
});

test('another session cannot reuse an identical create receipt', async t => {
  const fx = await fixture(t);
  const receipts = join(fx.root, 'receipts');
  useReceipts(t, receipts);
  await call(fx, 'create_project_file', { path: 'note.txt', text: 'Owned by first session\n' });
  await assert.rejects(call(fx, 'create_project_file', { path: 'note.txt', text: 'Owned by first session\n' },
    { session: randomUUID() }), error => error.code === 'EEXIST');
  assert.equal(await readFile(join(fx.workspace, 'note.txt'), 'utf8'), 'Owned by first session\n');
  assert.equal((await receiptFiles(receipts)).length, 1);
});

test('per-job receipt directories share ownership markers so a second job cannot claim the same file', async t => {
  const fx = await fixture(t);
  const root = join(fx.root, 'file-receipts'), firstDirectory = join(root, 'job-A'), secondDirectory = join(root, 'job-B');
  const owners = join(fx.root, 'shared-owners');
  setEnvironment(t, 'MUSE_HARNESS_EDIT_JOURNAL', undefined);
  setEnvironment(t, 'MUSE_HARNESS_FILE_RECEIPTS', firstDirectory);
  setEnvironment(t, 'MUSE_HARNESS_FILE_RECEIPT_OWNERS', owners);
  const first = await call(fx, 'create_project_file', { path: 'note.txt', text: 'Shared bytes\n' });
  process.env.MUSE_HARNESS_FILE_RECEIPTS = secondDirectory;
  const secondSession = randomUUID();
  await assert.rejects(call(fx, 'create_project_file', { path: 'note.txt', text: 'Shared bytes\n' },
    { session: secondSession }), error => error.code === 'EEXIST');
  assert.equal(await readFile(join(fx.workspace, 'note.txt'), 'utf8'), 'Shared bytes\n');
  const firstReceipts = await readReceipts(firstDirectory);
  assert.equal(firstReceipts.length, 1);
  assert.equal(firstReceipts[0].receipt.session, fx.session);
  assert.equal(firstReceipts[0].receipt.state, 'done');
  assert.deepEqual(firstReceipts[0].receipt.result, first);
  assert.deepEqual(await receiptFiles(secondDirectory), []);
  const markers = await readOwners(owners);
  assert.equal(markers.length, 1);
  assert.equal(markers[0].owner.session, fx.session);
});

test('create fails before touching the file when the ownership directory is not writable', async t => {
  const fx = await fixture(t);
  const receipts = join(fx.root, 'receipts'), owners = join(fx.root, 'owners');
  useReceipts(t, receipts, owners);
  const target = join(fx.workspace, 'note.txt');
  const root = process.getuid?.() === 0;
  if (root) {
    // chmod cannot deny root; a regular file at the marker directory path
    // still makes the strict ownership write fail before open(target, 'wx').
    await writeFile(owners, 'not a directory');
  } else {
    await mkdir(owners, { recursive: true });
    await chmod(owners, 0o500);
    t.after(() => chmod(owners, 0o700).catch(() => {}));
  }
  await assert.rejects(call(fx, 'create_project_file', { path: 'note.txt', text: 'Blocked\n' }),
    error => root ? error.code === 'ENOTDIR' : ['EACCES', 'EPERM'].includes(error.code));
  await assert.rejects(readFile(target), { code: 'ENOENT' });
  assert.deepEqual(await receiptFiles(receipts), []);
  if (root) process.env.MUSE_HARNESS_FILE_RECEIPT_OWNERS = join(fx.root, 'owners-writable');
  else await chmod(owners, 0o700);
  const retried = await call(fx, 'create_project_file', { path: 'note.txt', text: 'Blocked\n' });
  assert.equal(retried.sha256, digest('Blocked\n'));
  assert.equal(await readFile(target, 'utf8'), 'Blocked\n');
  assert.equal((await receiptFiles(receipts)).length, 1);
  assert.equal((await readOwners(process.env.MUSE_HARNESS_FILE_RECEIPT_OWNERS)).length, 1);
});

test('a create whose done receipt cannot be written recovers for its owner but never for another session', async t => {
  const fx = await fixture(t);
  const receipts = join(fx.root, 'receipts'), owners = join(fx.root, 'owners');
  await mkdir(owners, { recursive: true });
  const root = process.getuid?.() === 0;
  if (root) await writeFile(receipts, 'not a directory');
  else {
    await mkdir(receipts);
    await chmod(receipts, 0o500);
    t.after(() => chmod(receipts, 0o700).catch(() => {}));
  }
  useReceipts(t, receipts, owners);
  const target = join(fx.workspace, 'note.txt'), text = 'Created before receipt failure\n';
  const errors = captureErrors(t);
  const first = await call(fx, 'create_project_file', { path: 'note.txt', text });
  assert.deepEqual(first, await call(fx, 'create_project_file', { path: 'note.txt', text }));
  assert.equal(await readFile(target, 'utf8'), text);
  assert.ok(errors.some(message => /receipt/i.test(message)), 'the failed done receipt must be logged');
  assert.equal((await readOwners(owners)).length, 1);
  await assert.rejects(call(fx, 'create_project_file', { path: 'note.txt', text },
    { session: randomUUID() }), error => error.code === 'EEXIST');
  assert.equal(await readFile(target, 'utf8'), text);
  if (root) process.env.MUSE_HARNESS_FILE_RECEIPTS = join(fx.root, 'receipts-writable');
  else await chmod(receipts, 0o700);
  const retried = await call(fx, 'create_project_file', { path: 'note.txt', text });
  assert.deepEqual(retried, first);
  const stored = await readReceipts(process.env.MUSE_HARNESS_FILE_RECEIPTS);
  assert.equal(stored.length, 1);
  assert.equal(stored[0].receipt.session, fx.session);
  assert.equal(stored[0].receipt.state, 'done');
});

test('create with different text on the same path keeps the original EEXIST error and does not record success', async t => {
  const fx = await fixture(t);
  const receipts = join(fx.root, 'receipts');
  useReceipts(t, receipts);
  await call(fx, 'create_project_file', { path: 'note.txt', text: 'first\n' });
  await assert.rejects(call(fx, 'create_project_file', { path: 'note.txt', text: 'second\n' }),
    error => error.code === 'EEXIST');
  assert.equal(await readFile(join(fx.workspace, 'note.txt'), 'utf8'), 'first\n');
  assert.equal((await receiptFiles(receipts)).length, 1);
});

test('edit_project_text stores a pending then done receipt and succeeds when trace append fails', async t => {
  const fx = await fixture(t);
  const receipts = join(fx.root, 'receipts');
  useReceipts(t, receipts);
  await writeFile(join(fx.workspace, 'note.txt'), 'alpha\nbeta\n');
  const original = await readFile(join(fx.workspace, 'note.txt'));
  await call(fx, 'read_project_lines', { path: 'note.txt' });
  await breakTrace(fx);
  const errors = captureErrors(t);
  const result = await call(fx, 'edit_project_text', { path: 'note.txt', oldText: 'beta', newText: 'BETA' });
  assert.equal(result.file, 'note.txt');
  assert.equal(result.before, digest(original));
  assert.equal(result.after, digest('alpha\nBETA\n'));
  assert.equal(await readFile(join(fx.workspace, 'note.txt'), 'utf8'), 'alpha\nBETA\n');
  const stored = await readReceipts(receipts);
  assert.equal(stored.length, 1);
  assert.equal(stored[0].receipt.version, 1);
  assert.equal(stored[0].receipt.kind, 'edit');
  assert.equal(stored[0].receipt.state, 'done');
  assert.equal(stored[0].receipt.before, result.before);
  assert.equal(stored[0].receipt.after, result.after);
  assert.deepEqual(stored[0].receipt.result, result);
  assert.ok(errors.some(message => /trace/i.test(message)), 'trace failure should be logged without failing the tool');
});

test('repeating the same edit returns the original result from its receipt', async t => {
  const fx = await fixture(t);
  const receipts = join(fx.root, 'receipts');
  useReceipts(t, receipts);
  await writeFile(join(fx.workspace, 'note.txt'), 'alpha\nbeta\n');
  await call(fx, 'read_project_lines', { path: 'note.txt' });
  const first = await call(fx, 'edit_project_text', { path: 'note.txt', oldText: 'beta', newText: 'BETA' });
  const bytes = await readFile(join(fx.workspace, 'note.txt'));
  const second = await call(fx, 'edit_project_text', { path: 'note.txt', oldText: 'beta', newText: 'BETA' });
  assert.deepEqual(second, first);
  assert.deepEqual(await readFile(join(fx.workspace, 'note.txt')), bytes);
  assert.equal((await receiptFiles(receipts)).length, 1);
});

test('a fresh tool instance recovers persisted create and edit results', async t => {
  const fx = await fixture(t);
  const receipts = join(fx.root, 'receipts');
  useReceipts(t, receipts);
  const fresh = () => {
    const tools = new Map();
    apply({ on() {}, tools: { register(tool) { tools.set(tool.name, tool); } }, get() {} },
      { workspace: fx.workspace, filePath: fx.workspace, editable: true, trace: fx.trace });
    return { ...fx, tools };
  };
  const created = await call(fx, 'create_project_file', { path: 'note.txt', text: 'Across restart\n' });
  assert.deepEqual(await call(fresh(), 'create_project_file', { path: 'note.txt', text: 'Across restart\n' }), created);
  await call(fx, 'read_project_lines', { path: 'note.txt' });
  const edited = await call(fx, 'edit_project_text', { path: 'note.txt', oldText: 'Across', newText: 'After' });
  assert.deepEqual(await call(fresh(), 'edit_project_text', { path: 'note.txt', oldText: 'Across', newText: 'After' }), edited);
  assert.equal(await readFile(join(fx.workspace, 'note.txt'), 'utf8'), 'After restart\n');
  assert.equal((await receiptFiles(receipts)).length, 2);
});

test('a pending edit receipt is promoted to done when the published file already matches', async t => {
  const fx = await fixture(t);
  const receipts = join(fx.root, 'receipts');
  useReceipts(t, receipts);
  await writeFile(join(fx.workspace, 'note.txt'), 'one\ntwo\n');
  await call(fx, 'read_project_lines', { path: 'note.txt' });
  const first = await call(fx, 'edit_project_text', { path: 'note.txt', oldText: 'two', newText: 'TWO' });
  const [stored] = await readReceipts(receipts);
  await writeFile(join(receipts, stored.name), JSON.stringify({ ...stored.receipt, state: 'pending' }));
  const bytes = await readFile(join(fx.workspace, 'note.txt'));
  const retried = await call(fx, 'edit_project_text', { path: 'note.txt', oldText: 'two', newText: 'TWO' });
  assert.deepEqual(retried, first);
  assert.deepEqual(await readFile(join(fx.workspace, 'note.txt')), bytes);
  const [promoted] = await readReceipts(receipts);
  assert.equal(promoted.receipt.state, 'done');
  assert.deepEqual(promoted.receipt.result, first);
});

test('a pending edit receipt before publication is safely redone after the lock clears', async t => {
  const fx = await fixture(t);
  const receipts = join(fx.root, 'receipts');
  useReceipts(t, receipts);
  const target = join(fx.workspace, 'note.txt');
  await writeFile(target, 'one\ntwo\n');
  await call(fx, 'read_project_lines', { path: 'note.txt' });
  const lock = target + '.sonetto-edit.lock';
  await writeFile(lock, '');
  await assert.rejects(call(fx, 'edit_project_text', { path: 'note.txt', oldText: 'two', newText: 'TWO' }),
    error => error.code === 'EEXIST');
  assert.equal(await readFile(target, 'utf8'), 'one\ntwo\n');
  const [pending] = await readReceipts(receipts);
  assert.equal(pending.receipt.state, 'pending');
  await rm(lock);
  const recovered = await call(fx, 'edit_project_text', { path: 'note.txt', oldText: 'two', newText: 'TWO' });
  assert.equal(await readFile(target, 'utf8'), 'one\nTWO\n');
  assert.deepEqual(recovered, pending.receipt.result);
  const [done] = await readReceipts(receipts);
  assert.equal(done.receipt.state, 'done');
  assert.deepEqual(done.receipt.result, recovered);
});

test('different oldText, newText or before never reuse another edit receipt', async t => {
  const fx = await fixture(t);
  const receipts = join(fx.root, 'receipts');
  useReceipts(t, receipts);
  const target = join(fx.workspace, 'note.txt');
  await writeFile(target, 'A B\n');
  await call(fx, 'read_project_lines', { path: 'note.txt' });
  const first = await call(fx, 'edit_project_text', { path: 'note.txt', oldText: 'A', newText: 'X' });
  await assert.rejects(call(fx, 'edit_project_text', { path: 'note.txt', oldText: 'A', newText: 'Y' }),
    /Read the lines|unique, nonempty/);
  assert.equal(await readFile(target, 'utf8'), 'X B\n');
  await call(fx, 'read_project_lines', { path: 'note.txt' });
  const second = await call(fx, 'edit_project_text', { path: 'note.txt', oldText: 'B', newText: 'Y' });
  assert.notEqual(second.after, first.after);
  assert.equal(await readFile(target, 'utf8'), 'X Y\n');
  await writeFile(target, 'A\nX Y\n');
  await call(fx, 'read_project_lines', { path: 'note.txt' });
  await assert.rejects(call(fx, 'edit_project_text', { path: 'note.txt', oldText: 'A', newText: 'X' }),
    error => error.code === 'STALE_FILE');
  assert.equal(await readFile(target, 'utf8'), 'A\nX Y\n');
  assert.equal((await receiptFiles(receipts)).length, 2);
});

test('another session cannot reuse an edit receipt', async t => {
  const fx = await fixture(t);
  const receipts = join(fx.root, 'receipts');
  useReceipts(t, receipts);
  await writeFile(join(fx.workspace, 'note.txt'), 'A\n');
  await call(fx, 'read_project_lines', { path: 'note.txt' });
  await call(fx, 'edit_project_text', { path: 'note.txt', oldText: 'A', newText: 'X' });
  await assert.rejects(call(fx, 'edit_project_text', { path: 'note.txt', oldText: 'A', newText: 'X' },
    { session: randomUUID() }), /Read the lines/);
  assert.equal(await readFile(join(fx.workspace, 'note.txt'), 'utf8'), 'X\n');
  assert.equal((await receiptFiles(receipts)).length, 1);
});

test('without receipt configuration the original create/edit behavior is kept', async t => {
  const fx = await fixture(t);
  useNoReceipts(t);
  const created = await call(fx, 'create_project_file', { path: 'note.txt', text: 'plain\n' });
  assert.equal(created.file, 'note.txt');
  await assert.rejects(call(fx, 'create_project_file', { path: 'note.txt', text: 'plain\n' }),
    error => error.code === 'EEXIST');
  await call(fx, 'read_project_lines', { path: 'note.txt' });
  const edited = await call(fx, 'edit_project_text', { path: 'note.txt', oldText: 'plain', newText: 'still plain' });
  assert.equal(edited.file, 'note.txt');
  await assert.rejects(call(fx, 'edit_project_text', { path: 'note.txt', oldText: 'plain', newText: 'still plain' }),
    /Read the lines/);
  assert.equal(await readFile(join(fx.workspace, 'note.txt'), 'utf8'), 'still plain\n');
  assert.deepEqual(await receiptFiles(join(fx.root, 'receipts')), []);
});

test('MUSE_HARNESS_EDIT_JOURNAL is the fallback receipt directory for local edit jobs', async t => {
  const fx = await fixture(t);
  const journal = join(fx.root, 'journal');
  useFallbackJournal(t, journal);
  await call(fx, 'create_project_file', { path: 'note.txt', text: 'fallback\n' });
  const receipts = await readReceipts(journal);
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].receipt.kind, 'create');
  assert.equal(receipts[0].receipt.state, 'done');
  await call(fx, 'read_project_lines', { path: 'note.txt' });
  await call(fx, 'edit_project_text', { path: 'note.txt', oldText: 'fallback', newText: 'journal' });
  assert.equal((await readReceipts(journal)).length, 2);
});
