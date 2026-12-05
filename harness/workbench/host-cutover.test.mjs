// B1-W4 启动分流轻量测试（隔离合成 fixture，不启动 Electron / 不构建 Host）。
// 1) 从 build.mjs 提取 W4 的两处替换，在合成 fixture 上执行：受管 SONETTO_FUSED_STDIO=1
//    只走原生 agentService，旧 scope 不实例化；ready 的 frame 条件只认本绑定会话真实
//    initial 帧，并在 lifetime abort 时注销同一消费者。未开 flag 时旧路径不变。
// 2) 受管 readTree 不再经旧壳列出子会话；非受管保留既有分支列表。
// 3) 实跑 open.mjs（stub electron）核对受管打开与 binding 相同 canonical workspace，
//    非受管沿用 nativeWorkspace，且 flag 不被默认开启。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { stripTypeScriptTypes } from 'node:module';
import { Worker } from 'node:worker_threads';
import { createInterface } from 'node:readline';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const buildSource = (await readFile(join(here, 'build.mjs'), 'utf8')).replaceAll('\r\n', '\n');

const SEAM = `  const workbench = attachmentScope.kind === "local" && clientMode === "desktop-continuous"
    ? sonettoWorkbench : undefined;
  const observationLifetime = workbench && new AbortController();
  const observationAgent = agentService && workbench && observationLifetime
    ? scopeSonettoWorkbenchAgent(agentService, workbench, observationLifetime.signal) : agentService;
  const connectionScope = observationAgent
    ? createZCodeAgentConnectionScope(observationAgent, connectionContext)
    : undefined;`;

function templateAt(source, start) {
  if (source[start] !== '`') throw new Error('expected template literal at ' + start);
  let value = '';
  for (let i = start + 1; i < source.length; i++) {
    const ch = source[i];
    if (ch === '\\') { value += ch + source[i + 1]; i++; continue; }
    if (ch === '`') return { value, end: i + 1 };
    if (ch === '$' && source[i + 1] === '{') throw new Error('template interpolation is unsupported');
    value += ch;
  }
  throw new Error('unterminated template literal');
}

function seamPair() {
  const at = buildSource.indexOf('replace(`  const workbench = attachmentScope.kind');
  assert.notEqual(at, -1, 'build.mjs is missing the fixed Host seam replacement');
  const first = templateAt(buildSource, at + 'replace('.length);
  assert.equal(first.value, SEAM, 'Host seam anchor drifted from the frozen 0d888d70 seam');
  let cursor = first.end;
  while (/\s/.test(buildSource[cursor])) cursor++;
  assert.equal(buildSource[cursor], ',');
  cursor++;
  while (/\s/.test(buildSource[cursor])) cursor++;
  const second = templateAt(buildSource, cursor);
  assert.equal(buildSource[second.end], ')', 'seam replace needs exactly two arguments');
  return second.value;
}

function readTreeBody() {
  const at = buildSource.indexOf('`        const branches = ');
  assert.notEqual(at, -1, 'build.mjs is missing the readTree branch gate');
  const body = templateAt(buildSource, at).value;
  assert.match(body, /SONETTO_FUSED_STDIO === "1" \? \[\] : await workbench\.projectHost\?\.loadBranches\(\)/);
  return body;
}

const seamBody = seamPair();
const branchBody = readTreeBody();
assert.ok(!seamBody.includes('${') && !branchBody.includes('${'));

async function fixture(files) {
  const root = await mkdtemp(join(tmpdir(), 'w4-cutover-'));
  for (const [name, text] of Object.entries(files)) await writeFile(join(root, name), text, 'utf8');
  return root;
}

