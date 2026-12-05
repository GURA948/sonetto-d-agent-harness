import { randomUUID } from 'node:crypto';
import { readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';

export function workerSelection(value) {
  if (!value || typeof value.entry!=='string' || !isAbsolute(value.entry) || !value.entry.endsWith('.mjs') ||
      (value.generation!==undefined && (typeof value.generation!=='string' ||
        !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value.generation))))
    throw Error('A worker selection needs an absolute .mjs entry and an optional maintenance UUID.');
  return {entry:value.entry,generation:value.generation};
}

export function sameWorkerSelection(a,b) {
  return a.entry===b.entry && a.generation===b.generation;
}

export async function readWorkerSelection(path) {
  return workerSelection(JSON.parse(await readFile(path,'utf8')));
}

export async function writeWorkerSelection(path,selection) {
  const temporary=path+'.'+randomUUID()+'.tmp';
  await writeFile(temporary,JSON.stringify(selection)+'\n',{flag:'wx',mode:0o600});
  try { await rename(temporary,path); }
  finally { await unlink(temporary).catch(error=>{ if(error.code!=='ENOENT') throw error; }); }
}
