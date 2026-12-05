// One-command rebuild of the Vertin native workbench.
// Usage: node rebuild-workbench.mjs [outputRoot]
// Inputs are resolved from env or the defaults below; every path is printed and checked first.
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { RUNTIME_FILES, missingAppServerRuntime, stageAppServer } from '../app-server/stage-app-server.mjs';

const here = import.meta.dirname;
const out = resolve(process.argv[2] ?? process.env.SONETTO_REBUILD_OUT ?? 'D:/Codex/Sonetto/artifacts/vertin-workbench-rebuild-20261124');
const checkout = resolve(process.env.SONETTO_V4_CHECKOUT ?? 'D:/Codex/Sonetto/windows/vertin-zcode-v4-20261124');
const installedApp = resolve(process.env.SONETTO_V4_APP ?? 'D:/Temp/zcode-v4-native-app/source/packages/desktop');
const zcodeInstall = resolve(process.env.SONETTO_ZCODE_INSTALL ?? 'C:/Program Files/ZCode');
const electronDist = resolve(process.env.SONETTO_ELECTRON_DIST ?? 'D:/Temp/sonetto-zcode-desktop-win64-20261122/isolated/electron-v44.7.0-win32-x64');
// app-server 以工作台仓内源码为准；每次重建复制到输出目录，窗口不再依赖被就地编辑的 artifacts 副本。
const appServerSource = resolve(process.env.SONETTO_APP_SERVER_SOURCE ?? join(here, '..', 'app-server'));
const appServer = join(out, 'app-server');
const node = process.env.SONETTO_HARNESS_NODE ?? process.execPath;
const seedWorkspace = resolve(process.env.SONETTO_SEED_WORKSPACE ?? 'D:/Codex/Sonetto/artifacts/vertin-workbench-v1/native-workspace');
const providerRelease = 'config/provider/zcode-builtin.test.json';
const resources = join(out, 'electron', 'resources');

const inputs = { checkout, installedApp, zcodeInstall, electronDist, appServerSource };
for (const [name, path] of Object.entries(inputs)) {
  if (!existsSync(path)) throw new Error(`Missing input ${name}: ${path}`);
}
console.log('output', out);
for (const [name, path] of Object.entries(inputs)) console.log('input', name, path);
for (const required of [
  join(checkout, 'packages/desktop/src/host/index.ts'),
  join(checkout, 'node_modules/tsup/dist/cli-default.js'),
  join(checkout, providerRelease),
  join(installedApp, 'out/host/index.js'),
  join(installedApp, 'out/renderer'),
  join(electronDist, 'electron.exe'),
  join(zcodeInstall, 'resources/glm/zcode.cjs'),
  join(zcodeInstall, 'resources/tools'),
  join(appServerSource, 'server.mjs'),
  join(appServerSource, 'native-catalog.mjs'),
  join(appServerSource, 'template-create.json'),
  join(appServerSource, 'template-frame.json'),
]) {
  if (!existsSync(required)) throw new Error('Missing build input: ' + required);
}
if (existsSync(join(out, 'app', 'source')) || existsSync(join(out, 'electron', 'electron.exe'))) {
  throw new Error('Output already exists, choose a fresh directory: ' + out);
}
// Fail before the expensive overlay build when the selected app-server source cannot stage the
// managed runtime; an old SONETTO_APP_SERVER_SOURCE override is named, never silently forked.
const missingRuntime = missingAppServerRuntime(appServerSource);
if (missingRuntime.length) {
  throw new Error('App-server source lacks managed runtime file(s): ' + missingRuntime.join(', '));
}

console.log('[1/6] build app overlay');
mkdirSync(out, { recursive: true });
const build = spawnSync(node, [join(here, 'build.mjs'), checkout, installedApp, join(out, 'app')], {
  stdio: 'inherit', windowsHide: true, env: { ...process.env, NODE_ENV: 'production' },
});
if (build.status !== 0) throw new Error('build.mjs failed: ' + build.status);

console.log('[2/6] electron bootstrap + copy runtime');
await stageAppServer({ source: appServerSource, destination: appServer, checkout });
const appPackagePath = join(out, 'app', 'source', 'packages', 'desktop', 'package.json');
const appPackageJson = JSON.parse(readFileSync(appPackagePath, 'utf8'));
appPackageJson.main = 'out/main/bootstrap.mjs';
writeFileSync(appPackagePath, JSON.stringify(appPackageJson, null, 2) + String.fromCharCode(10));
writeFileSync(join(out, 'app', 'source', 'packages', 'desktop', 'out', 'main', 'bootstrap.mjs'), [
  "import { app } from 'electron';",
  "import { join } from 'node:path';",
  '',
  '// 与 build.mjs 注入的 ZCODE_ENV=test 对齐，不依赖用户档案有 Active Release。',
  `process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE ??= join(process.resourcesPath, ${JSON.stringify(providerRelease)});`,
  '// 官方 main 的 @arms 依赖在导入阶段就读取 userData；必须在 import 前设好路径。',
  'const userData = process.env.ZCODE_DESKTOP_USER_DATA_DIR;',
  'const sessionData = process.env.ZCODE_DESKTOP_SESSION_DATA_DIR;',
  'if (process.env.ZCODE_DESKTOP_APPLICATION_NAME) app.setName(process.env.ZCODE_DESKTOP_APPLICATION_NAME);',
  "if (userData) app.setPath('userData', userData);",
  "if (sessionData) app.setPath('sessionData', sessionData);",
  "await import('./index.js');",
  '',
].join(String.fromCharCode(10)));
cpSync(electronDist, join(out, 'electron'), { recursive: true, filter: (source) => !source.includes('resources' + requireSep() + 'glm') });
for (const name of ['glm', 'tools', 'preinstalled-entry-shim']) {
  cpSync(join(zcodeInstall, 'resources', name), join(resources, name), { recursive: true });
}
mkdirSync(join(resources, 'config/provider'), { recursive: true });
cpSync(join(checkout, providerRelease), join(resources, providerRelease));

