import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { applyProjectChanges, captureProject } from '../workbench/project-sync.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const manifestId = ({ files }) => hash(JSON.stringify(Object.entries(files).sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0)));
const limit = 3 * 1024 * 1024;

export async function portableBaseline(workspace, staging, path) {
  try { return JSON.parse(await readFile(path,'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const base = await captureProject(workspace,join(staging,'baseline'));
  await writeFile(path,JSON.stringify(base),{flag:'wx',mode:0o600});
  return base;
}

export async function exportCheckpoint(workspace, staging, base) {
  const destination = join(staging,'outgoing');
  const incoming = await captureProject(workspace,destination);
  if (Object.keys(base.files).some(name => !Object.hasOwn(incoming.files,name))) return;
  const files = [];
  let bytes = 0;
  for (const [name,after] of Object.entries(incoming.files)) {
    const before = Object.hasOwn(base.files,name) ? base.files[name] : null;
    if (before === after) continue;
    const blob = await readFile(join(destination,'objects',after));
    bytes += blob.length;
    if (bytes > limit || files.length >= 256) return;
    files.push({name,before,after,content:blob.toString('base64')});
  }
  return {base:manifestId(base),result:manifestId(incoming),files};
}

/** Return false before any file changes if the paired Git checkout has diverged. */
export async function importCheckpoint(workspace, staging, {base,result,files}) {
  const fresh = await captureProject(workspace,join(staging,'current'));
  const identity = manifestId(fresh);
  if (identity === result) return true;
  if (identity !== base) return false;
  const objects = join(staging,'received');
  await mkdir(objects);
  const next = {version:1,files:Object.assign(Object.create(null),fresh.files)};
  for (const {name,before,after,content} of files) {
    if (!name || /[\\:\0]|(^|\/)(?:\.|\.\.|\.git)(?:\/|$)/i.test(name) || name.startsWith('/') ||
        (next.files[name] ?? null) !== before || !/^[0-9a-f]{64}$/.test(after)) throw Error('Invalid portable project change.');
    const blob = Buffer.from(content,'base64');
    if (hash(blob) !== after) throw Error('Portable project object does not match its saved content.');
    await writeFile(join(objects,after),blob,{mode:0o600});
    next.files[name] = after;
  }
  if (manifestId(next) !== result) throw Error('Checkpoint does not match the resulting project tree.');
  const synced = await applyProjectChanges(workspace,fresh,next,objects);
  if (synced.conflicts.length || synced.deletions.length) throw Error('The project changed while applying its checkpoint.');
  return true;
}
