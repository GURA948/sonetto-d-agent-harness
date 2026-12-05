import { spawn, spawnSync } from 'node:child_process';
import { readFile, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { readWorkerSelection, sameWorkerSelection, writeWorkerSelection } from './worker-selection.mjs';

const { positionals: [workbenchFile, serviceFile, ...extra], values } = parseArgs({
  allowPositionals: true,
  options: { once: { type: 'boolean' }, startup: {type:'boolean'}, desktop:{type:'boolean'}, foreground: { type: 'string' }, worker: { type: 'string' } },
});
if (!workbenchFile || !serviceFile || extra.length ||
    (values.worker && (values.once || values.foreground !== undefined)) ||
    (values.startup && (process.platform!=='win32' || values.foreground!==undefined)) ||
    (values.desktop && (process.platform!=='win32' || !values.worker || values.startup)) ||
    (values.foreground !== undefined && !['true', 'false'].includes(values.foreground))) {
  throw Error('Use windows-standby.mjs <workbench.json> <service-settings.json> [--startup | --desktop] [--once] [--foreground=true|false] or [--worker <worker.json>].');
}
const workbench = JSON.parse(await readFile(workbenchFile, 'utf8'));
const service = JSON.parse(await readFile(serviceFile, 'utf8'));
const endpoint = new URL(workbench.origin);
const port = Number(endpoint.port);
if (endpoint.protocol !== 'http:' || endpoint.hostname !== '127.0.0.1' || !port ||
    !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(workbench.sshHost ?? '') ||
    typeof workbench.project !== 'string' || workbench.project !== service.project ||
    port !== service.port || typeof service.vertin !== 'string') {
  throw Error('Standby needs matching workbench and service settings for the assigned project.');
}

const remote = `
import {readFileSync} from 'node:fs';
const {port, project, token, foreground, phoneReady, startup} = JSON.parse(readFileSync(0, 'utf8'));
const route = foreground === undefined ? 'presence' : 'resources';
const response = await fetch('http://127.0.0.1:'+port+'/v1/harness/Vertin/'+route, {
  method:'POST', redirect:'error', signal:AbortSignal.timeout(5000),
  headers:{'content-type':'application/json', authorization:'Bearer '+token},
  body:JSON.stringify({project,foreground,phoneReady,startup}),
});
const receipt = response.ok && await response.json();
if (!receipt || (route === 'presence' ? !receipt.accepted : receipt.foreground !== foreground)) {
  console.error('Coordinator did not accept standby report (HTTP '+response.status+').');
  process.exitCode=1;
}
`;
const command = `node --input-type=module -e "await import('data:text/javascript;base64,${Buffer.from(remote).toString('base64')}')"`;
const foreground = values.foreground === undefined ? undefined : values.foreground === 'true';
const workerFile = values.worker && await realpath(values.worker);
const workerSettings = workerFile && JSON.parse(await readFile(workerFile,'utf8'));
const workspace = workerFile && typeof workbench.workspace === 'string' ? await realpath(workbench.workspace) : undefined;
if (workerFile && (!workerSettings || !workspace || workerSettings.sshHost !== workbench.sshHost || workerSettings.vertin !== service.vertin ||
    !Number.isInteger(workerSettings.port) || workerSettings.port<1 || workerSettings.port>65535 ||
    typeof workerSettings.workerLock !== 'string' || !isAbsolute(workerSettings.workerLock)))
  throw Error('Startup requires the existing worker settings, workspace and worker lock for this project.');
const sessionRoot=workerSettings && (workerSettings.sessionRoot ?? (process.env.MUSE_HARNESS_SESSION_ROOT ||
  join(dirname(workerSettings.workerLock),'native-sessions')));
if (workerSettings && (typeof sessionRoot!=='string' || !isAbsolute(sessionRoot))) throw Error('Use an absolute sessionRoot for the startup worker.');
if (values.desktop && !workerSettings.sessionRoot) throw Error('The desktop worker needs the project’s explicit shared sessionRoot.');
const selectionFile=workerSettings && workerSettings.workerSelection;
if (selectionFile!==undefined && (typeof selectionFile!=='string' || !isAbsolute(selectionFile)))
  throw Error('Use an absolute workerSelection path for Windows version switching.');
const foregroundProcesses=values.desktop ? service.foregroundProcesses : undefined;
if (foregroundProcesses!==undefined && (!Array.isArray(foregroundProcesses) || !foregroundProcesses.length ||
    foregroundProcesses.some(name=>typeof name!=='string' || !name.trim().replace(/\.exe$/i,'').trim() || /[\\/\0]/.test(name))))
  throw Error('Configure foregroundProcesses as a list of Windows executable names.');
let tunnel, executor, selectedWorker, foregroundMonitor, stopping=false;
if (workerFile) {
  const stop = () => { stopping=true; foregroundMonitor?.kill(); executor?.kill(); tunnel?.kill(); };
  process.once('SIGTERM',stop);
  process.once('SIGINT',stop);
}
function ensureForegroundMonitor() {
  if (!foregroundProcesses || foregroundMonitor || stopping) return;
  const script=fileURLToPath(new URL('./Watch-VertinForeground.ps1',import.meta.url));
  const child=spawn('powershell.exe',['-NoProfile','-NonInteractive','-File',script,
    '-WorkbenchSettings',workbenchFile,'-ServiceSettings',serviceFile,'-NodePath',process.execPath],{windowsHide:true,stdio:'inherit'});
  foregroundMonitor=child;
  child.once('error',error=>{ console.error('Unable to start the Windows foreground monitor:',error.message); });
  child.once('close',()=>{ if(foregroundMonitor===child)foregroundMonitor=undefined; });
}
async function ensureWorker() {
  if (!workerSettings || stopping) return;
  if (!await coordinatorReady()) {
    if (!tunnel) {
      const child=spawn('ssh',['-NT','-o','BatchMode=yes','-o','StrictHostKeyChecking=yes','-o','ExitOnForwardFailure=yes',
        '-o','ConnectTimeout=5','-o','ServerAliveInterval=10','-o','ServerAliveCountMax=2','-L',
        '127.0.0.1:'+workerSettings.port+':127.0.0.1:'+port,workbench.sshHost],{windowsHide:true,stdio:'ignore'});
      tunnel=child;
      child.once('error',()=>{ if(tunnel===child)tunnel=undefined; });
      child.once('close',()=>{ if(tunnel===child)tunnel=undefined; });
    }
    return;
  }
  const selection=selectionFile ? await readWorkerSelection(selectionFile).catch(error=>{
    console.error('Unable to read the Windows worker selection:',error.message);
  }) : {entry:fileURLToPath(new URL('../workbench/gateway-worker.mjs',import.meta.url))};
  if (!selection || stopping) return;
  if (executor) {
    if (sameWorkerSelection(selectedWorker,selection)) return;
    // The switch driver holds coordination and drains leases before changing the selection.
    const previous=executor;
    if (previous.pid && previous.exitCode===null && previous.signalCode===null) {
      const ended=spawnSync('taskkill.exe',['/PID',String(previous.pid),'/T','/F'],{timeout:5000,windowsHide:true,stdio:'ignore'});
      if (ended.status!==0 && previous.exitCode===null && previous.signalCode===null) {
        console.error('Unable to stop the previous Windows worker tree.');
        return;
      }
    }
    await Promise.race([new Promise(resolve=>previous.once('close',resolve)),delay(5000)]);
    if (executor || stopping) return;
  }
  const owner = Number(await readFile(workerSettings.workerLock,'utf8').catch(error=>{
    if(error.code === 'ENOENT')return '';
    throw error;
  }));
  if (Number.isInteger(owner) && owner>0) {
    try { process.kill(owner,0); return; }
    catch(error) { if (error.code!=='ESRCH') return; }
  }
  if (stopping) return;
  const env={...process.env,MUSE_HARNESS_SESSION_ROOT:sessionRoot,MUSE_HARNESS_WINDOWS_DESKTOP:values.desktop ? '1' : '',
    MUSE_HARNESS_WORKER_COPY_DESCRIPTOR:values.desktop ? '' : workerSettings.workerLock+'.work-copy.json'};
  if (selectionFile) {
    if (selection.generation) env.MUSE_HARNESS_WORKER_GENERATION=selection.generation;
    else delete env.MUSE_HARNESS_WORKER_GENERATION;
  }
  const child=spawn(process.execPath,[selection.entry,workerFile,workbench.project,workspace],{windowsHide:true,stdio:'inherit',env});
  selectedWorker=selection;
  executor=child;
  child.once('error',()=>{ if(executor===child)executor=undefined; });
  child.once('close',()=>{ if(executor===child)executor=undefined; });
  if (selectionFile && child.pid) await writeWorkerSelection(workerSettings.workerLock+'.selection.json',{...selection,pid:child.pid}).catch(error=>{
    console.error('Unable to record the Windows worker selection:',error.message);
  });
}
async function coordinatorReady() {
  try {
    const response=await fetch('http://127.0.0.1:'+workerSettings.port+'/v1/sessions',{redirect:'error',signal:AbortSignal.timeout(2500)});
    if (!response.ok) return false;
    const {sessions}=await response.json();
    const title=workbench.project==='@secretaries' ? 'Vertin · 项目协调' : 'Vertin · '+workbench.project;
    return Array.isArray(sessions)&&sessions.some(row=>row.title===title);
  } catch { return false; }
}
const phone = service.adbDevice;
if (phone !== undefined && (typeof phone !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(phone)))
  throw Error('The configured ADB device identifier is invalid.');
const adb=service.adbExecutable??'adb';
if (service.adbExecutable!==undefined && (typeof adb!=='string' || !isAbsolute(adb))) throw Error('Use an absolute ADB executable path.');
function phoneConnection() {
  if (values.desktop || foreground !== undefined || !phone) return undefined;
  const result = spawnSync(adb,['devices'],{encoding:'utf8',timeout:3500,windowsHide:true});
  if (result.status !== 0 || !result.stdout.includes('List of devices attached')) return undefined;
  return result.stdout.split(/\r?\n/).some(line=>{
    const [serial,state] = line.trim().split(/\s+/);
    return serial===phone && state==='device';
  });
}
const bootProbe=Buffer.from(`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$os = Get-CimInstance Win32_OperatingSystem -Property LastBootUpTime
$observation = @{bootedAt=([DateTimeOffset]$os.LastBootUpTime).ToUnixTimeMilliseconds()}
try { $observation.consoleLoggedIn = [bool](Get-CimInstance Win32_ComputerSystem -Property UserName).UserName } catch {}
$observation | ConvertTo-Json -Compress
`,'utf16le').toString('base64');
function startupObservation() {
  const result=spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-EncodedCommand',bootProbe],
    {encoding:'utf8',timeout:8000,windowsHide:true});
  if (result.status!==0) return;
  try { return JSON.parse(result.stdout.trim()); } catch { return undefined; }
}
let lastConnected, startupReported=false;
do {
  const startup=values.startup && !startupReported ? startupObservation() : undefined;
  const payload = JSON.stringify({ port, project: workbench.project, token: service.vertin, foreground, phoneReady:phoneConnection(),startup });
  const result = spawnSync('ssh', ['-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
    '-o', 'ConnectTimeout=5', workbench.sshHost, command], {
    input: payload, stdio: ['pipe', 'ignore', 'pipe'], encoding:'utf8',timeout: 12_000, windowsHide: true,
  });
  const connected = result.status === 0;
  if (connected !== lastConnected) console.log(JSON.stringify({ project: workbench.project, connected, foreground }));
  lastConnected = connected;
  if (connected && startup) startupReported=true;
  if (connected) {
    ensureForegroundMonitor();
    await ensureWorker();
  }
  if (values.once) {
    if (!connected) {
      const reason=/Coordinator did not accept standby report \(HTTP \d{3}\)\./.exec(result.stderr??'')?.[0];
      console.error(reason??(result.error?.code==='ETIMEDOUT'?'The standby report timed out.':'The standby report could not reach the coordinator.'));
    } else if (values.startup && !startupReported) console.error('Windows did not provide a kernel startup time.');
    process.exitCode = connected && (!values.startup || startupReported) ? 0 : 1;
    break;
  }
  if (!stopping) await delay(10_000);
} while (!stopping);