const seamFixture = await fixture({ 'seam.mjs': `export function boot({ managed, attachmentScope, clientMode, agentService, sonettoWorkbench }) {
  if (managed === undefined) delete process.env.SONETTO_FUSED_STDIO;
  else process.env.SONETTO_FUSED_STDIO = managed;
  const calls = { scope: 0, register: [], accept: undefined, dispose: 0, note: [] };
  const connectionContext = { connectionId: 'fixture', clientMode };
  const scopeSonettoWorkbenchAgent = (base) => { calls.scope++; return { ...base, scoped: true }; };
  const createZCodeAgentConnectionScope = (agent) => ({
    service: { ...agent, onDynamicConversationFrame: (target) => {
      calls.register.push(target);
      return (accept) => { calls.accept = accept; return { dispose: () => { calls.dispose++; } }; };
    } },
    dispose() {},
  });
${seamBody}
  return { calls, observationAgent, connectionScope, lifetime: observationLifetime, workbench };
}
` });
const readTreeFixture = await fixture({ 'read-tree.mjs': `export async function read({ managed, branches }) {
  if (managed === undefined) delete process.env.SONETTO_FUSED_STDIO;
  else process.env.SONETTO_FUSED_STDIO = managed;
  let loads = 0;
  const workbench = { projectHost: { loadBranches: async () => { loads++; return branches; } } };
  const task = { taskId: 'sess_bound', workspacePath: 'C:/ws/bound', title: 'T', createdAt: 1, updatedAt: 2 };
  const tree = { tasks: [
    { taskId: 'sess_bound', workspacePath: 'C:/ws/other', title: 'stale' },
    { taskId: 'other', workspacePath: 'C:/ws/bound', title: 'other' },
  ] };
  const generateTraceId = (id) => 'trace-' + id;
  const outcome = await (async () => {
${branchBody}
  })();
  return { outcome, loads };
}
` });
test.after(async () => {
  await rm(seamFixture, { recursive: true, force: true });
  await rm(readTreeFixture, { recursive: true, force: true });
});

const boot = (await import(pathToFileURL(join(seamFixture, 'seam.mjs')).href)).boot;
const readTree = (await import(pathToFileURL(join(readTreeFixture, 'read-tree.mjs')).href)).read;

function binding(note) {
  return { workspacePath: 'C:/ws/bound', launch: { task: { taskId: 'sess_bound' }, note } };
}

test('受管 SONETTO_FUSED_STDIO=1：原生 agentService，旧 scope 不实例化，ready 只认绑定会话 initial 帧', { timeout: 10000 }, () => {
  const noted = [];
  const agentService = { name: 'native' };
  const { calls, observationAgent, connectionScope, lifetime } = boot({
    managed: '1', attachmentScope: { kind: 'local' }, clientMode: 'desktop-continuous',
    agentService, sonettoWorkbench: binding((event) => noted.push(event)),
  });
  assert.equal(calls.scope, 0, 'managed window must not enter scopeSonettoWorkbenchAgent');
  assert.equal(observationAgent, agentService);
  assert.ok(connectionScope, 'native agent still gets the upstream connection scope');
  assert.deepEqual(calls.register, [{ workspacePath: 'C:/ws/bound' }]);
  const accept = calls.accept;
  for (const wire of [
    { deliveryKind: 'online', topic: 'conversation/sess_bound' },
    { deliveryKind: 'recovery', topic: 'conversation/sess_bound' },
    { deliveryKind: 'initial', topic: 'conversation/sess_other' },
    { topic: 'conversation/sess_bound' },
  ]) accept(wire);
  assert.deepEqual(noted, [], 'ready must ignore non-initial / other-session frames');
  accept({ deliveryKind: 'initial', topic: 'conversation/sess_bound' });
  assert.deepEqual(noted, ['frame']);
  lifetime.abort();
  assert.equal(calls.dispose, 1, 'frame consumer must unregister on lifetime abort');
});