console.log('[3/6] seed native workspace');
if (existsSync(seedWorkspace)) {
  cpSync(seedWorkspace, join(out, 'native-workspace'), { recursive: true, filter: (source) => !source.includes(requireSep() + '.git' + requireSep()) });
  const gitInit = spawnSync('git', ['init'], { cwd: join(out, 'native-workspace'), stdio: 'inherit', windowsHide: true });
  if (gitInit.status !== 0) throw new Error('git init failed');
  spawnSync('git', ['add', '.'], { cwd: join(out, 'native-workspace'), windowsHide: true });
  spawnSync('git', ['-c', 'user.name=Sonetto', '-c', 'user.email=sonetto@local', 'commit', '-m', 'seed native workspace'], { cwd: join(out, 'native-workspace'), stdio: 'inherit', windowsHide: true });
} else {
  mkdirSync(join(out, 'native-workspace'), { recursive: true });
  writeFileSync(join(out, 'native-workspace', 'README.md'), '# native workspace\n');
}
mkdirSync(join(out, 'workspace'), { recursive: true });
mkdirSync(join(out, 'profile'), { recursive: true });

console.log('[4/6] write workbench.json');
writeFileSync(join(out, 'workbench.json'), JSON.stringify({
  origin: 'http://127.0.0.1:47601',
  profile: join(out, 'profile').replaceAll(String.fromCharCode(92), '/'),
  electron: join(out, 'electron', 'electron.exe').replaceAll(String.fromCharCode(92), '/'),
  project: '双端原生工作台',
  model: process.env.SONETTO_REBUILD_MODEL ?? 'deepseek-v4.1-flash',
  app: join(out, 'app', 'source', 'packages', 'desktop').replaceAll(String.fromCharCode(92), '/'),
  workspace: join(out, 'workspace').replaceAll(String.fromCharCode(92), '/'),
  nativeWorkspace: join(out, 'native-workspace').replaceAll(String.fromCharCode(92), '/'),
}, null, 2) + String.fromCharCode(10));

console.log('[5/6] install Harness agent shim + storage handshake');
const install = spawnSync(node, [join(here, 'install-native-agent.mjs'), out, appServer], { stdio: 'inherit', windowsHide: true });
if (install.status !== 0) throw new Error('install-native-agent.mjs failed: ' + install.status);

console.log('[6/6] verify outputs');
const shim = readFileSync(join(out, 'electron', 'resources', 'glm', 'zcode.cjs'), 'utf8');
const appPackage = JSON.parse(readFileSync(join(out, 'app', 'source', 'packages', 'desktop', 'package.json'), 'utf8'));
const mainEntry = String(appPackage.main ?? '');
const checks = {
  'app host bundle': existsSync(join(out, 'app', 'source', 'packages', 'desktop', 'out', 'host', 'index.js')),
  'app bootstrap entry': mainEntry === 'out/main/bootstrap.mjs' && existsSync(join(out, 'app', 'source', 'packages', 'desktop', mainEntry)),
  'app main bundle': existsSync(join(out, 'app', 'source', 'packages', 'desktop', 'out', 'main', 'index.js')),
  'renderer (version matched)': existsSync(join(out, 'app', 'source', 'packages', 'desktop', 'out', 'renderer')),
  'electron binary': existsSync(join(out, 'electron', 'electron.exe')),
  'agent shim points at Harness': shim.includes('server.mjs') && existsSync(join(out, 'electron', 'resources', 'glm', 'zcode.official.cjs')),
  'tools copied': existsSync(join(out, 'electron', 'resources', 'tools', 'ripgrep')),
  'workbench.json': existsSync(join(out, 'workbench.json')),
  'version-matched provider release': readFileSync(join(checkout, providerRelease)).equals(readFileSync(join(resources, providerRelease))),
  'managed app-server runtime': [...RUNTIME_FILES, 'project-gateway.bundle.mjs']
    .every((name) => existsSync(join(appServer, name))),
};
for (const [name, ok] of Object.entries(checks)) {
  console.log((ok ? 'OK   ' : 'FAIL ') + name);
  if (!ok) throw new Error('Verification failed: ' + name);
}
console.log('rebuilt', out);

function requireSep() {
  return process.platform === 'win32' ? String.fromCharCode(92) : '/';
}