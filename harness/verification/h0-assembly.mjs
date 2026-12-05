import { createServer } from 'node:http';
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, symlink, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { dirname, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';

const [repo, assets, output] = process.argv.slice(2).map(path => resolve(path));
if (!repo || !assets || !output) throw Error('Usage: h0-assembly.mjs <built runtime> <DSH asset root> <evidence directory>');
const tmp = await mkdtemp(join(output, 'sonetto-h0-'));
const require = createRequire(join(repo, 'package.json'));
const hostModules = join(repo, 'node_modules', '.pnpm', 'node_modules');
const { parse } = require(join(hostModules, 'yaml'));
const { dshChatOutcome } = await import(pathToFileURL(join(repo, 'dist/dsh-chat-events.js')));
const { DeepSeekHarness } = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-sdk-client')));
const { hostEnvironment } = await import(pathToFileURL(join(repo, 'dist/dsh-host.js')));
const cli = join(dirname(require.resolve('@deepseek-ai/dsh/package.json')), 'lib', 'bin.js');
const hash = contents => createHash('sha256').update(contents).digest('hex');
const root = join(tmp, 'assets');
await mkdir(root);
const scope = '@deepseek-ai';
const stagedModules = join(root, 'node_modules');
const linkType = process.platform === 'win32' ? 'junction' : 'dir';
await mkdir(join(stagedModules, scope), { recursive: true });
const direct = join(repo, 'node_modules', scope);
const hoisted = join(hostModules, scope);
const directPackages = new Set(await readdir(direct));
for (const name of new Set([...directPackages, ...await readdir(hoisted)])) {
  await symlink(await realpath(join(directPackages.has(name) ? direct : hoisted, name)), join(stagedModules, scope, name), linkType);
}
await symlink(await realpath(join(hostModules, 'zod')), join(stagedModules, 'zod'), linkType);
const staged = new Set();
const proxy = join(tmp, 'proxy.cjs');
await writeFile(proxy, "const { spawn } = require('node:child_process'); const { createWriteStream } = require('node:fs'); const [log,...args]=process.argv.slice(2); const child=spawn(process.execPath,args,{stdio:['inherit','inherit','pipe']}); child.stderr.pipe(createWriteStream(log)); child.on('exit', code=>{process.exitCode=code??1});");
async function stagePlugin(src) {
  const path = relative(assets, src);
  if (staged.has(path)) return;
  const directory = dirname(path);
  await mkdir(dirname(join(root, directory)), { recursive: true });
  await cp(dirname(src), join(root, directory), { recursive: true });
  staged.add(path);
  const shared = join(dirname(directory), '_shared');
  if (!staged.has(shared)) {
    try { await cp(join(assets, shared), join(root, shared), { recursive: true }); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    staged.add(shared);
  }
}

let request;
const server = createServer(async (req, res) => {
  let json = '';
  for await (const chunk of req) json += chunk;
  request = JSON.parse(json);
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const chunk = delta => ({ id: 'h0', object: 'chat.completion.chunk', created: 1, model: 'h0-probe',
    choices: [{ index: 0, delta, finish_reason: delta.content ? null : 'stop' }] });
  res.end('data: '+JSON.stringify(chunk({ role:'assistant', content:'H0_PROBE_OK' }))+'\n\ndata: '+
    JSON.stringify(chunk({}))+'\n\ndata: [DONE]\n\n');
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const record = { platform: process.platform, node: process.version, dsh: require('@deepseek-ai/dsh/package.json').version,
  client: require('@deepseek-ai/dsh-sdk-client/package.json').version, profiles: [] };
try {
  for (const filename of ['native','assistant.yml','assistant-durable.yml','worker.yml']) {
    const entry = { filename };
    record.profiles.push(entry);
    const profileDir = join(tmp, filename);
    const workspace = join(profileDir, 'workspace');
    const state = join(profileDir, 'state');
    await mkdir(workspace, { recursive: true });
    const env = hostEnvironment({ dataDir: profileDir, dshHome: join(profileDir, 'dsh-home'), llm: {} });
    env.SONETTO_H0_TOKEN = 'loopback-fixture';
    await mkdir(env.HOME, { recursive: true });
    const overlay = [];
    if (filename !== 'native') {
      const raw = await readFile(join(assets, 'plugin-eval', 'handoff', filename),'utf8');
      entry.sourceSha256 = hash(raw);
      const original = parse(raw);
      for (const section of original) {
        for (const plugin of section.insert ?? []) {
          if (plugin.id === 'compaction-tool-result-pruner') {
            plugin.name = '@deepseek-ai/dsh-compaction-tool-result-pruner';
          } else {
            const prefix = '/root/dsh-harness/';
            if (!plugin.name.startsWith(prefix+'batches/') || plugin.name.split('/').includes('..'))
              throw Error('Unexpected plugin path in '+filename+' for '+plugin.id);
            const path = plugin.name.slice(prefix.length);
            await stagePlugin(join(assets, path));
            plugin.name = join(root, path);
          }
          for (const [key, value] of Object.entries(plugin.config ?? {})) {
            if (typeof value === 'string' && value.startsWith('/root/'))
              plugin.config[key] = join(state, value.replace('/root/', ''));
          }
          if (plugin.id === 'hermes-skill-invocation') plugin.config.probeSkill = false;
        }
      }
      overlay.push(...original);
    }
    const args = [cli, '--profile', 'sdk-minimal'];
    const patch = join(profileDir, 'overlay.json');
    overlay.unshift({ id:'llm-deepseek', disabled:true });
    overlay.push({ insert:[
      { id:'h0-llm', name:'@deepseek-ai/dsh-llm-pi-ai', config:{providers:{'h0':{
        api:'openai-completions', baseURL:'http://127.0.0.1:'+server.address().port+'/v1',
        apiKeyEnv:'SONETTO_H0_TOKEN', models:[{id:'h0-probe',contextWindow:262144}] }}} },
      { id:'skill', name:'@deepseek-ai/dsh-skill' },
    ] });
    await writeFile(patch, JSON.stringify(overlay,null,2));
    args.push('--patch',patch);
    try {
      const dump = execFileSync(process.execPath, [...args, '--dump-config'], { cwd:workspace, env, encoding:'utf8', timeout:30000 });
      entry.plugins = parse(dump,{logLevel:'error'}).filter(plugin => plugin.id && !plugin.disabled).map(plugin => plugin.id);
    } catch (error) { entry.dumpError = error.message; }
    request = undefined;
    const harness = new DeepSeekHarness({ launch:{ command:process.execPath, args:[proxy,join(profileDir,'startup.log'),...args], cwd:workspace, env, requestTimeoutMs:20000 },
      cwd:workspace, provider:'h0', model:'h0-probe', maxTokens:128 });
    try {
      const result = await harness.run('Reply with H0_PROBE_OK. Do not call tools.', {sessionId:randomUUID()});
      entry.result = dshChatOutcome(result);
      if (request) {
        entry.tools = request.tools?.map(tool => tool.function);
        entry.prompt = request.messages?.filter(message => message.role === 'system');
      }
    } catch (error) { entry.runError = error.message; }
    finally { await harness.close(); }
    entry.startup = await readFile(join(profileDir,'startup.log'),'utf8').catch(()=>'Startup log unavailable');
    const expectedTool = filename==='native' ? 'working_directory'
      : filename==='worker.yml' ? 'swe_patch_ci' : 'hermes_handoff_request';
    if (entry.result?.status!=='completed' || !entry.tools?.some(tool=>tool.name===expectedTool) ||
        entry.startup.includes('entries did not activate')) process.exitCode = 1;
    console.log(JSON.stringify({ filename, plugins:entry.plugins?.length, tools:entry.tools?.map(tool=>tool.name),
      result:entry.result, error:entry.runError ?? entry.dumpError }));
  }
} finally { await new Promise(resolve => server.close(resolve)); }
await writeFile(join(tmp, 'result.json'), JSON.stringify(record,null,2)+'\n');
console.log(join(tmp, 'result.json'));
