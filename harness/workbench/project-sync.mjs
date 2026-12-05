import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { link, mkdir, open, readFile, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';

const git = promisify(execFile);
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

async function projectPath(root, name, allowMissing = false) {
  if (typeof name !== 'string' || !name || isAbsolute(name) || name.includes('\0'))
    throw Error('Expected a relative project path.');
  const target = resolve(root, name);
  const local = relative(root, target);
  if (!local || local === '..' || local.startsWith('..' + sep) || isAbsolute(local))
    throw Error('Project path escapes the workspace.');
  const existing = await realpath(target).catch(error => {
    if (allowMissing && error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (existing) {
    const resolved = relative(root, existing);
    if (!resolved || resolved === '..' || resolved.startsWith('..' + sep) || isAbsolute(resolved))
      throw Error('Project path resolves outside the workspace.');
  }
  return target;
}

/**
 * Capture Git-tracked and non-ignored untracked files, including unsaved-to-Git
 * edits. Objects are content addressed so each side can compare a common base.
 */
export async function captureProject(workspace, destination) {
  const root = await realpath(workspace);
  const objects = resolve(destination, 'objects');
  await mkdir(objects, { recursive: true });
  const { stdout } = await git('git', ['-C', root, 'ls-files', '--cached', '--others', '--exclude-standard', '-z'],
    { encoding: 'buffer', maxBuffer: 32 * 1024 * 1024 });
  const names = [...new Set(stdout.toString('utf8').split('\0').filter(Boolean))].sort();
  const files = Object.create(null);
  for (const name of names) {
    const target = await projectPath(root, name, true);
    let metadata;
    try { metadata = await stat(target); }
    catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    if (!metadata.isFile()) continue;
    const bytes = await readFile(target);
    const hash = digest(bytes);
    await writeFile(resolve(objects, hash), bytes, { flag: 'wx' }).catch(error => {
      if (error.code !== 'EEXIST') throw error;
    });
    files[name.replaceAll('\\', '/')] = hash;
  }
  return { version: 1, files };
}

/**
 * Apply changed files only if the destination is still at the common base.
 * Deletions and divergent changes are returned for explicit reconciliation.
 */
export async function applyProjectChanges(workspace, base, incoming, objectDirectory) {
  const root = await realpath(workspace);
  if (base.version !== 1 || incoming.version !== 1 || !base.files || !incoming.files)
    throw Error('Invalid project snapshot.');
  const applied = [], conflicts = [], deletions = [];
  const names = new Set([...Object.keys(base.files), ...Object.keys(incoming.files)]);
  for (const name of [...names].sort()) {
    const before = base.files[name], after = incoming.files[name];
    if (before === after) continue;
    if (!after) { deletions.push(name); continue; }
    if (!/^[0-9a-f]{64}$/.test(after) || (before && !/^[0-9a-f]{64}$/.test(before)))
      throw Error('Invalid project object hash.');
    const bytes = await readFile(resolve(objectDirectory, after));
    if (digest(bytes) !== after) throw Error('Project object has an invalid hash.');
    const target = await projectPath(root, name, true);
    let existing;
    try { existing = await readFile(target); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    const current = existing === undefined ? undefined : digest(existing);
    if (current === after) { applied.push(name); continue; }
    if (current !== before) { conflicts.push(name); continue; }
    const parent = dirname(target);
    await mkdir(parent, { recursive: true });
    const actualParent = await realpath(parent);
    const parentRelative = relative(root, actualParent);
    if (parentRelative === '..' || parentRelative.startsWith('..' + sep) || isAbsolute(parentRelative))
      throw Error('Project parent resolves outside the workspace.');
    const temporary = resolve(parent, '.sonetto-sync-' + randomUUID());
    const handle = await open(temporary, 'wx');
    try {
      if (existing !== undefined) await handle.chmod((await stat(target)).mode & 0o777);
      await handle.writeFile(bytes);
      await handle.close();
      let latest;
      try { latest = await readFile(target); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      if ((latest === undefined ? undefined : digest(latest)) !== before) {
        conflicts.push(name);
        continue;
      }
      if (before === undefined) {
        // Linking the prepared file creates the destination atomically.
        const created = await link(temporary, target).then(() => true, error => {
          if (error.code === 'EEXIST') return false;
          throw error;
        });
        if (!created) { conflicts.push(name); continue; }
      } else {
        await rename(temporary, target);
      }
      applied.push(name);
    } finally {
      await handle.close().catch(() => {});
      await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; });
    }
  }
  return { applied, conflicts, deletions };
}
