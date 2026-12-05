export function modelConfigOptions(current = 'deepseek-v4.1-flash') {
  return [{
    id: 'model', name: '模型', category: 'model', type: 'select', currentValue: current,
    options: [
      { value: 'deepseek-v4.1-flash', name: 'deepseek-v4.1-flash', origin: 'native',
        modelProviderId: 'project-gateway', modelProviderName: 'Project', modelThoughtLevels: ['high'],
        modelDefaultThoughtLevel: 'high' },
      { value: 'deepseek-v4-pro', name: 'deepseek-v4-pro', origin: 'native',
        modelProviderId: 'project-gateway', modelProviderName: 'Project', modelThoughtLevels: ['high'],
        modelDefaultThoughtLevel: 'high' },
    ],
  }];
}

// Workspace catalog for the native ZCode renderer.
// 只读取真实磁盘内容（workspace/.zcode 与 ~/.zcode），不再写死演示插件。
// 保留 workflows/background 两个本地演示能力，供 slash 命令与工作流页使用。
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { homedir } from 'node:os';
import { join } from 'node:path';

const jobs = new Map();
const MANIFEST_CANDIDATES = [
  ['.zcode-plugin', 'plugin.json'],
  ['.claude-plugin', 'plugin.json'],
  ['.codex-plugin', 'plugin.json'],
  ['plugin.json'],
];

function homeDir() {
  return process.env.HOME || process.env.USERPROFILE || homedir();
}

function workspacePaths(workspace) {
  const root = join(workspace, '.zcode');
  return {
    root,
    pluginsDir: join(root, 'plugins'),
    skillsDir: join(root, 'skills'),
    workflowDir: join(root, 'workflows'),
    workflowFile: join(root, 'workflows', 'note-check.md'),
    mcpDir: join(root, 'mcp'),
  };
}

