import { createHash, randomUUID } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { mkdir, open, readFile, realpath, writeFile } from 'node:fs/promises';
import { basename, dirname, join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { captureProject } from './project-sync.mjs';

const [settingsFile, selectedFolder] = process.argv.slice(2);
if (!settingsFile || !selectedFolder) throw Error('Use <workbench-settings> <project-directory>.');
const settingsPath = await realpath(settingsFile);
const settings = JSON.parse(await readFile(settingsPath,'utf8'));
const service = JSON.parse(await readFile(join(dirname(settingsPath),'cfg.json'),'utf8'));
const {sshHost,serverDirectory,origin,model} = settings;
if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(sshHost ?? '') ||
    !/^\/[a-zA-Z0-9/_.-]+$/.test(serverDirectory ?? '') ||
    posix.normalize(serverDirectory)!==serverDirectory || serverDirectory==='/' ||
    !/^[a-zA-Z0-9._/-]+$/.test(model ?? '') || !service.vertin || !service.port)
  throw Error('Project service settings are incomplete.');
const endpoint = new URL(origin);
if (endpoint.origin!==origin || endpoint.hostname!=='127.0.0.1' || endpoint.protocol!=='http:' || Number(endpoint.port)!==service.port)
  throw Error('The project service must use its configured local tunnel.');
const workspace = await realpath(selectedFolder);
const key = createHash('sha256').update(process.platform==='win32' ? workspace.toUpperCase() : workspace).digest('hex').slice(0,32);
const project = basename(workspace).slice(0,40)+' · '+key.slice(0,8);
const localProject = join(dirname(settingsPath),'projects',key);
const bindingPath = join(localProject,'binding.json');
const remoteProjects = serverDirectory+'/projects';
const remoteProject = remoteProjects+'/'+key;
const remoteWorkspace = remoteProject+'/workspace';
const run = promisify(execFile);
const ssh = command => run('ssh',['-T','-o','BatchMode=yes',sshHost,command],{timeout:180000,maxBuffer:1024*1024,windowsHide:true});
const upload = paths => run('scp',[...paths,sshHost+':'+incoming+'/'],{timeout:180000,maxBuffer:1024*1024,windowsHide:true});
await mkdir(localProject,{recursive:true});
let binding = await readFile(bindingPath,'utf8').then(JSON.parse,error=>{if(error.code==='ENOENT') return undefined;throw error;});
if (binding && (binding.workspace!==workspace || binding.project!==project || binding.remoteWorkspace!==remoteWorkspace))
  throw Error('The existing project binding differs from the selected workspace.');
const runId = randomUUID().replaceAll('-','');
const staging = join(localProject,'stage-'+runId);
const incoming = remoteProjects+'/.incoming-'+key+'-'+runId;
await mkdir(staging);
await ssh('mkdir -p '+remoteProjects+' && mkdir '+incoming);
if (!binding) {
  const snapshotPath = join(staging,'snapshot');
  await mkdir(snapshotPath);
  const snapshot = await captureProject(workspace,snapshotPath);
  await writeFile(join(snapshotPath,'manifest.json'),JSON.stringify(snapshot),{flag:'wx'});
  await run('tar',['-czf',join(staging,'snapshot.tgz'),'-C',snapshotPath,'.'],{timeout:180000,windowsHide:true});
  await upload([join(staging,'snapshot.tgz'),fileURLToPath(new URL('./project-sync.mjs',import.meta.url)),
    fileURLToPath(new URL('./project-remote.mjs',import.meta.url))]);
  await ssh('mkdir '+incoming+'/snapshot && tar -xzf '+incoming+'/snapshot.tgz -C '+incoming+'/snapshot && node '+
    incoming+'/project-remote.mjs prepare '+remoteProjects+' '+key+' '+incoming+'/snapshot');
  const baseline = join(localProject,'baseline.json');
  await writeFile(baseline,JSON.stringify(snapshot),{flag:'wx'}).catch(async error=>{
    if(error.code!=='EEXIST' || await readFile(baseline,'utf8')!==JSON.stringify(snapshot)) throw error;
  });
  binding = {workspace,project,remoteWorkspace,baseline};
  await writeFile(bindingPath,JSON.stringify(binding),{flag:'wx'}).catch(async error=>{
    if(error.code!=='EEXIST' || await readFile(bindingPath,'utf8')!==JSON.stringify(binding)) throw error;
  });
} else {
  await ssh('test -d '+remoteWorkspace);
}
const runtimeArchive = join(staging,'runtime.tgz');
const sourceRoot = resolve(dirname(fileURLToPath(import.meta.url)),'../..');
await run('tar',['-czf',runtimeArchive,'-C',sourceRoot,'dist','harness','vendor/cam-dsh','package.json'],{timeout:180000,windowsHide:true});
const runtimeHash = createHash('sha256').update(await readFile(runtimeArchive)).digest('hex').slice(0,32);
const remoteRuntime = remoteProject+'/runtimes/'+runtimeHash;
await upload([runtimeArchive]);
await ssh('mkdir -p '+remoteProject+'/runtimes && if [ -d '+remoteRuntime+' ]; then test -f '+remoteRuntime+
  '/.ready; else mkdir '+incoming+'/runtime && tar -xzf '+incoming+'/runtime.tgz -C '+incoming+
  '/runtime && ln -s '+serverDirectory+'/node_modules '+incoming+'/runtime/node_modules && touch '+incoming+
  '/runtime/.ready && mv -T '+incoming+'/runtime '+remoteRuntime+'; fi');
const response = await fetch(new URL('/v1/harness/projects',endpoint),{method:'POST',
  headers:{'content-type':'application/json',authorization:'Bearer '+service.vertin},
  body:JSON.stringify({project}),signal:AbortSignal.timeout(10000)});
if (!response.ok) throw Error('Project registration returned HTTP '+response.status);
const encoded = 'b64_'+Buffer.from(project).toString('base64url');
await ssh('nohup flock -n '+remoteProject+'/sonetto.lock node '+remoteRuntime+
  '/harness/workbench/project-worker.mjs Sonetto '+encoded+' '+remoteWorkspace+' '+serverDirectory+
  '/cfg.json /home/user/Codex/sonetto-android-live-20261122/runtime.env '+model+
  ' </dev/null >>'+remoteProject+'/sonetto.log 2>&1 &');
const workerSettings = join(localProject,'worker.json');
await writeFile(workerSettings,JSON.stringify({vertin:service.vertin,port:service.port,model,sshHost,
  workerLock:join(localProject,'vertin.lock')}),{mode:0o600});
const workerLog=await open(join(localProject,'vertin.log'),'a');
const worker = spawn(process.execPath,[fileURLToPath(new URL('./gateway-worker.mjs',import.meta.url)),workerSettings,project,workspace],
  {detached:true,stdio:['ignore',workerLog.fd,workerLog.fd],windowsHide:true});
await new Promise((done,fail)=>{worker.once('spawn',done);worker.once('error',fail);}).finally(()=>workerLog.close());
worker.unref();
const selectedSettings = join(localProject,'workbench.json');
await writeFile(selectedSettings,JSON.stringify({...settings,projectPicker:settingsPath,workspace,project}));
const opener = spawn(process.execPath,[fileURLToPath(new URL('./open.mjs',import.meta.url)),selectedSettings],
  {detached:true,stdio:'ignore',windowsHide:true});
opener.unref();
console.log(JSON.stringify({project,workspace,remoteWorkspace,settings:selectedSettings}));
