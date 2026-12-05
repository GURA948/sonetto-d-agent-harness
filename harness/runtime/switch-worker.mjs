import { spawnSync } from 'node:child_process';
import { mkdir, readFile } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { readWorkerSelection, sameWorkerSelection, workerSelection, writeWorkerSelection } from './worker-selection.mjs';

const [planFile, ...extra] = process.argv.slice(2);
const { MUSE_HARNESS_CHAT_URL: url, MUSE_HARNESS_MAINTENANCE_TOKEN: token, ...serviceEnv } = process.env;
if (!planFile || extra.length || !url || !token)
  throw Error('Use switch-worker.mjs <plan.json> with the project service URL and maintenance token.');
const origin = new URL(url);
if (origin.protocol !== 'https:' && !(origin.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname)))
  throw Error('Use HTTPS or a loopback connection for the project service.');

const { assistant, id, previous, candidate, selectionFile, workerLocks, retest, timeoutMs = 300_000 } = JSON.parse(await readFile(planFile, 'utf8'));
const windows=process.platform==='win32';
const serviceName = /^[a-zA-Z0-9][a-zA-Z0-9_.@-]*\.service$/;
const unitList = value => Array.isArray(value) && value.length > 0 && value.every(unit => typeof unit === 'string' && serviceName.test(unit));
if (!['Sonetto', 'Vertin'].includes(assistant) || typeof id !== 'string' ||
    !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id) ||
    !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0)
  throw Error('The plan needs an assistant, a maintenance UUID and a positive timeout.');
let oldSelection,newSelection;
if (windows) {
  if (assistant!=='Vertin' || typeof selectionFile!=='string' || !isAbsolute(selectionFile))
    throw Error('A Windows plan needs Vertin and an absolute selectionFile.');
  if (!Array.isArray(workerLocks) || !workerLocks.length ||
      !workerLocks.every(path=>typeof path==='string' && isAbsolute(path)) ||
      new Set(workerLocks.map(path=>resolve(path).toLowerCase())).size!==workerLocks.length)
    throw Error('List the distinct absolute worker lock paths managed by this Windows selection.');
  oldSelection=workerSelection(previous);
  newSelection=workerSelection(candidate);
  if (oldSelection.entry.toLowerCase()===newSelection.entry.toLowerCase() || oldSelection.generation===id || newSelection.generation!==id)
    throw Error('Use distinct Windows worker versions and the maintenance UUID as the candidate generation.');
} else {
  if (process.platform !== 'linux' || !process.env.XDG_RUNTIME_DIR)
    throw Error('Run this plan on Windows or in the Linux user service manager environment.');
  if (!unitList(previous) || !unitList(candidate) || new Set([...previous, ...candidate]).size !== previous.length + candidate.length)
    throw Error('Use distinct previous and candidate user services.');
}
if (process.env.MUSE_HARNESS_SWITCH_LOCKED !== assistant) {
  if (windows) {
    const script=fileURLToPath(new URL('./Lock-WorkerSelection.ps1',import.meta.url));
    const execution=spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-File',script,'-NodePath',process.execPath,
      '-ScriptPath',resolve(process.argv[1]),'-PlanPath',resolve(planFile),'-SelectionPath',selectionFile],{stdio:'inherit',windowsHide:true});
    if (execution.error) throw Error('Could not acquire the Windows worker selection lock.');
    process.exit(execution.status ?? 1);
  }
  const directory = join(process.env.XDG_RUNTIME_DIR, 'sonetto-maintenance');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const execution = spawnSync('flock', ['-n', '-F', join(directory, assistant + '.lock'),
    process.execPath, process.argv[1], planFile], {
    env: { ...process.env, MUSE_HARNESS_SWITCH_LOCKED: assistant }, stdio: 'inherit',
  });
  if (execution.error) throw Error('Could not acquire the user service maintenance lock.');
  process.exit(execution.status ?? 1);
}
delete serviceEnv.MUSE_HARNESS_SWITCH_LOCKED;

const endpoint = new URL('/v1/harness/' + assistant + '/maintenance', origin);
async function maintenance(action, missingAllowed=false) {
  const response = await fetch(endpoint, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000),
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
    body: JSON.stringify({ action, id, ...(action==='begin' && retest!==undefined ? {retest} : {}) }),
  });
  if (missingAllowed && response.status===404) return;
  if (!response.ok) throw Error('Maintenance ' + action + ' returned HTTP ' + response.status);
  const status = await response.json();
  if (status.id !== id || !['held', 'released', 'cancelled'].includes(status.state))
    throw Error('The coordinator returned an unexpected maintenance operation.');
  return status;
}

// The local user service manager owns the process trees and makes start/stop idempotent across retries.
function control(action, ...args) {
  const result = spawnSync('systemctl', ['--user', action, ...args], {
    env: serviceEnv, encoding: 'utf8', timeout: 60_000, windowsHide: true,
  });
  if (result.error || result.status !== 0) throw Error('Could not ' + action + ' ' + args.join(' '));
  return result.stdout.trim();
}