test('未开 flag（含 "0"）：旧覆盖层路径与非绑定行为不变', { timeout: 10000 }, () => {
  for (const managed of [undefined, '0']) {
    const noted = [];
    const { calls, observationAgent, lifetime } = boot({
      managed, attachmentScope: { kind: 'local' }, clientMode: 'desktop-continuous',
      agentService: { name: 'native' }, sonettoWorkbench: binding((event) => noted.push(event)),
    });
    assert.equal(calls.scope, 1, 'unmanaged window keeps the workbench scope');
    assert.equal(observationAgent.scoped, true);
    assert.deepEqual(calls.register, [], 'no managed ready observer without the explicit flag');
    lifetime.abort();
    assert.equal(calls.dispose, 0);
    assert.deepEqual(noted, []);
  }
});

test('受管 readTree 不列子会话；非受管保留既有分支列表', { timeout: 10000 }, async () => {
  const branch = { id: 'branch_1', createdAt: 5 };
  const managed = await readTree({ managed: '1', branches: [branch] });
  assert.equal(managed.loads, 0, 'managed shell must not call projectHost.loadBranches');
  assert.deepEqual(managed.outcome.tasks.map((row) => row.taskId), ['sess_bound', 'other', 'sess_bound']);
  const legacy = await readTree({ managed: undefined, branches: [branch] });
  assert.equal(legacy.loads, 1);
  assert.ok(legacy.outcome.tasks.some((row) => row.taskId === 'branch_1'));
});

async function waitFor(path, timeout = 15000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    if (existsSync(path)) return;
    await new Promise((done) => setTimeout(done, 100));
  }
  throw new Error('timed out waiting for ' + path);
}

async function launchOpen(managed) {
  const root = await mkdtemp(join(tmpdir(), 'w4-open-'));
  const workspace = join(root, 'workspace');
  const nativeWorkspace = join(root, 'native-workspace');
  const profile = join(root, 'profile');
  for (const dir of [workspace, nativeWorkspace, profile, join(profile, 'sess_local')]) await mkdir(dir, { recursive: true });
  const record = join(root, 'launch.json');
  const electronStub = join(root, 'electron-stub.mjs');
  await writeFile(electronStub, [
    "import { writeFileSync } from 'node:fs';",
    'writeFileSync(process.env.W4_STUB_RECORD, JSON.stringify({ argv: process.argv.slice(2), flag: process.env.SONETTO_FUSED_STDIO ?? null }));',
    '',
  ].join('\n'));
  const origin = 'http://127.0.0.1:47601';
  await writeFile(join(profile, 'sess_local', 'project.json'), JSON.stringify({
    project: 'W4 fixture', origin, session: 'sess_local',
  }));
  const settings = join(root, 'workbench.json');
  await writeFile(settings, JSON.stringify({
    electron: process.execPath, app: electronStub, workspace, nativeWorkspace, profile,
    origin, project: 'W4 fixture', model: 'deepseek-v4.1-flash',
  }));
  const env = { ...process.env, W4_STUB_RECORD: record, SONETTO_BACKEND_ENV: '',
    SONETTO_WORKBENCH_PAIRING_TOKEN: '', SONETTO_FUSED_STDIO: managed ? '1' : undefined };
  const child = spawn(process.execPath, [join(here, 'open.mjs'), settings], { cwd: root, env, stdio: 'ignore' });
  const code = await new Promise((done) => child.once('close', done));
  assert.equal(code, 0, 'open.mjs exited non-zero');
  await waitFor(record);
  const launched = JSON.parse(await readFile(record, 'utf8'));
  const bindingFile = JSON.parse(await readFile(join(profile, 'sess_local', 'project.json'), 'utf8'));
  return { root, launched, bindingFile, canonical: await realpath(workspace), native: await realpath(nativeWorkspace) };
}

test('open.mjs：受管打开与 binding 相同的 canonical workspace，非受管沿用既有启动路径', { timeout: 30000 }, async () => {
  const managed = await launchOpen(true);
  assert.equal(managed.launched.flag, '1');
  assert.deepEqual(managed.launched.argv, ['--open-workspace', managed.canonical]);
  assert.equal(managed.bindingFile.workspace, managed.canonical);
  assert.equal(managed.bindingFile.session, 'sess_local');
  await rm(managed.root, { recursive: true, force: true });

  const legacy = await launchOpen(false);
  assert.equal(legacy.launched.flag, null, 'explicit flag must not be enabled by default');
  assert.deepEqual(legacy.launched.argv, ['--open-workspace', legacy.native]);
  assert.equal(legacy.bindingFile.workspace, legacy.canonical);
  await rm(legacy.root, { recursive: true, force: true });
});