function ensureWorkspaceDirs(workspace) {
  const paths = workspacePaths(workspace);
  mkdirSync(paths.pluginsDir, { recursive: true });
  mkdirSync(paths.skillsDir, { recursive: true });
  mkdirSync(paths.workflowDir, { recursive: true });
  return paths;
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function listDirs(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

function listFiles(dir, suffix) {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(suffix))
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

function frontmatter(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  const front = match?.[1] ?? '';
  const body = match ? text.slice(match[0].length) : text;
  const field = (name) => {
    const line = new RegExp('^' + name + ':\\s*(.+)$', 'm').exec(front);
    return line?.[1]?.trim().replace(/^["']|["']$/g, '');
  };
  return { name: field('name'), description: field('description'), body, front };
}

function readSkillMeta(file, fallbackName) {
  const text = readFileSync(file, 'utf8');
  const meta = frontmatter(text);
  return {
    name: meta.name || fallbackName,
    description: meta.description || '',
    path: file,
    text,
  };
}

function scanSkillsDir(skillsDir, scope, pluginName) {
  return listDirs(skillsDir).flatMap((name) => {
    const file = join(skillsDir, name, 'SKILL.md');
    if (!existsSync(file)) return [];
    try {
      const meta = readSkillMeta(file, name);
      return [{
        id: meta.name,
        name: meta.name,
        description: meta.description,
        path: file,
        scope: pluginName ? 'plugin' : scope === 'user' ? 'user' : 'workspace',
        enabled: true,
        ...(pluginName ? { pluginName } : {}),
        ...(pluginName ? { text: meta.text } : {}),
      }];
    } catch {
      return [];
    }
  });
}

function scanSkills(root, scope, pluginName) {
  return scanSkillsDir(join(root, 'skills'), scope, pluginName);
}

function scanCommands(root) {
  return listFiles(join(root, 'commands'), '.md').map((file) => {
    const full = join(root, 'commands', file);
    const meta = (() => {
      try { return frontmatter(readFileSync(full, 'utf8')); } catch { return {}; }
    })();
    return { name: file.replace(/\.md$/u, ''), description: meta.description || '', path: full };
  });
}

function findManifest(pluginRoot) {
  for (const segments of MANIFEST_CANDIDATES) {
    const file = join(pluginRoot, ...segments);
    if (!existsSync(file)) continue;
    const manifest = readJson(file);
    if (manifest && typeof manifest === 'object') return { manifest, file };
  }
  return null;
}

function manifestMcpServers(manifest) {
  const raw = manifest?.mcpServers ?? manifest?.mcp?.servers ?? manifest?.contributes?.mcpServers;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [];
  return Object.keys(raw);
}

function discoverPlugins(workspace) {
  const roots = [
    { dir: join(workspace, '.zcode', 'plugins'), scope: 'project' },
    { dir: join(homeDir(), '.zcode', 'plugins'), scope: 'user' },
  ];
  const plugins = [];
  for (const { dir, scope } of roots) {
    for (const dirName of listDirs(dir)) {
      const rootPath = join(dir, dirName);
      const found = findManifest(rootPath);
      const manifest = found?.manifest ?? {};
      const name = typeof manifest.name === 'string' && manifest.name ? manifest.name : dirName;
      const skills = scanSkills(rootPath, scope, name);
      const commands = scanCommands(rootPath);
      const mcpServerNames = manifestMcpServers(manifest);
      const plugin = {
        id: name + '@' + (scope === 'project' ? 'local' : 'user'),
        name,
        description: typeof manifest.description === 'string' ? manifest.description : '',
        version: typeof manifest.version === 'string' ? manifest.version : undefined,
        scope,
        rootPath,
        manifestPath: found?.file ?? null,
        skills,
        commands,
        mcpServerNames,
        components: [
          ...(skills.length
            ? [{ kind: 'skill', items: skills.map(({ name: skillName, description }) => ({ name: skillName, description })) }]
            : []),
          ...(commands.length
            ? [{ kind: 'command', items: commands.map(({ name: commandName, description }) => ({ name: commandName, description })) }]
            : []),
          ...(mcpServerNames.length
            ? [{ kind: 'mcp', items: mcpServerNames.map((server) => ({ name: server, description: '' })) }]
            : []),
        ],
      };
      plugins.push(plugin);
    }
  }
  return plugins;
}

function userPluginConfigPath() {
  return join(homeDir(), '.zcode', 'cli', 'config.json');
}

function readUserPluginConfig() {
  const config = readJson(userPluginConfigPath()) ?? {};
  const plugins = config.plugins && typeof config.plugins === 'object' ? config.plugins : {};
  const enabledPlugins = plugins.enabledPlugins && typeof plugins.enabledPlugins === 'object'
    ? plugins.enabledPlugins : {};
  return { config, plugins, enabledPlugins };
}

function writeUserPluginEnabled(pluginId, enabled) {
  const { config, plugins, enabledPlugins } = readUserPluginConfig();
  const next = {
    ...config,
    plugins: { ...plugins, enabledPlugins: { ...enabledPlugins, [pluginId]: enabled === true } },
  };
  const file = userPluginConfigPath();
  mkdirSync(join(homeDir(), '.zcode', 'cli'), { recursive: true });
  writeFileSync(file, JSON.stringify(next, null, 2));
}

function catalogStateFile(workspace) {
  return join(workspace, '.zcode', 'vertin-catalog.json');
}

function readCatalogState(workspace) {
  const parsed = readJson(catalogStateFile(workspace));
  return {
    pluginEnabled: parsed?.pluginEnabled !== false,
    plugins: parsed && typeof parsed.plugins === 'object' && parsed.plugins ? parsed.plugins : {},
  };
}

function writeCatalogState(workspace, state) {
  mkdirSync(join(workspace, '.zcode'), { recursive: true });
  writeFileSync(catalogStateFile(workspace), JSON.stringify(state, null, 2));
}

function pluginEnabled(state, plugin, userConfig = readUserPluginConfig()) {
  if (plugin.scope === 'user') {
    const explicit = userConfig.enabledPlugins[plugin.id];
    return typeof explicit === 'boolean' ? explicit : true;
  }
  const explicit = state.plugins[plugin.id];
  if (typeof explicit === 'boolean') return explicit;
  return state.pluginEnabled !== false;
}

function pluginSummary(workspace, plugin) {
  const state = readCatalogState(workspace);
  const userConfig = readUserPluginConfig();
  return {
    id: plugin.id,
    name: plugin.name,
    ...(plugin.description ? { description: plugin.description } : {}),
    ...(plugin.version ? { version: plugin.version } : {}),
    enabled: pluginEnabled(state, plugin, userConfig),
    source: 'local',
    marketplace: 'local',
    skillRootCount: plugin.skills.length,
    commandRootCount: plugin.commands.length,
    components: plugin.components,
    mcpServerNames: plugin.mcpServerNames,
    rootPath: plugin.rootPath,
    enabledSource: plugin.scope === 'user' ? 'user' : 'workspace',
  };
}

export function pluginOverview(workspace) {
  const plugins = discoverPlugins(workspace);
  const summaries = plugins.map((plugin) => pluginSummary(workspace, plugin));
  const installedPlugins = plugins.map((plugin, index) => {
    const summary = summaries[index];
    const { id, name, description, version, enabled, rootPath, components } = summary;
    return {
    id,
    name,
    marketplace: 'local',
    ...(description ? { description } : {}),
    ...(version ? { version } : {}),
    enabled,
    scope: plugin.scope === 'user' ? 'user' : 'workspace',
    installPath: rootPath,
    componentTypes: [...new Set((components ?? []).map((component) => component.kind))],
  };
  });
  return {
    marketplaces: [{
      id: 'local',
      name: '本机',
      source: { type: 'local' },
      pluginCount: summaries.length,
    }],
    availablePlugins: summaries.map(({ id, name, description, version, components }) => ({
      id,
      name,
      marketplace: 'local',
      ...(description ? { description } : {}),
      ...(version ? { version } : {}),
      installed: true,
      componentTypes: [...new Set((components ?? []).map((component) => component.kind))],
    })),
    installedPlugins,
    restorableBuiltins: [],
    diagnostics: [],
    capability: { supported: true },
  };
}

export function listPlugins(workspace) {
  return {
    plugins: discoverPlugins(workspace).map((plugin) => pluginSummary(workspace, plugin)),
    diagnostics: [],
  };
}

export function setPluginEnabled(workspace, pluginId, enabled) {
  const plugins = discoverPlugins(workspace);
  const plugin = plugins.find((item) => item.id === pluginId || item.name === pluginId)
    ?? plugins[0];
  if (!plugin) throw new Error('没有可用的本机插件');
  if (plugin.scope === 'user') writeUserPluginEnabled(plugin.id, enabled === true);
  else {
    const state = readCatalogState(workspace);
    state.plugins = { ...state.plugins, [plugin.id]: enabled === true };
    writeCatalogState(workspace, state);
  }
  return { plugin: pluginSummary(workspace, plugin), enabled: enabled === true };
}

export function listPluginCatalog(workspace) {
  const state = readCatalogState(workspace);
  const userConfig = readUserPluginConfig();
  const plugins = discoverPlugins(workspace).filter((plugin) => pluginEnabled(state, plugin, userConfig));
  return {
    authority: 'workspace',
    plugins: plugins.map((plugin) => ({
      pluginId: plugin.id,
      name: plugin.name,
      marketplace: 'local',
      description: plugin.description,
      enabled: true,
      conflictingPluginIds: [],
      skillQualifiedNames: plugin.skills.map((skill) => skill.name),
      mcpServerNames: plugin.mcpServerNames,
      subagentNames: [],
    })),
  };
}

export function listSkills(workspace) {
  const plugins = discoverPlugins(workspace);
  const state = readCatalogState(workspace);
  const userConfig = readUserPluginConfig();
  const enabledPluginSkills = plugins
    .filter((plugin) => pluginEnabled(state, plugin, userConfig))
    .flatMap((plugin) => plugin.skills);
  const userSkills = scanSkillsDir(join(homeDir(), '.zcode', 'skills'), 'user');
  const projectSkills = scanSkillsDir(join(workspace, '.zcode', 'skills'), 'project');
  return {
    authority: 'workspace',
    skills: [...enabledPluginSkills, ...projectSkills, ...userSkills]
      .filter((skill, index, all) => all.findIndex((item) => item.path === skill.path) === index)
      .map(({ text, ...skill }) => skill),
  };
}

export function readSkill(workspace) {
  const skills = listSkills(workspace).skills;
  if (skills.length === 0) throw new Error('没有可用的技能');
  return readFileSync(skills[0].path, 'utf8');
}

function parseEnv(value) {
  if (Array.isArray(value)) {
    return Object.fromEntries(value
      .filter((item) => item && typeof item.name === 'string')
      .map((item) => [item.name, String(item.value ?? '')]));
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, String(item)]));
  }
  return {};
}

function readMcpServers(workspace) {
  const sources = [
    { file: join(workspace, '.zcode', 'config.json'), kind: 'zcode' },
    { file: join(homeDir(), '.zcode', 'cli', 'config.json'), kind: 'zcode' },
    { file: join(homeDir(), '.agents', 'mcp.json'), kind: 'agents' },
  ];
  const servers = new Map();
  for (const { file, kind } of sources) {
    const config = readJson(file);
    const raw = kind === 'agents' ? config?.mcpServers : config?.mcp?.servers;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    for (const [name, entry] of Object.entries(raw)) {
      if (!entry || typeof entry !== 'object') continue;
      servers.set(name, { name, ...entry, sourcePath: file });
    }
  }
  return [...servers.values()];
}

function sseJson(text, id) {
  const lines = text.split(String.fromCharCode(10))
    .map((line) => line.replace(String.fromCharCode(13), ''))
    .filter((line) => line.startsWith('data:'));
  for (const line of lines.reverse()) {
    try {
      const value = JSON.parse(line.slice(5).trim());
      if (value && value.id === id) return value;
    } catch { /* 忽略非 JSON 事件 */ }
  }
  return null;
}

async function httpRpc(url, body, sessionId) {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(4000),
  });
  const session = response.headers.get('mcp-session-id') ?? sessionId;
  const type = response.headers.get('content-type') ?? '';
  const text = await response.text();
  const parsed = type.includes('text/event-stream') ? sseJson(text, body.id) : (() => {
    try { return JSON.parse(text); } catch { return null; }
  })();
  return { response, session, parsed };
}

