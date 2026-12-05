import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, realpath, rename, rmdir, stat, writeFile } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { applyProjectChanges, captureProject } from './project-sync.mjs';

const run = promisify(execFile);
const [action, projectsRoot, projectKey, snapshotDirectory] = process.argv.slice(2);
if (!isAbsolute(projectsRoot ?? '') || !/^[a-f0-9]{32}$/.test(projectKey ?? '') || !snapshotDirectory)
  throw Error('Expected a projects root, project key and snapshot directory.');
const root = await realpath(projectsRoot);
const project = join(root, projectKey);
const workspace = join(project, 'workspace');
if (action === 'prepare') {
  const incoming = JSON.parse(await readFile(resolve(snapshotDirectory, 'manifest.json'), 'utf8'));
  const baseline = JSON.stringify(incoming);
  const baselinePath = join(project,'baseline.json');
  const existing = await stat(workspace).catch(error=>{if(error.code==='ENOENT') return false;throw error;});
  if (existing) {
    if (await readFile(baselinePath,'utf8') !== baseline)
      throw Error('The project already has a different baseline.');
    console.log(JSON.stringify({workspace,files:Object.keys(incoming.files).length,existing:true}));
    process.exit(0);
  }
  // Build the new copy separately so an interrupted transfer can be retried.
  const staging = join(root, '.stage-' + projectKey + '-' + randomUUID());
  const stagedWorkspace = join(staging, 'workspace');
  await mkdir(staging);
  await mkdir(stagedWorkspace);
  const result = await applyProjectChanges(stagedWorkspace, {version:1, files:{}}, incoming, resolve(snapshotDirectory, 'objects'));
  if (result.conflicts.length || result.deletions.length) throw Error('Initial project copy could not be applied.');
  await run('git', ['init','-q',stagedWorkspace]);
  await run('git', ['-C',stagedWorkspace,'add','--all','--force']);
  await mkdir(project).catch(error=>{if(error.code!=='EEXIST') throw error;});
  await writeFile(baselinePath,baseline,{flag:'wx'}).catch(async error=>{
    if(error.code!=='EEXIST' || await readFile(baselinePath,'utf8')!==baseline) throw error;
  });
  if (!await stat(workspace).catch(error=>{if(error.code==='ENOENT') return false;throw error;}))
    await rename(stagedWorkspace, workspace);
  else
    throw Error('The project already exists. Reuse its existing binding.');
  await rmdir(staging);
  console.log(JSON.stringify({workspace,files:result.applied.length}));
} else if (action === 'capture') {
  await mkdir(snapshotDirectory, { recursive:true });
  const manifest = await captureProject(workspace, snapshotDirectory);
  await writeFile(resolve(snapshotDirectory, 'manifest.json'),JSON.stringify(manifest),{flag:'wx'});
  console.log(JSON.stringify({workspace,files:Object.keys(manifest.files).length}));
} else {
  throw Error('Use prepare or capture.');
}
