import { createHash } from 'node:crypto';
import { lstat, readFile, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

const id=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const digest=/^[a-f0-9]{64}$/;
const hash=value=>createHash('sha256').update(value).digest('hex');
const invalid=()=>Error('The registered worktree directory could not be verified.');

export function managedWorktreeWorker(raw) {
  if (raw===undefined) return;
  const value=JSON.parse(raw);
  const keys=['version','executionScopeId','proof','directoryKey','worktreeRoot','repositoryDigest'];
  if (!value || Object.keys(value).length!==keys.length || keys.some(key=>!Object.hasOwn(value,key)) ||
      value.version!==1 || !id.test(value.executionScopeId) || typeof value.proof!=='string' ||
      !/^[A-Za-z0-9_-]{43}$/.test(value.proof) || Buffer.from(value.proof,'base64url').toString('base64url')!==value.proof ||
      !digest.test(value.directoryKey) || !digest.test(value.repositoryDigest) ||
      typeof value.worktreeRoot!=='string' || !isAbsolute(value.worktreeRoot)) throw invalid();
  return value;
}
async function gitMarker(path) {
  const entry=await lstat(path);
  if (!entry.isFile() || entry.nlink!==1 || entry.size<1 || entry.size>4096) throw invalid();
  return (await readFile(path,'utf8')).trim();
}
export async function verifyManagedWorktree(workspace,setting) {
  const [actual,top]=await Promise.all([realpath(workspace),realpath(setting.worktreeRoot)]);
  const entry=await stat(actual,{bigint:true});
  const local=relative(top,actual);
  if (actual!==workspace || top!==setting.worktreeRoot || !entry.isDirectory() || !entry.ino ||
    local==='..' || local.startsWith('..'+sep) || isAbsolute(local) ||
    hash(JSON.stringify([actual.toLowerCase(),String(entry.dev),String(entry.ino)]))!==setting.directoryKey) throw invalid();
  const dot=join(top,'.git');
  const pointer=await gitMarker(dot);
  if (!pointer.startsWith('gitdir: ')) throw invalid();
  const gitdir=await realpath(resolve(top,pointer.slice(8)));
  const backlink=await realpath(resolve(gitdir,await gitMarker(join(gitdir,'gitdir'))));
  const common=await realpath(resolve(gitdir,await gitMarker(join(gitdir,'commondir'))));
  if (backlink!==dot || gitdir===common || hash(common.toLowerCase())!==setting.repositoryDigest) throw invalid();
}