async function probeHttpServer(server) {
  const url = server.url;
  if (!url) return { transport: server.type === 'sse' ? 'sse' : 'http', toolCount: 0, status: 'failed', failureKind: 'tool_list_failed', error: 'MCP URL 缺失' };
  const transport = server.type === 'sse' ? 'sse' : 'http';
  try {
    const init = await httpRpc(url, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    const listed = await httpRpc(url, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }, init.session);
    const tools = Array.isArray(listed.parsed?.result?.tools) ? listed.parsed.result.tools : [];
    return { transport, toolCount: tools.length, status: tools.length > 0 ? 'connected' : 'failed', ...(tools.length > 0 ? {} : { failureKind: 'tool_list_failed' }) };
  } catch (error) {
    return { transport, toolCount: 0, status: 'disconnected', failureKind: 'tool_list_failed', error: String(error) };
  }
}

function askMcpServer(server) {
  return new Promise((resolve) => {
    const command = typeof server.command === 'string' ? server.command : null;
    if (!command && typeof server.url === 'string') {
      void probeHttpServer(server).then(resolve);
      return;
    }
    if (!command) {
      resolve({ transport: 'stdio', toolCount: 0, status: 'failed', failureKind: 'tool_list_failed', error: 'MCP 服务器缺少 command/url' });
      return;
    }
    const args = Array.isArray(server.args) ? server.args.map(String) : [];
    const child = spawn(command, args, {
      cwd: typeof server.cwd === 'string' ? server.cwd : undefined,
      env: { ...process.env, ...parseEnv(server.env) },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const messages = [];
    const rl = createInterface({ input: child.stdout });
    rl.on('line', (line) => {
      try { messages.push(JSON.parse(line)); } catch { /* 非 JSON 行 */ }
    });
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child.kill(); } catch { /* 已退出 */ }
      resolve({ transport: 'stdio', ...result });
    };
    const timer = setTimeout(() => finish({ toolCount: 0, status: 'disconnected', failureKind: 'tool_list_failed', error: 'MCP 连接超时' }), 4000);
    child.on('error', (error) => finish({ toolCount: 0, status: 'failed', failureKind: 'tool_list_failed', error: String(error) }));
    child.on('exit', (code) => {
      if (!settled) finish({ toolCount: 0, status: 'disconnected', failureKind: 'tool_list_failed', error: 'MCP 进程退出 ' + code });
    });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n');
    const wait = setInterval(() => {
      const listed = messages.find((message) => message.id === 2);
      if (!listed) return;
      clearInterval(wait);
      const tools = Array.isArray(listed.result?.tools) ? listed.result.tools : [];
      finish({ toolCount: tools.length, status: tools.length > 0 ? 'connected' : 'failed' });
    }, 50);
    child.on('exit', () => clearInterval(wait));
  });
}

