import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { realpath, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { promisify } from 'node:util';

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const copyDigest = (root, project, field, value) => createHash('sha256')
  .update(JSON.stringify(['sonetto-worker-copy-v1',root,project,field,value])).digest('hex');

export async function createCopyPublisher(path, {workspace,project,affinity,generation}, machineGuid) {
  if (!isAbsolute(path) || !uuid.test(machineGuid)) throw Error('worker_copy_unavailable');
  const parent=await realpath(dirname(path));
  const fromWorkspace=relative(workspace,parent);
  if (!fromWorkspace || (!isAbsolute(fromWorkspace) && fromWorkspace!=='..' && !fromWorkspace.startsWith('..'+sep)))
    throw Error('worker_copy_unavailable');
  const target=join(parent,basename(path));
  let context, saved;
  const request=()=>context ? {version:1,rootSessionId:context.rootSessionId,
    machineDigest:copyDigest(context.rootSessionId,project,'machine',machineGuid),
    workspaceDigest:copyDigest(context.rootSessionId,project,'workspace',workspace)} : {version:1};
  return {
    request,
    async observe(result) {
      const offered=result.workerCopyContext;
      if (offered?.version===1 && offered.project===project && uuid.test(offered.rootSessionId)) context=offered;
      const value=result.workerCopyDescriptor;
      if (!context || !value || typeof value.enrollmentId!=='string' || !uuid.test(value.enrollmentId)) return;
      const current=request();
      const expected={version:1,enrollmentId:value.enrollmentId,rootSessionId:context.rootSessionId,project,
        executor:'Vertin',workspaceAffinity:affinity,machineDigest:current.machineDigest,workspaceDigest:current.workspaceDigest,
        generation:generation??null};
      if (Object.keys(expected).some(key=>value[key]!==expected[key])) return;
      const contents=JSON.stringify(expected)+'\n';
      if (saved===contents) return;
      const temporary=join(parent,'.'+randomUUID()+'.worker-copy');
      try {
        await writeFile(temporary,contents,{flag:'wx',mode:0o600});
        await rename(temporary,target);
        saved=contents;
      } finally { await rm(temporary,{force:true}); }
    },
  };
}

export async function windowsWorkerCopy(path, scope) {
  if (process.platform!=='win32' || !path || !scope.affinity) return;
  const systemRoot=process.env.SystemRoot || 'C:\\Windows';
  if (!isAbsolute(systemRoot)) return;
  const {stdout}=await promisify(execFile)(join(systemRoot,'System32','reg.exe'),
    ['query','HKLM\\SOFTWARE\\Microsoft\\Cryptography','/v','MachineGuid','/reg:64'],{windowsHide:true,timeout:3000,maxBuffer:8192});
  const guid=/^\s*MachineGuid\s+REG_SZ\s+([0-9a-f-]{36})\s*$/im.exec(stdout)?.[1]?.toLowerCase();
  return createCopyPublisher(path,scope,guid ?? '');
}
