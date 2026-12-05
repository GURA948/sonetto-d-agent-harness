import { spawn } from 'node:child_process';
import { access, mkdir, realpath } from 'node:fs/promises';
import { constants } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

async function projectWorkspace(root, id) {
  if (typeof id!=='string' || !uuid.test(id)) throw Error('The coordinator returned an invalid managed workspace ID.');
  const directory=join(root,id);
  await mkdir(directory,{recursive:true,mode:0o700});
  const physical=await realpath(directory);
  if (physical!==directory) throw Error('A managed project must use its own directory under the authorized workspace root.');
  return physical;
}

export async function prepareManagedRoot(root) {
  if (!isAbsolute(root)) throw Error('Use an absolute MUSE_HARNESS_MANAGED_WORKSPACES.');
  const stateRoot=process.env.MUSE_HARNESS_SESSION_ROOT;
  if (!stateRoot || !isAbsolute(stateRoot)) throw Error('Managed projects require a persistent MUSE_HARNESS_SESSION_ROOT.');
  await mkdir(root,{recursive:true,mode:0o700});
  const physical=await realpath(root);
  await access(physical,constants.W_OK);
  return physical;
}

export async function runManagedProjectWorkers(script, assistant, physical, signal, children) {
  const origin=new URL(process.env.MUSE_HARNESS_CHAT_URL);
  if (origin.protocol!=='https:' && !(origin.protocol==='http:' && ['localhost','127.0.0.1','[::1]'].includes(origin.hostname)))
    throw Error('Use HTTPS or a local tunnel for managed projects.');
  const token=process.env.MUSE_HARNESS_WORKER_TOKEN;
  const active=new Map();
  while (!signal.aborted) {
    try {
      const response=await fetch(new URL('/v1/harness/'+assistant+'/managed-projects',origin),{
        method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:'{}',
        redirect:'error',signal:AbortSignal.any([signal,AbortSignal.timeout(8000)]),
      });
      if (response.status===404) return; // An earlier coordinator does not offer on-demand workspaces.
      if (!response.ok) throw Error('Managed project list returned HTTP '+response.status);
      const { projects }=await response.json();
      for (const { project, workspaceId } of projects) {
        if (active.has(project) || active.size>=4 || signal.aborted) continue;
        try {
          const workspace=await projectWorkspace(physical,workspaceId);
          if (signal.aborted) break;
          const child=spawn(process.execPath,[script,assistant,workspace,'--edit','--once'],{
            stdio:['ignore','inherit','inherit','ipc'],windowsHide:true,
            env:{...process.env,MUSE_HARNESS_PROJECT:project,MUSE_HARNESS_ASSISTANT_WORKER:'1',MUSE_HARNESS_MANAGED_ONCE:'1'},
          });
          const finished=()=>{ active.delete(project); children.delete(child); };
          active.set(project,child);
          children.add(child);
          child.once('error',finished);
          child.once('close',finished);
        } catch (error) {
          console.error(error.message);
        }
      }
    } catch (error) {
      if (!signal.aborted) console.error(error.message);
    }
    await delay(1500,undefined,{signal}).catch(error=>{ if (error.name!=='AbortError') throw error; });
  }
}
