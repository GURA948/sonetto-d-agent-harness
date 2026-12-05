import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { applyProjectChanges, captureProject } from './project-sync.mjs';

const [action, workspace, ...args] = process.argv.slice(2);
if (action === 'capture' && workspace && args.length === 1) {
  const destination = resolve(args[0]);
  await mkdir(destination, { recursive: true });
  const snapshot = await captureProject(workspace, destination);
  await writeFile(resolve(destination, 'manifest.json'), JSON.stringify(snapshot), { flag: 'wx' });
  console.log(JSON.stringify({ files: Object.keys(snapshot.files).length, manifest: resolve(destination, 'manifest.json') }));
} else if (action === 'apply' && workspace && args.length === 3) {
  const [basePath, incomingPath, objects] = args;
  const base = JSON.parse(await readFile(basePath, 'utf8'));
  const incoming = JSON.parse(await readFile(incomingPath, 'utf8'));
  const result = await applyProjectChanges(workspace, base, incoming, objects);
  console.log(JSON.stringify(result));
  if (result.conflicts.length || result.deletions.length) process.exitCode = 2;
} else {
  throw Error('Use capture <workspace> <snapshot-directory> or apply <workspace> <base-manifest> <incoming-manifest> <objects-directory>.');
}
