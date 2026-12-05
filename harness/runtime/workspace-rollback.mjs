import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { appendFile, copyFile, link, lstat, mkdir, open, readFile, readdir, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { captureProject } from '../workbench/project-sync.mjs';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const git = promisify(execFile);
const absent = error => { if (error.code === 'ENOENT') return undefined; throw error; };
const records = directory => join(directory,'edits.jsonl');
const identity = bytes => bytes===undefined ? null : digest(bytes);

export async function prepareUndo(directory, file, before, after) {
  const objects = join(directory,'objects');
  await mkdir(objects,{recursive:true,mode:0o700});
  const change = {file,before:before===null ? null : digest(before),after:digest(after)};
  for (const [hash,bytes] of [[change.before,before],[change.after,after]]) {
    if (hash===null) continue;
    await writeFile(join(objects,hash),bytes,{flag:'wx',mode:0o600}).catch(error => {
      if (error.code !== 'EEXIST') throw error;
    });
  }
  return () => appendFile(records(directory),JSON.stringify(change)+'\n',{mode:0o600});
}

export async function hasRecordedEdits(directory) {
  return !!await stat(records(directory)).then(info=>info.size,absent);
}

export async function recordWorkspaceDelta(directory, workspace, before, staging, sequence) {
  const afterPath=join(staging,'undo-after');
  const after = await captureProject(workspace,afterPath);
  const names = new Set([...Object.keys(before.files),...Object.keys(after.files)]);
  const changes = [...names].filter(name=>before.files[name]!==after.files[name]).map(name=>({
    file:resolve(workspace,name),before:before.files[name]??null,after:after.files[name]??null,
  }));
  if (!changes.length) return 'clean';
  const objects=join(directory,'objects');
  await mkdir(objects,{recursive:true,mode:0o700});
  for (const change of changes) for (const [hash,from] of [[change.before,join(staging,'undo-before')],[change.after,afterPath]]) {
    if (hash) await copyFile(join(from,'objects',hash),join(objects,hash),constants.COPYFILE_EXCL).catch(error=>{
      if (error.code!=='EEXIST') throw error;
    });
  }
  const filename = join(directory,'segment-'+sequence+'.json');
  const temporary = filename+'.tmp';
  await writeFile(temporary,JSON.stringify(changes),{mode:0o600});
  await rename(temporary,filename);
  return 'recorded';
}

async function readRollbackFiles(directory, workspace) {
  const raw = await readFile(records(directory),'utf8').catch(absent);
  const segments = (await readdir(directory)).filter(name=>/^segment-\d+\.json$/.test(name))
    .sort((a,b)=>Number(a.slice(8,-5))-Number(b.slice(8,-5)));
  const changes = raw ? raw.trimEnd().split('\n').map(line=>JSON.parse(line)) : [];
  for (const segment of segments) changes.push(...JSON.parse(await readFile(join(directory,segment),'utf8')));
  if (!changes.length) throw Error('The saved rollback journal is missing its file changes.');
  const rootIsDirectory = (await stat(workspace)).isDirectory();
  const fileChanges = new Map();
  for (const change of changes) {
    const path = relative(workspace,change.file);
    if (rootIsDirectory ? !path || isAbsolute(path) || path === '..' || path.startsWith('..'+sep) : change.file !== workspace)
      throw Error('Rollback edit does not belong to the assigned workspace.');
    const edits = fileChanges.get(change.file) ?? [];
    edits.push(change);
    fileChanges.set(change.file,edits);
  }
  return { rootIsDirectory, fileChanges };
}

export async function rollbackWorkspace(directory, workspace, scratch) {
  const resultPath = join(directory,'restored.json');
  const previous = await readFile(resultPath,'utf8').then(JSON.parse,absent);
  if (previous) return previous;
  const { rootIsDirectory, fileChanges } = await readRollbackFiles(directory, workspace);
  const objects = join(directory,'objects');
  const applied = join(directory,'applied');
  await mkdir(applied,{recursive:true,mode:0o700});
  const restored = [], unchanged = [], conflicts = [];
  for (const [file,edits] of fileChanges) {
    const label = rootIsDirectory ? relative(workspace,file) : basename(file);
    const appliedPath = join(applied,digest(file));
    if (await stat(appliedPath).catch(absent)) { unchanged.push(label); continue; }
    const parent = dirname(file);
    const actualParent = await realpath(parent).catch(absent);
    const metadata = await lstat(file).catch(absent);
    if (actualParent !== parent || (metadata && !metadata.isFile())) { conflicts.push(label); continue; }
    const lockPath = file+'.sonetto-edit.lock';
    const lock = await open(lockPath,'wx',0o600).catch(error=>{if(error.code==='EEXIST')return undefined;throw error;});
    if (!lock) { conflicts.push(label); continue; }
    let moved = false;
    try {
      const original = await readFile(file).catch(absent);
      const currentHash = async () => {
        const latest = await lstat(file).catch(absent);
        return latest && !latest.isFile() ? 'non-file' : identity(await readFile(file).catch(absent));
      };
      const originalHash = identity(original);
      let restoredBytes = original;
      let conflict = false;
      for (const {before,after} of edits.reverse()) {
        const current = identity(restoredBytes);
        if (current === before) continue;
        const version = id => {
          if (typeof id!=='string' || !/^[0-9a-f]{64}$/.test(id)) throw Error('Invalid recorded file version.');
          return resolve(objects,id);
        };
        const baselinePath = before===null ? undefined : version(before);
        const saved = baselinePath && await readFile(baselinePath);
        if (identity(saved) !== before) throw Error('Saved original file content was changed.');
        if (current === after) {
          restoredBytes = saved;
          continue;
        }
        if (!restoredBytes || !baselinePath || after===null) { conflict=true; break; }
        const editedPath = version(after);
        if (digest(await readFile(editedPath)) !== after) throw Error('Saved edited file content was changed.');
        const workingPath = join(scratch,'undo-current');
        await writeFile(workingPath,restoredBytes,{mode:0o600});
        try {
          const {stdout} = await git('git',['merge-file','-p','--',workingPath,editedPath,baselinePath],
            {encoding:'buffer',maxBuffer:8*1024*1024,windowsHide:true});
          restoredBytes = stdout;
        } catch (error) {
          if (typeof error.code !== 'number') throw error;
          conflict = true;
          break;
        }
      }
      if (conflict || await currentHash()!==originalHash) { conflicts.push(label); continue; }
      if (identity(restoredBytes)===originalHash) {
        await writeFile(appliedPath,'',{flag:'wx',mode:0o600});
        unchanged.push(label);
        continue;
      }
      if (restoredBytes) await lock.writeFile(restoredBytes);
      if (restoredBytes && metadata) await lock.chmod(metadata.mode & 0o777);
      await lock.close();
      if (await currentHash()!==originalHash) { conflicts.push(label); continue; }
      if (!restoredBytes) await unlink(file);
      else if (!metadata) {
        const created=await link(lockPath,file).then(()=>true,error=>{if(error.code==='EEXIST')return false;throw error;});
        if (!created) { conflicts.push(label); continue; }
      } else {
        await rename(lockPath,file);
        moved = true;
      }
      await writeFile(appliedPath,'',{flag:'wx',mode:0o600});
      restored.push(label);
    } finally {
      await lock.close();
      if (!moved) await unlink(lockPath);
    }
  }
  const result = {restored,unchanged,conflicts};
  if (!conflicts.length) await writeFile(resultPath,JSON.stringify(result),{flag:'wx',mode:0o600});
  return result;
}

const hashPattern = /^[0-9a-f]{64}$/;
const relativeLabel = (workspace,file,directory) => (directory ? relative(workspace,file) : basename(file)).split(sep).join('/');

async function currentFile(file) {
  const parent = dirname(file);
  if (await realpath(parent).catch(absent)!==parent) throw Error('File parent changed.');
  const info = await lstat(file).catch(absent);
  if (!info) return {hash:null,mode:null};
  if (!info.isFile() || info.nlink!==1 || info.size>2*1024*1024) throw Error('Unsupported target file.');
  const bytes = await readFile(file);
  const latest = await lstat(file);
  if (latest.ino!==info.ino || latest.dev!==info.dev || latest.mtimeMs!==info.mtimeMs ||
      latest.size!==info.size || latest.mode!==info.mode || latest.nlink!==1 || await realpath(file)!==file)
    throw Error('File changed while reading.');
  return {hash:digest(bytes),mode:info.mode&0o777};
}

const equalState = (a,b) => a.hash===b.hash && a.mode===b.mode;
const unsupportedSummary = (target, reason) => ({
  path:target.path,operationCount:target.writeCount,toolNames:target.toolNames,reason,
});

async function readVersion(directory, hash) {
  if (hash===null) return;
  if (typeof hash!=='string' || !hashPattern.test(hash)) throw Error('Invalid journal version.');
  const file = join(directory,'objects',hash);
  const info = await lstat(file);
  if (!info.isFile() || info.nlink!==1 || info.size>2*1024*1024) throw Error('Invalid journal object.');
  const bytes = await readFile(file);
  if (digest(bytes)!==hash) throw Error('Journal object changed.');
  return bytes;
}

async function fileRewindPlan(directory, workspace, targets) {
  const preview = {canApply:false, safeFiles:[], unsafeFiles:[], ignoredFiles:[]};
  const files = [];
  let recorded;
  try {
    if (await stat(join(directory,'restored.json')).catch(absent)) throw Error('Already restored.');
    recorded = await readRollbackFiles(directory,workspace);
  } catch {
    preview.unsafeFiles = targets.map(target => unsupportedSummary(target,'checkpoint_unreadable'));
    return {preview,files};
  }
  const byPath = new Map([...recorded.fileChanges].map(([file,edits])=>[
    relativeLabel(workspace,file,recorded.rootIsDirectory),{file,edits},
  ]));
  const checked = new Set();
  for (const target of targets) {
    const entry = byPath.get(target.path);
    checked.add(target.path);
    if (!entry || entry.edits.length!==target.writeCount) {
      preview.unsafeFiles.push(unsupportedSummary(target,'checkpoint_missing'));
      continue;
    }
    const {file,edits} = entry;
    const before = edits[0].before, after = edits.at(-1).after;
    if (edits.some(({before,after},index) =>
      (before!==null && !hashPattern.test(before)) || (after!==null && !hashPattern.test(after)) ||
      (index>0 && before!==edits[index-1].after))) {
      preview.unsafeFiles.push(unsupportedSummary(target,'unsupported_checkpoint'));
      continue;
    }
    let current;
    try {
      await readVersion(directory,before);
      await readVersion(directory,after);
    } catch {
      preview.unsafeFiles.push(unsupportedSummary(target,'checkpoint_unreadable'));
      continue;
    }
    try { current = await currentFile(file); }
    catch {
      preview.unsafeFiles.push(unsupportedSummary(target,'file_read_failed'));
      continue;
    }
    if (current.hash!==before && current.hash!==after) {
      preview.unsafeFiles.push(unsupportedSummary(target,'external_modified'));
      continue;
    }
    preview.safeFiles.push({path:target.path,operationCount:target.writeCount,toolNames:target.toolNames,
      action:before===null ? 'delete' : 'restore'});
    files.push({file,path:target.path,edits,current,desired:{hash:before,mode:before===null ? null : current.mode??0o600}});
  }
  for (const [path,entry] of byPath) if (!checked.has(path))
    preview.unsafeFiles.push(unsupportedSummary({path,writeCount:entry.edits.length,toolNames:[]},'unsupported_checkpoint'));
  preview.canApply = files.length>0 && preview.unsafeFiles.length===0;
  const fingerprint = preview.canApply
    ? digest(JSON.stringify(files.map(({path,edits,current,desired})=>[path,edits,current,desired]))) : undefined;
  return {preview,files,fingerprint};
}

export async function previewWorkspaceFileRewind(directory, workspace, targets) {
  const {preview,fingerprint} = await fileRewindPlan(directory,workspace,targets);
  return {preview,fingerprint};
}

async function writeFileState(directory, file, expected, desired) {
  if (!equalState(await currentFile(file),expected)) throw Error('File changed after the preview.');
  if (equalState(expected,desired)) return;
  if (desired.hash===null) { await unlink(file); return; }
  const temporary = file+'.sonetto-rewind-'+randomUUID();
  const handle = await open(temporary,'wx',0o600);
  try {
    await handle.writeFile(await readVersion(directory,desired.hash));
    await handle.chmod(desired.mode);
    await handle.close();
    if (!equalState(await currentFile(file),expected)) throw Error('File changed after the preview.');
    if (expected.hash===null) await link(temporary,file);
    else await rename(temporary,file);
  } finally {
    await handle.close();
    await unlink(temporary).catch(absent);
  }
}

export async function applyWorkspaceFileRewind(directory, workspace, targets, fingerprint) {
  const original = await fileRewindPlan(directory,workspace,targets);
  const conflict = preview => ({preview,applied:false,response:'文件与确认时的预览不再一致，请重新预览。'});
  if (!original.preview.canApply || original.fingerprint!==fingerprint) return conflict(original.preview);
  const locks = [];
  const changed = [];
  try {
    for (const file of original.files) {
      const path = file.file+'.sonetto-edit.lock';
      if (await realpath(dirname(path))!==dirname(path)) throw Error('File parent changed.');
      await (await open(path,'wx',0o600)).close();
      locks.push(path);
    }
    const confirmed = await fileRewindPlan(directory,workspace,targets);
    if (!confirmed.preview.canApply || confirmed.fingerprint!==fingerprint) return conflict(confirmed.preview);
    for (const file of confirmed.files) if (!equalState(file.current,file.desired)) {
      changed.push(file);
      await writeFileState(directory,file.file,file.current,file.desired);
    }
    const restored=changed.map(({path})=>path);
    const unchanged=confirmed.files.filter(file=>equalState(file.current,file.desired)).map(({path})=>path);
    const marker=join(directory,'restored-'+randomUUID()+'.tmp');
    try {
      await writeFile(marker,JSON.stringify({restored,unchanged,conflicts:[]}),{flag:'wx',mode:0o600});
      await link(marker,join(directory,'restored.json'));
    } finally { await unlink(marker).catch(()=>{}); }
    return {preview:confirmed.preview,applied:true,response:'文件撤销已完成。'};
  } catch {
    const remaining=[];
    for (const file of changed.reverse()) {
      try {
        if (!equalState(await currentFile(file.file),file.current))
          await writeFileState(directory,file.file,file.desired,file.current);
      }
      catch { remaining.push(file.path); }
    }
    return {preview:original.preview,applied:false,unresolved:remaining.length>0,response:remaining.length
      ? '撤销未完成，以下文件需要人工核对：'+remaining.join('、').slice(0,1800)
      : '撤销未能完成，已恢复本次写入前的文件状态。'};
  } finally {
    for (const path of locks) await unlink(path).catch(absent);
  }
}
