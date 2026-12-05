import { spawn } from 'node:child_process';
import { prepareManagedRoot, runManagedProjectWorkers } from './managed-project-workers.mjs';

// Each lane has its own worker lease. The coordinator serializes work in any one chat.
export async function runAssistantWorkers(script, args) {
  const configured = process.env.MUSE_HARNESS_MANAGED_WORKSPACES;
  const root = configured && await prepareManagedRoot(configured).catch(error => {
    console.error('Managed workspace enrollment unavailable:',error.message);
    return '';
  });
  const workers = Array.from({ length: 2 }, () => spawn(process.execPath, [script, ...args], {
    stdio: ['ignore','inherit','inherit','ipc'],
    windowsHide: true,
    env: { ...process.env, MUSE_HARNESS_ASSISTANT_WORKER: '1', MUSE_HARNESS_MANAGED_WORKSPACES:root || '' },
  }));
  const managed = new Set();
  const controller = new AbortController();
  const provision = root && runManagedProjectWorkers(script,args[0],root,controller.signal,managed).catch(error=>console.error(error.message));
  let stopped = false, force;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    controller.abort();
    for (const worker of [...workers,...managed]) {
      if (worker.connected) worker.disconnect();
    }
    force = setTimeout(() => {
      for (const worker of [...workers,...managed]) {
        if (worker.exitCode===null && worker.signalCode===null) worker.kill();
      }
    },12000);
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  process.once('disconnect',stop);
  const exits = workers.map(worker => new Promise(resolve => {
    worker.once('error', () => resolve(1));
    worker.once('close', code => resolve(code ?? 1));
  }));
  const first = await Promise.race(exits);
  const requested = stopped;
  stop();
  await Promise.all(exits);
  await provision;
  await Promise.all([...managed].map(worker => new Promise(resolve => {
    if (worker.exitCode!==null || worker.signalCode!==null) resolve();
    else worker.once('close',resolve);
  })));
  clearTimeout(force);
  process.off('SIGTERM', stop);
  process.off('SIGINT', stop);
  process.off('disconnect',stop);
  return requested ? 0 : first || 1;
}