const launchReplacements = new Map();
new Function('replace', buildSource.slice(buildSource.indexOf("replace('function loadSonettoWorkbench()'"),
  buildSource.indexOf('const overlay=join(destination')))((from, to) => launchReplacements.set(from, to));
const launchHelpers = launchReplacements.get('function loadSonettoWorkbench()').split('function loadSonettoWorkbench()')[0];
function compiled(deps, body) {
  const js = stripTypeScriptTypes('function fixtureModule(){\n' + body + '\n}', { mode: 'transform' });
  return new Function(...Object.keys(deps), js + '\nreturn fixtureModule()')(...Object.values(deps));
}

test('外部受管工作区：仅 flag=1 + 有效绑定形成单一 predicate，缺失/0 不选受管命令', { timeout: 10000 }, () => {
  const pathKey = (value) => value.replaceAll('\\', '/').replace(/\/+$/, '').toUpperCase();
  const makePredicate = (binding, sonettoPathKey) => compiled({ sonettoPathKey, process }, launchHelpers + '\nreturn sonettoManagedPredicate;')(binding);
  const binding = { workspaceKey: 'C:/WS/BOUND' };
  const saved = process.env.SONETTO_FUSED_STDIO;
  try {
    delete process.env.SONETTO_FUSED_STDIO;
    assert.equal(makePredicate(binding, pathKey), undefined, 'valid binding without flag must not opt in');
    process.env.SONETTO_FUSED_STDIO = '0';
    assert.equal(makePredicate(binding, pathKey), undefined, 'flag 0 must not opt in');
    process.env.SONETTO_FUSED_STDIO = '1';
    assert.equal(makePredicate(undefined, pathKey), undefined, 'flag without a binding must not opt in');
    const predicate = makePredicate(binding, pathKey);
    assert.equal(predicate('C:/ws/bound'), true);
    assert.equal(predicate('C:/ws/bound/sub'), false, 'subdirectories are not managed workspaces');
    assert.equal(predicate('C:/ws/other'), false);
  } finally {
    if (saved === undefined) delete process.env.SONETTO_FUSED_STDIO;
    else process.env.SONETTO_FUSED_STDIO = saved;
  }

  assert.equal(buildSource.split('externalManagedWorkspace: sonettoExternalManaged,').length - 1, 1);
  assert.match(buildSource, /sonettoExternalManaged\?\.\(target\.workspacePath\)/);
  assert.ok(!buildSource.includes('sonettoManagedWorkspace'), 'independent binding-only check must be gone');

  const guardAt = buildSource.indexOf('if (!target.workspaceIdentity?.trim() && target.workspaceKey === target.workspacePath && sonettoExternalManaged?.(target.workspacePath))');
  assert.notEqual(guardAt, -1, 'managed command guard missing');
  const guard = buildSource.slice(guardAt + 'if ('.length, buildSource.indexOf(') {', guardAt));
  const matches = new Function('target', 'sonettoExternalManaged', `return (${guard});`);
  const bound = { workspacePath: 'C:/ws/bound', workspaceKey: 'C:/ws/bound' };
  assert.equal(matches({ ...bound, workspaceKey: 'shared-local-tasks' }, () => true), false);
  assert.ok(!matches(bound, undefined), 'valid binding + flag unset + exact dir must not select the managed command');
  assert.ok(!matches({ workspacePath: 'C:/ws/bound', workspaceIdentity: 'remote:1' }, () => true), 'remote identity never selects the managed App Server');
  assert.equal(matches(bound, () => true), true, 'flag 1 + exact binding sees the managed command candidate');

  const resolverAt = buildSource.indexOf('zcodeAgentCommandResolver: async (target)');
  const managedAt = buildSource.indexOf('supportsStorageStartup: true', resolverAt);
  const missingAt = buildSource.indexOf('sonetto.workbench.app_server_missing', resolverAt);
  assert.ok(managedAt > resolverAt, 'managed App Server command missing');
  assert.ok(missingAt > resolverAt && missingAt < managedAt, 'missing fixed artifact must fail before returning a command');
  assert.ok(!buildSource.slice(resolverAt, managedAt).includes('ZCODE_AGENT_SERVER_COMMAND'), 'managed command must not read env override');
  assert.match(buildSource, /app-server", "server\.mjs"/);
  assert.match(buildSource, /sonetto\.workbench\.app_server_missing/);
});

// Supply the patched native checkout explicitly; no installed desktop or real credential store is used.
const nativeRoot = process.env.SONETTO_TEST_NATIVE_ROOT ?? process.env.SONETTO_V4_CHECKOUT;
test('W6: actual final child environment, pool rejection/retry, and storage Worker handshake',
  { timeout: 25000 }, async (t) => {
  assert.ok(nativeRoot, 'set SONETTO_TEST_NATIVE_ROOT to the matching patched native checkout');
  const src = async (path) => (await readFile(join(nativeRoot, path), 'utf8')).replaceAll('\r\n', '\n');
  // 使用装配器的全部严格替换，包含旧检出的 storage/cwd 归一化。
  const applyOverlay = new Function('source', buildSource.slice(buildSource.indexOf('function replace(from,to)'),
    buildSource.indexOf('const overlay=join(destination'))+'\nreturn source;');
  const host = applyOverlay(await src('packages/desktop/src/host/index.ts'));
  const slice = (s, a, b) => { const at = s.indexOf(a), end = s.indexOf(b, at + a.length);
    assert.ok(at >= 0 && end > at, `missing seam ${a}`); return s.slice(at, end); };
  const pm = await src('packages/services/src/zcode-agent/zcodeAgentProcessManager.ts');
  const node = await src('packages/services/src/node.ts');
  const db = await src('packages/desktop/src/host/database-startup/hostDatabaseStartup.ts');
  const worker = await src('packages/desktop/src/host/database-startup/storagePreparationProcesses.ts');
  const root = await fixture({}); t.after(() => rm(root, { recursive: true, force: true }));
  const workspacePath = join(root, 'bound'), ordinary = join(root, 'ordinary'), resources = join(root, 'electron/resources');
  const server = join(root, 'app-server/server.mjs'), local = join(resources, 'glm/zcode.cjs');
  const helper = join(resources, 'tools/runtime-host/zcode-runtime-host.exe');
  for (const dir of [workspacePath, ordinary, dirname(server), dirname(local), dirname(helper)]) await mkdir(dir, { recursive: true });
  await writeFile(helper, 'fixture (not executed)');
  const hKeys = ['SONETTO_FUSED_PROJECT', 'SONETTO_WORKBENCH_PAIRING_TOKEN', 'SONETTO_FUSED_STDIO'];
  const localKeys = ['OPENAI_API_KEY', 'HTTP_PROXY', 'ZCODE_CUA_PLUGIN_AUTHORITY', 'NODE_OPTIONS', 'ELECTRON_NO_ASAR', 'W6_UNKNOWN_KEY'];
  const observations = `console.log(JSON.stringify({h:${JSON.stringify(hKeys)}.map(k=>!!process.env[k]),
    local:${JSON.stringify(localKeys)}.map(k=>!!process.env[k]), overlay:!!process.env.W6_SETTINGS,
    marker:process.env.PATH==='synthetic-path', coverage:!!process.env.NODE_V8_COVERAGE,
    alternate:!!(process.env.MUSE_PAIRING_TOKEN || process.env.MUSE_HARNESS_WORKER_TOKEN || process.env.SONETTO_WORKBENCH_BINDING), node:process.env.ELECTRON_RUN_AS_NODE==='1'}))`;
  await writeFile(server, observations);
  // Match the default production installer's unconditional import shim, rather than switching to an official binary.
  await writeFile(local, `import(${JSON.stringify(pathToFileURL(server).href)});`);
  const env = { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, TEMP: root, TMP: root,
    PATH: 'synthetic-path', ...Object.fromEntries([...hKeys, ...localKeys].map(k => [k, 'fixture'])),
    SONETTO_FUSED_STDIO: '1', NODE_OPTIONS: '--no-warnings', MUSE_PAIRING_TOKEN: 'fixture', MUSE_HARNESS_WORKER_TOKEN:'fixture' };
  const hostProcess = { env, platform: 'win32', execPath: process.execPath, resourcesPath: resources };
  const sonettoPathKey = p => resolve(p).toUpperCase();
  let binding = { workspaceKey: sonettoPathKey(workspacePath), workspacePath, bindingFile: join(root, 'project.json'), projectHost: {} };
  const defaultCommand = target => ({ command: process.execPath, args: [local], cwd: target.workspacePath,
    env: { ELECTRON_RUN_AS_NODE: '1', sonetto_workbench_binding: 'synthetic' } });
  let serverPresent = true;
  const deps = { process: hostProcess, sonettoPathKey, resolve, join,
    existsSync: p => (p !== server || serverPresent) && existsSync(p), loadSonettoWorkbench: async () => binding,
    belongsToSonettoWorkspace: async (b,p) => b.workspaceKey === sonettoPathKey(p), resolveDefaultZCodeAgentCommand: defaultCommand,
    resolveZCodeAgentSpawnCwd: async p => ({cwd:p.workspacePath}), msg: {}, options: undefined };
  const configure = () => compiled({...deps, sonettoBinding:binding}, launchHelpers + '\nconst sonettoExternalManaged = sonettoManagedPredicate(sonettoBinding);\nreturn ({' +
    slice(host,'              ...(sonettoBinding || sonettoStdioRequested', '              zcodeAgentSpawnFallbackCwd:') + '});');
  const storagePolicy = () => compiled(deps, launchHelpers + '\nreturn ({' + slice(host,'      sessionStoragePolicy:','      publish:') + '}).sessionStoragePolicy;');
  // 命令省略 cwd 时，必须检查启动器真正选中的目录，含失效目标退回受管目录。
  const spawnCwd = await import(pathToFileURL(join(nativeRoot,'packages/services/src/zcode-agent/zcodeAgentSpawnCwd.ts')));
  const missingTarget = join(root,'missing');
  const commandWithoutCwd = {command:process.execPath,args:[local]};
  const resolver = compiled({...deps,sonettoBinding:binding,msg:{agentSpawnFallbackCwd:workspacePath},
    resolveDefaultZCodeAgentCommand:()=>commandWithoutCwd,resolveZCodeAgentSpawnCwd:spawnCwd.resolveZCodeAgentSpawnCwd},
    launchHelpers+'\nconst sonettoExternalManaged=sonettoManagedPredicate(sonettoBinding);\nreturn ({'+
    slice(host,'              ...(sonettoBinding || sonettoStdioRequested','              zcodeAgentSpawnFallbackCwd:')+'});').zcodeAgentCommandResolver;
  await assert.rejects(resolver({workspacePath:missingTarget,workspaceKey:missingTarget}), /read_only/);
  assert.equal((await resolver({workspacePath:ordinary,workspaceKey:ordinary})).command,process.execPath);
  const policy = storagePolicy();
  const shared = () => compiled({ options: {externalManagedWorkspace: compiled(deps, launchHelpers + '\nreturn sonettoManagedPredicate;')(binding)},
    taskIndexRepo:{getProjectRepository:async()=>({hasProjectWorkspace:()=>false})} }, 'return ({' +
    slice(node,'    useSharedTaskRuntime: async (target)', '    prepareProjectExecution,') + '}).useSharedTaskRuntime;');
  let measured, settings = 0, taps = 0;
  const stop = new Error('measurement completed');
  const Manager = compiled({ ...deps, Emitter: class {}, SHARED_TASK_RUNTIME_KEY:'shared-local-tasks',
    resolveWorkspaceKey: p=>p.workspaceIdentity?.trim() || p.workspacePath, getZCodeDataRootDir:()=>ordinary, log(){},
    resolveDefaultZCodeAgentCommand:defaultCommand, wrapZCodeAgentCommandWithStdioTapDevProxy: c=>{taps++;return c;},
    buildZCodeAgentSpawnPreflight:async c=>({args:c.args,cwd:c.cwd}), sanitizeZCodeRuntimeEnv:e=>({...e}),
    ZCODE_RUNTIME_ENV_KEY:'ZCODE_RUNTIME_ENV', resolveZCodeRuntimeEnv:()=> 'test', ZCODE_PREINSTALLED_TOOLS_AVAILABLE_ENV:'W6_TOOLS',
    GEN_UI_OUTPUT_ROOT_ENV:'W6_OUTPUT', GEN_UI_OUTPUT_DIRECTORY:'output', join, getAppConfigDir:()=>root,
    buildAgentWorkspaceIdentityEnv:()=>({}), buildE2EAgentCoverageEnv:()=>({}),
    spawnWindowsRuntimeHost:async ({command,args,cwd,env})=>{
      const r=spawnSync(command,args,{cwd,env,encoding:'utf8',timeout:4000}); assert.equal(r.status,0,r.error?.code);
      measured=JSON.parse(r.stdout); throw stop;
    }}, 'return ' + pm.slice(pm.indexOf('export class ZCodeAgentProcessManager')).replace(/^export /,''));
  const start=()=>new Manager({ commandResolver:configure().zcodeAgentCommandResolver, useSharedTaskRuntime:shared(),
    resolveSpawnEnv:()=>{settings++;return {W6_SETTINGS:'fixture', sOnEtTo_WoRkBeNcH_PaIrInG_ToKeN:'fixture'};} });
  const launch = async (mgr, path) => { measured=null; await assert.rejects(mgr.getClient({workspacePath:path}), e=>e===stop); return measured; };
  const none = localKeys.map(()=>false), every = localKeys.map(()=>true), managed = start();
  const savedCoverage = process.env.NODE_V8_COVERAGE;
  try {
    process.env.NODE_V8_COVERAGE=join(root,'no-coverage');
    assert.deepEqual(await launch(managed,workspacePath), {h:[true,true,true],local:none,overlay:false,marker:false,coverage:false,alternate:false,node:true});
  } finally { if(savedCoverage===undefined) delete process.env.NODE_V8_COVERAGE; else process.env.NODE_V8_COVERAGE=savedCoverage; }
  assert.deepEqual([settings,taps],[0,0]);
  const ordinaryResult={h:[false,false,false],local:every,overlay:true,marker:true,coverage:false,alternate:false,node:true};
  assert.deepEqual(await launch(managed,ordinary),ordinaryResult);
  const pooled={}; managed.processesByWorkspaceKey.set('shared-local-tasks',{ child:{},client:pooled });
  assert.equal(await managed.getClient({workspacePath:ordinary}),pooled);
  serverPresent=false; await assert.rejects(managed.getClient({workspacePath}), /app_server_missing/); serverPresent=true;
  const cmd=await configure().zcodeAgentCommandResolver({workspacePath,workspaceKey:workspacePath});
  env.ZCODE_RUNTIME_HOST_PATH='untrusted.exe'; assert.throws(()=>cmd.externalSpawnEnv(), /runtime_host_unavailable/);
  delete env.ZCODE_RUNTIME_HOST_PATH;
  const checked=spawnSync(process.execPath,[join(here,'../app-server/server.mjs'),'app-server','--stdio'],
    {cwd:workspacePath,env:cmd.externalSpawnEnv(),encoding:'utf8',timeout:4000});
  assert.equal(checked.status,1); assert.match(checked.stderr,/project-bound: binding_missing/);
  assert.deepEqual(checked.stdout.trim().split('\n').map(line=>{const x=JSON.parse(line);return [x.method,x.params.phase]}),
    [['startup/storageState','checking']],'real app-server must report startup then reject without local fallback');
  binding.projectHost=undefined; await assert.rejects(managed.getClient({workspacePath}), /app_server_unconfigured/);
  binding.projectHost={}; assert.equal((await launch(managed,workspacePath)).overlay,false);
  const bound=binding; binding=undefined;
  assert.deepEqual(await launch(start(),workspacePath),ordinaryResult);
  binding=bound; env.SONETTO_FUSED_STDIO='0';
  assert.equal((await launch(start(),ordinary)).alternate,true,'opt-out preserves original ordinary env');
  await assert.rejects(configure().zcodeAgentCommandResolver({workspacePath,workspaceKey:workspacePath}),/read_only/);
  assert.equal((await launch(start(),workspacePath)).alternate,true,'unregistered opt-out target still uses upstream shared allocation');
  binding=undefined; delete env.SONETTO_FUSED_STDIO;
  assert.equal((await launch(start(),ordinary)).marker,true,'standalone local launcher keeps its own PATH');

  binding=bound; env.SONETTO_FUSED_STDIO='1';
  const entry=join(root,'prepare.cjs'); await writeFile(entry, `const send=o=>console.log(JSON.stringify(o));
    if (${JSON.stringify([...hKeys,'MUSE_PAIRING_TOKEN','MUSE_HARNESS_WORKER_TOKEN','SONETTO_WORKBENCH_BINDING'])}.some(k=>process.env[k]) || !process.env.OPENAI_API_KEY) process.exit(23);
    send({method:'startup/storagePath',params:{path:__filename}}); process.stdin.once('data',()=>{send({method:'startup/storagePrepared',params:{}});setTimeout(()=>process.exit(0),50)});`);
  const prepareSessionStorage=compiled({...deps, Worker, realpath, resolvePath:resolve, createInterface,
    statusError:k=>Error(k),zcodeStoragePreparationFrameSchema:{parse:x=>x},
    resolveDefaultZCodeAgentCommand:p=>({...defaultCommand(p),supportsStorageStartup:true,storagePreparationEntry:entry})},
    'return '+worker.slice(worker.indexOf('export async function prepareSessionStorage')).replace(/^export /,''));
  const observed=[]; let prep;
  const create=compiled({getTasksIndexDatabasePath:()=>root,prepareHostStorage:async()=>{},markTasksStoragePrepared(){},
    BASELINE_BUDGET_MS:250, resolveZCodeAgentSpawnCwd:async p=>({cwd:p.workspacePath}),
    StartupDiskSampler:class {async addPath(){} sealBaseline(){} start(){} stop(){} snapshot(){}},
    DatabaseStartupCoordinator:class {constructor(o){prep=o.prepare}updateDisk(){}},
    prepareSessionStorage:async o=>{observed.push(o.cwd);await prepareSessionStorage({...o,signal:AbortSignal.any([o.signal,AbortSignal.timeout(5000)])})}},
    'return '+db.slice(db.indexOf('export function createHostDatabaseStartup')).replace(/^export /,''));
  create({ cwd:root, workingDirectories:[workspacePath,ordinary,ordinary],env:{SONETTO_FUSED_STDIO:'1'},sessionStoragePolicy:policy,
    initializeServices:async()=>observed.push('services') });
  await prep(()=>{}); assert.deepEqual(observed,[ordinary,'services']);
  assert.equal(await policy(workspacePath),'external'); env.SONETTO_FUSED_STDIO='0';
  assert.equal(await policy(workspacePath),'external','running Host keeps its validated startup ownership');
  assert.equal(await storagePolicy()(workspacePath),undefined,'fresh opt-out Host retains local preparation');
});