export async function listMcp(workspace) {
  const servers = readMcpServers(workspace);
  const statuses = {};
  for (const server of servers) {
    if (server.enabled === false) {
      statuses[server.name] = { status: 'disabled', transport: server.type === 'http' ? 'http' : server.type === 'sse' ? 'sse' : 'stdio', toolCount: 0, updatedAt: new Date().toISOString() };
      continue;
    }
    const result = await askMcpServer(server);
    statuses[server.name] = { ...result, updatedAt: new Date().toISOString() };
  }
  return { statuses };
}

export async function callMcp(workspace) {
  const servers = readMcpServers(workspace).filter((server) => server.enabled !== false
    && (typeof server.command === 'string' || typeof server.url === 'string'));
  if (servers.length === 0) throw new Error('没有可用的 MCP 服务器');
  const server = servers[0];
  if (typeof server.command !== 'string' && typeof server.url === 'string') {
    const init = await httpRpc(server.url, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    const listed = await httpRpc(server.url, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }, init.session);
    const tool = listed.parsed?.result?.tools?.[0]?.name;
    if (!tool) throw new Error('MCP 服务器没有暴露工具');
    const called = await httpRpc(server.url, {
      jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: tool, arguments: {} },
    }, init.session);
    return called.parsed?.result?.content?.[0]?.text ?? '';
  }
  return new Promise((resolve, reject) => {
    const child = spawn(server.command, Array.isArray(server.args) ? server.args.map(String) : [], {
      cwd: typeof server.cwd === 'string' ? server.cwd : undefined,
      env: { ...process.env, ...parseEnv(server.env) },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const messages = [];
    const rl = createInterface({ input: child.stdout });
    rl.on('line', (line) => {
      try { messages.push(JSON.parse(line)); } catch { /* 非 JSON 行 */ }
    });
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* 已退出 */ }
      reject(new Error('MCP 调用超时'));
    }, 4000);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n');
    const wait = setInterval(() => {
      const listed = messages.find((message) => message.id === 2);
      const tools = Array.isArray(listed?.result?.tools) ? listed.result.tools : null;
      if (!tools) return;
      clearInterval(wait);
      const tool = tools[0]?.name;
      if (!tool) {
        clearTimeout(timer);
        try { child.kill(); } catch { /* 已退出 */ }
        reject(new Error('MCP 服务器没有暴露工具'));
        return;
      }
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: tool, arguments: {} } }) + '\n');
    }, 50);
    const resultWait = setInterval(() => {
      const called = messages.find((message) => message.id === 3);
      if (!called) return;
      clearInterval(resultWait);
      clearTimeout(timer);
      try { child.kill(); } catch { /* 已退出 */ }
      resolve(called.result?.content?.[0]?.text ?? '');
    }, 50);
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

