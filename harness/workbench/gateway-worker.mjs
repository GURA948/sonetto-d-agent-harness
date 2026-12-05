import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { open, readFile, unlink } from 'node:fs/promises';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';

const [settingsFile, project, workspace] = process.argv.slice(2);
if (!settingsFile || !project || !workspace) throw Error('Use <service-settings> <project> <workspace>.');
const settings = JSON.parse(await readFile(settingsFile,'utf8'));
if (!settings.vertin || !settings.port || !settings.model || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(settings.sshHost ?? ''))
  throw Error('The worker needs a project service token, port, model and SSH host.');
let lock;
if (settings.workerLock) {
  for (;;) {
    try {
      lock = await open(settings.workerLock,'wx');
      await lock.writeFile(String(process.pid));
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const pid = Number(await readFile(settings.workerLock,'utf8'));
      if (!Number.isInteger(pid) || pid <= 0) throw Error('Project worker lock is invalid.');
      try { process.kill(pid,0); throw Error('Project worker is already running.'); }
      catch (failure) {
        if (failure.code !== 'ESRCH') throw failure;
        await unlink(settings.workerLock);
      }
    }
  }
}
const localToken = randomUUID();
const remote = `
import {readFileSync} from 'node:fs';
import {parseEnv} from 'node:util';
import {once} from 'node:events';
const env = parseEnv(readFileSync('/home/user/Codex/sonetto-android-live-20261122/runtime.env','utf8'));
const url = new URL(env.MUSE_LLM_BASE_URL);
if (url.hostname !== '127.0.0.1' || url.port !== '8765' || !env.MUSE_LLM_API_KEY) throw Error('gateway unavailable');
const body = readFileSync(0);
if (JSON.parse(body).model !== ${JSON.stringify(settings.model)}) throw Error('unexpected model');
const response = await fetch(new URL('/v1/chat/completions',url), {method:'POST',
  headers:{'content-type':'application/json',authorization:'Bearer '+env.MUSE_LLM_API_KEY},
  body,signal:AbortSignal.timeout(240000)});
process.stdout.write(response.status+'\\n');
for await(const chunk of response.body) if(!process.stdout.write(chunk)) await once(process.stdout,'drain');
`;
const encoded = Buffer.from(remote).toString('base64');
const server = createServer(async (request,response) => {
  let ssh;
  try {
    if (request.method !== 'POST' || !request.url?.endsWith('/chat/completions') ||
        request.headers.authorization !== 'Bearer '+localToken) {
      response.writeHead(403).end();
      return;
    }
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    if (JSON.parse(body).model !== settings.model) throw Error('unexpected model');
    ssh = spawn('ssh',['-T','-o','BatchMode=yes',settings.sshHost,
      `node --input-type=module -e "await import('data:text/javascript;base64,${encoded}')"`],
      {windowsHide:true,stdio:['pipe','pipe','pipe']});
    ssh.stderr.resume();
    const done=once(ssh,'close').catch(()=>[null,null]);
    ssh.stdin.on('error',()=>ssh.kill());
    ssh.stdin.end(body);
    response.on('close',()=>{ if (!response.writableFinished) ssh.kill(); });
    let header = Buffer.alloc(0), status;
    for await (const chunk of ssh.stdout) {
      if (status) { if(!response.write(chunk)) await once(response,'drain'); continue; }
      header = Buffer.concat([header,chunk]);
      const newline = header.indexOf(10);
      if (newline < 0) continue;
      status = Number(header.subarray(0,newline).toString().trim());
      if (!Number.isInteger(status) || status < 100 || status > 599) throw Error('invalid gateway status');
      response.writeHead(status,{'content-type':status===200 && JSON.parse(body).stream?'text/event-stream':'application/json'});
      response.write(header.subarray(newline+1));
    }
    if (!status) {
      const [code,signal]=await done;
      throw Error('gateway did not respond (SSH exit: '+(code??signal??'unknown')+')');
    }
    if(status>=400) console.error('Gateway HTTP '+status);
    response.end();
  } catch(error) {
    console.error('Gateway relay failed:',error.message);
    if (!response.headersSent) response.writeHead(502,{'content-type':'application/json'});
    response.end();
    ssh?.kill();
  }
});
server.listen(0,'127.0.0.1');
await once(server,'listening');
const worker = spawn(process.execPath,
  [fileURLToPath(new URL('../chat-worker.mjs',import.meta.url)),'Vertin',workspace,'--edit'],
  {stdio:'inherit',windowsHide:true,env:{...process.env,MUSE_HARNESS_PROJECT:project,
    MUSE_HARNESS_CHAT_URL:'http://127.0.0.1:'+settings.port,MUSE_HARNESS_WORKER_TOKEN:settings.vertin,
    MUSE_LLM_API_KEY:localToken,MUSE_LLM_MODEL:settings.model,
    MUSE_LLM_BASE_URL:'http://127.0.0.1:'+server.address().port+'/v1'}});
for (const signal of ['SIGINT','SIGTERM']) process.on(signal,()=>worker.kill(signal));
try { const [code] = await once(worker,'close'); process.exitCode=code ?? 1; }
finally {
  server.closeAllConnections(); server.close();
  if (lock) {
    await lock.close();
    if (await readFile(settings.workerLock,'utf8').catch(()=>null)===String(process.pid)) await unlink(settings.workerLock);
  }
}