function verifyStopsCanDrain(units) {
  for (const unit of units) {
    const mode = control('show', '--property=KillMode', '--value', unit);
    if (mode !== 'control-group' && mode !== 'mixed') throw Error('The service must stop its complete process tree: ' + unit);
    if (control('show', '--property=SendSIGKILL', '--value', unit) !== 'yes')
      throw Error('The service must allow the manager to finish stopping its process tree: ' + unit);
  }
}

function state(unit) {
  return control('show', '--property=ActiveState', '--value', unit);
}

function stop(units) {
  control('stop', ...units);
  for (const unit of units) {
    if (!['inactive', 'failed'].includes(state(unit)) ||
        control('show', '--property=MainPID', '--value', unit) !== '0' ||
        control('show', '--property=ControlPID', '--value', unit) !== '0')
      throw Error('The service did not stop: ' + unit);
  }
}

function start(units) {
  control('start', ...units);
  for (const unit of units) {
    if (state(unit) !== 'active') throw Error('The service did not become active: ' + unit);
  }
}

async function windowsWorkersReady(selection) {
  for (const lock of workerLocks) {
    try {
      const receipt=JSON.parse(await readFile(lock+'.selection.json','utf8'));
      if (!sameWorkerSelection(workerSelection(receipt),selection) || !Number.isSafeInteger(receipt.pid) || receipt.pid<=0 ||
          Number(await readFile(lock,'utf8'))!==receipt.pid) return false;
      process.kill(receipt.pid,0);
    } catch { return false; }
  }
  return true;
}

async function waitFor(property) {
  const deadline = Date.now() + timeoutMs;
  let lastFailure;
  for (;;) {
    if (property === 'ready' && !windows) {
      for (const unit of candidate) {
        if (state(unit) !== 'active') throw Error('Candidate exited before release: ' + unit);
      }
    }
    let observed;
    try { observed = await maintenance('status'); }
    catch (error) { lastFailure = error.message; }
    if (observed) {
      lastFailure = undefined;
      if (observed.state !== 'held') throw Error('Maintenance is no longer held.');
      if (observed.unresolved.length) throw Error('Unresolved old work: ' + observed.unresolved.join(', '));
      if (observed[property] && (property!=='ready' || !windows || await windowsWorkersReady(newSelection))) return;
    }
    if (Date.now() >= deadline) throw Error('Timed out waiting for ' + property + (lastFailure ? ' (' + lastFailure + ')' : ''));
    await delay(500);
  }
}

async function restore() {
  if (windows) {
    await writeWorkerSelection(selectionFile,oldSelection);
    const deadline=Date.now()+timeoutMs;
    while (!await windowsWorkersReady(oldSelection)) {
      if (Date.now()>=deadline) throw Error('The previous Windows workers have not restarted. Maintenance remains held.');
      await delay(500);
    }
  } else {
    stop(candidate);
    start(previous);
  }
  return maintenance('cancel');
}

if (windows) {
  const recorded=await maintenance('status',true);
  if (!recorded || recorded.state==='held') {
    const selection=await readWorkerSelection(selectionFile);
    if (!sameWorkerSelection(selection,oldSelection) && !(recorded && sameWorkerSelection(selection,newSelection)))
      throw Error('The selected Windows worker version does not match this maintenance plan.');
  }
} else verifyStopsCanDrain([...previous, ...candidate]);
const initial = await maintenance('begin');
if (initial.state === 'released') {
  console.log(JSON.stringify({ id, state: 'released' }));
} else if (initial.state === 'cancelled') {
  console.log(JSON.stringify({ id, state: 'cancelled' }));
  process.exitCode = 1;
} else {
  try {
    await waitFor('drained');
    if (windows) await writeWorkerSelection(selectionFile,newSelection);
    else {
      stop(previous);
      start(candidate);
    }
    await waitFor('ready');
    if (!windows) {
      for (const unit of candidate) {
        if (state(unit) !== 'active') throw Error('Candidate exited before release: ' + unit);
      }
    }
    const released = await maintenance('release');
    if (released.state !== 'released') throw Error('The coordinator did not release the candidate.');
    console.log(JSON.stringify({ id, state: released.state }));
  } catch (error) {
    // A release reply can be lost after the generation changed. Check durable state before restoring.
    let observed;
    try { observed = await maintenance('status'); }
    catch { throw Error('Maintenance status is unavailable. Re-run this same plan after reconnecting.'); }
    if (observed.state === 'released') {
      console.log(JSON.stringify({ id, state: observed.state }));
    } else if (observed.state === 'cancelled') {
      console.error(JSON.stringify({ id, state: observed.state, cause: error.message }));
      process.exitCode = 1;
    } else {
      const restored = await restore();
      console.error(JSON.stringify({ id, state: restored.state, cause: error.message }));
      process.exitCode = 1;
    }
  }
}