function workflowMeta(file) {
  const text = readFileSync(file, 'utf8');
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(text);
  const front = match?.[1] ?? '';
  const script = match?.[2] ?? text;
  const description = /^description:\s*(.+)$/m.exec(front)?.[1] ?? 'note-check';
  const whenToUse = /^whenToUse:\s*(.+)$/m.exec(front)?.[1];
  return { description, whenToUse, script };
}

function workflowFiles(workspace) {
  const paths = ensureWorkspaceDirs(workspace);
  return listFiles(paths.workflowDir, '.md').map((name) => ({
    name: name.replace(/\.md$/u, ''),
    file: join(paths.workflowDir, name),
  }));
}

export function listWorkflows(workspace, scope = 'project') {
  const paths = ensureWorkspaceDirs(workspace);
  if (scope === 'global') return { workflows: [], invalid: [], dir: paths.workflowDir };
  const workflows = workflowFiles(workspace).flatMap(({ name, file }) => {
    try {
      const meta = workflowMeta(file);
      return [{ name, description: meta.description, whenToUse: meta.whenToUse, scope: 'project', path: file }];
    } catch {
      return [];
    }
  });
  return { workflows, invalid: [], dir: paths.workflowDir };
}

export function getWorkflow(workspace, name) {
  const target = workflowFiles(workspace).find((item) => item.name === name);
  if (!target) return { ok: false, reason: 'not_found' };
  const meta = workflowMeta(target.file);
  return { ok: true, name, path: target.file, scope: 'project',
    meta: { description: meta.description, whenToUse: meta.whenToUse }, script: meta.script };
}

