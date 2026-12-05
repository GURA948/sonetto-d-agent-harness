import { spawn } from 'node:child_process';
import { readFile, realpath } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';

const [role, encodedProject, workspace, configPath, gatewayEnvironment, selectedModel] = process.argv.slice(2);
const project = encodedProject?.startsWith('b64_') ? Buffer.from(encodedProject.slice(4),'base64url').toString('utf8') : encodedProject;
if (!['Sonetto','Vertin'].includes(role) || !project || !workspace || !configPath || !gatewayEnvironment)
  throw Error('Use <role> <project> <workspace> <project-service-config> <gateway-env>.');
const settings = JSON.parse(await readFile(configPath,'utf8'));
const gateway = parseEnv(await readFile(gatewayEnvironment,'utf8'));
const workerToken = settings[role.toLowerCase()];
if (!workerToken || !settings.port || !gateway.MUSE_LLM_API_KEY || !gateway.MUSE_LLM_BASE_URL)
  throw Error('Project service and gateway credentials must be configured.');
const model = selectedModel ?? settings.model ?? gateway.MUSE_LLM_MODEL;
if (!model) throw Error('A gateway model is required.');
const worker = spawn(process.execPath,
  [fileURLToPath(new URL('../chat-worker.mjs',import.meta.url)),role,await realpath(workspace),'--edit'],
  {stdio:'inherit', windowsHide:true, env:{...process.env,
    MUSE_HARNESS_PROJECT:project, MUSE_HARNESS_CHAT_URL:'http://127.0.0.1:'+settings.port,
    MUSE_HARNESS_WORKER_TOKEN:workerToken, MUSE_LLM_API_KEY:gateway.MUSE_LLM_API_KEY,
    MUSE_LLM_BASE_URL:gateway.MUSE_LLM_BASE_URL, MUSE_LLM_MODEL:model}});
for (const signal of ['SIGINT','SIGTERM']) process.on(signal,()=>worker.kill(signal));
worker.on('error',error=>{console.error(error.message);process.exitCode=1;});
worker.on('exit',code=>{process.exitCode=code ?? 1;});