const runs = [];
export function listWorkflowRuns() {
  return { runs: runs.slice(-20) };
}

export function runWorkflow(workspace, name) {
  const target = name ? workflowFiles(workspace).find((item) => item.name === name) : workflowFiles(workspace)[0];
  if (!target) throw new Error('没有可运行的工作流');
  const meta = workflowMeta(target.file);
  const scriptPath = join(workspacePaths(workspace).root, target.name + '.run.mjs');
  writeFileSync(scriptPath, meta.script);
  const run = { runId: 'run-' + randomUUID(), name: target.name, status: 'running',
    createdAt: Date.now(), updatedAt: Date.now(), spentTokens: 0, cwd: workspace };
  runs.push(run);
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [scriptPath], { cwd: workspace, stdio: 'ignore' });
    child.on('exit', (code) => {
      run.status = code === 0 ? 'completed' : 'errored';
      run.updatedAt = Date.now();
      if (code === 0) run.artifacts = [{ id: 'workflow-note', kind: 'file', title: 'workflow-note.txt', version: 1, contentType: 'text/plain' }];
      resolve(run);
    });
    child.on('error', () => { run.status = 'errored'; run.updatedAt = Date.now(); resolve(run); });
  });
}

const listeners = new Set();
export function onBackgroundChange(listener) { listeners.add(listener); }
function notifyBackground() { for (const listener of listeners) listener(); }

export function startBackground(workspace) {
  const id = 'bg-' + createHash('sha256').update(randomUUID()).digest('hex').slice(0, 12);
  const child = spawn(process.execPath, ['-e', `setTimeout(()=>require('node:fs').writeFileSync(${JSON.stringify(join(workspace, 'background-note.txt'))}, 'BACKGROUND-OK\\n'), 60000)`], { stdio: 'ignore' });
  const job = { id, taskKind: 'bash', command: 'write background-note.txt', status: 'running',
    pid: child.pid, startedAt: Date.now(), sessionNote: '原任务后台记录' };
  jobs.set(id, job);
  child.on('exit', (code) => {
    if (job.status === 'running') job.status = code === 0 ? 'completed' : 'failed';
    notifyBackground();
  });
  notifyBackground();
  return job;
}
export function stopBackground(id) {
  const job = id ? jobs.get(id) : [...jobs.values()].find((item) => item.status === 'running');
  if (!job) return null;
  try { process.kill(job.pid); } catch { /* already exited */ }
  job.status = 'stopped';
  notifyBackground();
  return job;
}
export function backgroundJobs() {
  return [...jobs.values()];
}
