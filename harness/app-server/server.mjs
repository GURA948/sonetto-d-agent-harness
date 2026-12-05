// Sonetto Harness app-server prototype: speaks the ZCode v4 Host↔agent NDJSON protocol.
// Templates in template-*.json were captured from the official zcode.cjs app-server (4.0.0/3bc8a247).
// This process is spawned by the ZCode v4 Host as the bundled agent (resources/glm/zcode.cjs),
// and runs twice: as a Worker for --prepare-storage, and as the live app-server otherwise.
import { readFileSync, readdirSync, statSync, mkdirSync, openSync, closeSync, appendFileSync, existsSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { createInterface } from 'node:readline';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { modelConfigOptions, listPlugins, setPluginEnabled, listPluginCatalog, listSkills, readSkill,
  listMcp, callMcp, listWorkflows, getWorkflow, listWorkflowRuns, runWorkflow,
  startBackground, stopBackground, backgroundJobs, pluginOverview, onBackgroundChange } from './native-catalog.mjs';

const here = dirname(fileURLToPath(import.meta.url));

if (process.argv.includes('--prepare-storage')) {
  // 与官方 CLI 一致的独立存储准备握手：Host 以 Worker 运行同一入口并等待 storagePath/Prepared。
  const cwdIndex = process.argv.indexOf('--cwd');
  const cwd = cwdIndex > 0 ? process.argv[cwdIndex + 1] : process.cwd();
  const dbPath = process.env.ZCODE_SESSION_DB_PATH ??
    join(process.env.ZCODE_DATA_BASE_DIR ?? process.env.ZCODE_HOME ?? cwd, '.zcode', 'cli', 'db', 'db.sqlite');
  mkdirSync(dirname(dbPath), { recursive: true });
  closeSync(openSync(dbPath, 'a'));
  process.stdout.write(JSON.stringify({ method: 'startup/storagePath', params: { path: dbPath } }) + String.fromCharCode(10));
  const storageLines = createInterface({ input: process.stdin });
  storageLines.on('line', line => {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (message.method === 'startup/storagePathReady') {
      process.stdout.write(JSON.stringify({ method: 'startup/storagePrepared', params: {} }) + String.fromCharCode(10));
      setTimeout(() => process.exit(0), 50);
    }
  });
} else if (process.env.SONETTO_FUSED_STDIO === '1') {
  // Explicit acceptance-only branch: the bound project H session through the real stdio.
  // Unset stays on the legacy path; this branch never falls through to legacy storage/dispatch.
  const { runProjectBoundStdio } = await import('./project-bound-stdio.mjs');
  await runProjectBoundStdio();
} else {
const templateCreate = JSON.parse(readFileSync(join(here, 'template-create.json'), 'utf8'));
const templateFrame = JSON.parse(readFileSync(join(here, 'template-frame.json'), 'utf8'));
const execFileAsync = promisify(execFile);
const sessions = new Map();              // sessionId -> session state
const topics = new Map();                // topic -> { seq, logEpoch, subs: Set<subscriptionId> }
const subscriptions = new Map();         // subscriptionId -> { topic, ordinal }

const traceFile = process.env.SONETTO_APP_SERVER_TRACE === '0' ? null
  : (process.env.SONETTO_APP_SERVER_TRACE ?? join(here, 'trace.log'));
const trace = traceFile ? (dir, line) => {
  try { appendFileSync(traceFile, dir + ' ' + line + String.fromCharCode(10)); } catch { /* trace is best effort */ }
} : null;
const out = (message) => {
  const line = JSON.stringify(message);
  trace?.('OUT', line);
  process.stdout.write(line + '\n');
};
const respond = (id, result) => out({ id, result });
const respondError = (id, code, message) => out({ id, error: { code, message } });
const notify = (method, params) => out({ method, params });
const now = () => Date.now();
const newEpoch = () => randomUUID().slice(0, 8);
const normalizePath = (value) => String(value ?? '').split(String.fromCharCode(92)).join('/').toLowerCase();

// Host 的协议客户端在 requireStorageStartup=true 时会阻塞所有请求，直到收到本进程的
// startup/storageState phase=ready。官方 CLI 在打开会话库时自发广播，这里按同一 schema 补发。
const storageAttempt = randomUUID();
const storageDatabase = createHash('sha256').update(process.env.ZCODE_SESSION_DB_PATH ?? process.cwd()).digest('hex');
let storageSequence = 0;
const storageState = (phase, extra = {}) => notify('startup/storageState', {
  schemaVersion: 1, attemptId: storageAttempt, sequence: ++storageSequence,
  databaseId: storageDatabase, databaseKind: 'session', phase, elapsedMs: 0, ...extra });
setTimeout(() => {
  storageState('checking', { migration: { kind: 'none', executedCount: 0, committedCount: 0 } });
  storageState('ready', { migration: { kind: 'none', executedCount: 0, committedCount: 0 } });
}, 20);

function ensureTopic(topic) {
  let entry = topics.get(topic);
  if (!entry) { entry = { seq: 0, logEpoch: newEpoch(), subs: new Set() }; topics.set(topic, entry); }
  return entry;
}

function wireFrame(topic, subscriptionId, ordinal, { deliveryKind, payload, fromSeq, toSeq }) {
  return { wireVersion: 3, kind: 'complete', deliveryKind,
    logicalFrameId: subscriptionId + '-lf-' + ordinal, logicalFrameOrdinal: ordinal,
    topic, subscriptionId,
    frame: { topic, subscriptionId, fromSeq, toSeq, sentAt: now(), payload } };
}

function pushTopic(topic, payload, deliveryKind = 'online') {
  const entry = topics.get(topic);
  if (!entry || entry.subs.size === 0) return;
  const fromSeq = entry.seq;
  entry.seq += 1;
  for (const subscriptionId of entry.subs) {
    const sub = subscriptions.get(subscriptionId);
    if (!sub) continue;
    sub.ordinal += 1;
    notify('v4/conversation/frame', wireFrame(topic, subscriptionId, sub.ordinal,
      { deliveryKind, payload, fromSeq, toSeq: entry.seq }));
  }
}

function subscribeTopic(topic) {
  const entry = ensureTopic(topic);
  const subscriptionId = 'sub-' + randomUUID();
  entry.subs.add(subscriptionId);
  subscriptions.set(subscriptionId, { topic, ordinal: 0 });
  return { entry, subscriptionId };
}

function lifecycle(sessionId, state, revision = 1) {
  notify('session/lifecycle/changed', { sessionId, state, generation: 1, revision, lastError: null });
}

// ── 会话持久化：重启后任务仍可恢复（本进程内存态之外的唯一副本）──
const STATE_FILE = process.env.SONETTO_APP_SERVER_STATE ??
  join(process.env.ZCODE_DATA_BASE_DIR ?? here, 'sonetto-app-server-sessions.json');
// Agent 预设由工作台主进程写入；新建原生任务时读取一次并固定到该会话，已有会话不再变。
const PRESET_FILE = process.env.SONETTO_AGENT_PRESET_FILE ?? join(dirname(STATE_FILE), 'agent-preset.json');
function readAgentPreset() {
  try {
    const value = JSON.parse(readFileSync(PRESET_FILE, 'utf8'));
    return value && ['standard', 'minimal'].includes(value.preset) ? value.preset : null;
  } catch { return null; }
}
// app-server 会话与 Harness DSH session 的持久目录一一对应：同一 ZCode 会话的
// 每次执行器回合共享此目录，goal 恢复时据此重开创建目标的那个 DSH session。
const HARNESS_DATA_ROOT = process.env.SONETTO_HARNESS_DATA_ROOT ?? join(dirname(STATE_FILE), 'harness-sessions');
function harnessDataDir(sessionId) {
  const key = createHash('sha256').update(String(sessionId ?? '')).digest('hex').slice(0, 24);
  return join(HARNESS_DATA_ROOT, key);
}
function harnessState(state) {
  if (!state.harness || typeof state.harness !== 'object') state.harness = {};
  if (!('goalSessionId' in state.harness)) state.harness.goalSessionId = null;
  if (!('lastSessionId' in state.harness)) state.harness.lastSessionId = null;
  return state.harness;
}
let saveTimer = null;
const DEFAULT_MODEL = { providerId: process.env.SONETTO_DEFAULT_PROVIDER ?? 'project-gateway',
  modelId: process.env.SONETTO_DEFAULT_MODEL ?? 'deepseek-v4.1-flash' };
function normalizeModel(value) {
  if (!value) return null;
  const providerId = value.providerId ?? value.provider;
  const modelId = value.modelId ?? value.model;
  return providerId && modelId ? { providerId, modelId } : null;
}
function serializeState() {
  return { version: 1, sessions: [...sessions.values()].map(state => ({
    sessionId: state.sessionId, workspace: state.workspace, title: state.title ?? '',
    phase: state.phase ?? 'draft', createdAt: state.createdAt, updatedAt: state.updatedAt,
    parentSessionId: state.parentSessionId ?? null, rows: state.rows, history: state.history ?? [],
    model: state.model ?? null, reasoningLevel: state.reasoningLevel ?? 'high',
    goal: state.goal ?? null, goalOrigin: state.goalOrigin ?? 'user', turnFilePaths: state.turnFilePaths ?? null,
    turnCheckpoints: state.turnCheckpoints ?? null, harness: state.harness ?? null,
    agentPreset: state.agentPreset ?? null,
    followupMode: state.followupMode ?? 'queue',
  })) };
}
function saveStateNow() {
  try {
    mkdirSync(dirname(STATE_FILE), { recursive: true });
    const temp = STATE_FILE + '.tmp';
    writeFileSync(temp, JSON.stringify(serializeState()));
    renameSync(temp, STATE_FILE);
  } catch { /* 持久化失败不阻断协议 */ }
}
function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => { saveTimer = null; saveStateNow(); }, 300);
  saveTimer.unref?.();
}
function restoreSession(entry) {
  const sessionId = String(entry.sessionId ?? '');
  if (!sessionId || sessions.has(sessionId)) return;
  const workspace = entry.workspace ?? { workspacePath: process.cwd(), workspaceKey: process.cwd().toUpperCase() };
  const snapshot = structuredClone(templateCreate);
  snapshot.session.sessionId = sessionId;
  snapshot.session.workspace = workspace;
  snapshot.session.createdAt = entry.createdAt ?? now();
  snapshot.session.updatedAt = entry.updatedAt ?? now();
  snapshot.session.title = entry.title ?? '';
  snapshot.session.status = 'idle';
  const restoredModel = normalizeModel(entry.model) ?? DEFAULT_MODEL;
  snapshot.session.model = restoredModel;
  snapshot.projection.sessionId = sessionId;
  snapshot.projection.status = 'idle';
  snapshot.messages = [];
  snapshot.slashCommands = SLASH_COMMANDS;
  const rows = Array.isArray(entry.rows) ? entry.rows : [];
  const topic = 'conversation/' + sessionId;
  ensureTopic(topic);
  sessions.set(sessionId, { sessionId, workspace, topic, logEpoch: newEpoch(), rev: rows.length,
    phase: entry.phase ?? 'draft', rows, rowCounter: rows.reduce((max, row) => Math.max(max, Number(row.rowId) || 0), 0),
    title: entry.title ?? '', createdAt: entry.createdAt ?? now(), updatedAt: entry.updatedAt ?? now(),
    parentSessionId: entry.parentSessionId ?? null, history: Array.isArray(entry.history) ? entry.history : [],
    model: restoredModel, reasoningLevel: entry.reasoningLevel ?? 'high', sessionSnapshot: snapshot,
    permissions: new Map(), pendingInteractions: [], queue: [], autoDrain: true,
    goal: entry.goal ?? null, goalOrigin: entry.goalOrigin ?? 'user', goalDriverRun: false, pendingGoalResume: false,
    turnFilePaths: entry.turnFilePaths ?? null, turnCheckpoints: entry.turnCheckpoints ?? null,
    harness: entry.harness && typeof entry.harness === 'object' ? {
      goalSessionId: entry.harness.goalSessionId ?? null, lastSessionId: entry.harness.lastSessionId ?? null,
    } : {},
    followupMode: entry.followupMode ?? 'queue', agentPreset: entry.agentPreset ?? null });
}
function loadState() {
  try {
    const saved = JSON.parse(readFileSync(STATE_FILE, 'utf8'));
    for (const entry of saved?.sessions ?? []) restoreSession(entry);
  } catch { /* 首次运行或文件损坏 */ }
}

function sessionSummary(state) {
  return { sessionId: state.sessionId, workspaceId: state.workspace.workspacePath,
    title: state.title ?? '', phase: state.phase ?? 'draft', sessionEnded: false,
    hasBackgroundWork: backgroundJobs().some(job => job.status === 'running'),
    lastActivityAt: state.updatedAt ?? now(), createdAt: state.createdAt ?? now() };
}

function sessionsIndexTopicFor(workspacePath) {
  return 'sessions-index/' + String(workspacePath ?? '');
}

function pushSessionUpserted(state) {
  const topic = sessionsIndexTopicFor(state.workspace.workspacePath);
  if (topics.has(topic)) pushTopic(topic, { kind: 'deltas', deltas: [{ op: 'session.upserted', session: sessionSummary(state) }] });
  scheduleSave();
}

function sessionsIndexSnapshot(snapshot, workspaceId) {
  return { protocolVersion: 1, workspaceId, logEpoch: newEpoch(),
    sessions: [...sessions.values()]
      .filter(state => normalizePath(state.workspace.workspacePath) === normalizePath(workspaceId))
      .map(sessionSummary) };
}

function workspaceConfigSnapshot(workspaceId) {
  return { protocolVersion: 1, workspaceId, logEpoch: newEpoch(),
    config: { configOptions: modelConfigOptions(), slashCommands: SLASH_COMMANDS } };
}

function conversationSnapshot(state, topicEntry) {
  const snapshot = structuredClone(templateFrame.frame.payload.snapshot);
  snapshot.sessionId = state.sessionId;
  snapshot.logEpoch = state.logEpoch;
  snapshot.seq = topicEntry?.seq ?? 0;
  snapshot.revision = state.rev;
  snapshot.rows = { window: state.rows, totalCount: state.rows.length,
    firstRowId: state.rows[0]?.rowId ?? null };
  snapshot.control = { ...snapshot.control, phase: state.phase ?? 'draft',
    canStop: state.phase === 'running' };
  snapshot.availability = availabilityFor(state, state.phase ?? 'draft');
  snapshot.meta = { title: state.title ?? '', titleSource: 'default' };
  snapshot.queue = { items: state.queue ?? [], autoDrain: state.autoDrain !== false };
  snapshot.goal = state.goal ?? null;
  snapshot.backgroundWorks = backgroundProjection();
  snapshot.config = { ...snapshot.config, provider: state.model.providerId, model: state.model.modelId,
    modelSelection: { providerId: state.model.providerId, modelId: state.model.modelId,
      options: { reasoningLevel: state.reasoningLevel ?? 'high' } } };
  return snapshot;
}

function createSession(params) {
  const request = params ?? {};
  const sessionId = request.sessionId ?? 'sess_' + randomUUID();
  const workspace = request.workspace ?? { workspacePath: process.cwd(), workspaceKey: process.cwd().toUpperCase() };
  const snapshot = structuredClone(templateCreate);
  snapshot.session.sessionId = sessionId;
  snapshot.session.workspace = workspace;
  snapshot.session.createdAt = now();
  snapshot.session.updatedAt = now();
  snapshot.session.status = 'idle';
  snapshot.session.title = '';
  snapshot.session.mode = request.mode ?? 'build';
  const requestedSelection = request.modelSelection ?? request.config?.modelSelection ?? null;
  snapshot.session.model = normalizeModel(requestedSelection) ?? normalizeModel(request.model) ?? DEFAULT_MODEL;
  snapshot.projection.sessionId = sessionId;
  snapshot.projection.status = 'idle';
  snapshot.messages = [];
  const topic = 'conversation/' + sessionId;
  ensureTopic(topic);
  const state = { sessionId, workspace, topic, logEpoch: newEpoch(), rev: 0, phase: 'draft',
    rows: [], rowCounter: 0, title: '', createdAt: now(), updatedAt: now(),
    model: snapshot.session.model,
    reasoningLevel: request.config?.thought ?? requestedSelection?.options?.reasoningLevel ?? 'high',
    sessionSnapshot: snapshot,
    permissions: new Map(), pendingInteractions: [], queue: [], autoDrain: true, goal: null, goalOrigin: 'user',
    goalDriverRun: false, harness: { goalSessionId: null, lastSessionId: null },
    agentPreset: request.agentPreset === 'standard' || request.agentPreset === 'minimal'
      ? request.agentPreset : readAgentPreset() };
  sessions.set(sessionId, state);
  lifecycle(sessionId, 'starting');
  setTimeout(() => { state.lifecycle = 'ready'; lifecycle(sessionId, 'ready', 2); }, 30);
  pushSessionUpserted(state);
  scheduleSave();
  return snapshot;
}

function sessionConfig(state) {
  const provider = state.model.providerId;
  const model = state.model.modelId;
  const reasoningLevel = state.reasoningLevel ?? 'high';
  return { modelSelection: { providerId: provider, modelId: model,
    options: { reasoningLevel } }, provider, model, thought: reasoningLevel,
    thoughtLevels: ['high'], followupMode: state.followupMode ?? 'queue', mode: 'build', planEnabled: false };
}
function availabilityFor(state, phase) {
  const done = state.rows.some(row => row.kind === 'assistantText' && row.state === 'complete');
  return {
    fork: done ? { allowed: true } : { allowed: false, reasonCode: 'forkTargetNotStable' },
    compact: done ? { allowed: true } : { allowed: false, reasonCode: 'idleCannotCompact' },
    switchModelConfig: { allowed: true },
    setFollowupMode: { allowed: true },
    queueEdit: { allowed: true },
    sendQueuedNow: phase === 'running' ? { allowed: true } : { allowed: false, reasonCode: 'sendQueuedNowRequiresRunning' },
    pauseGoal: state.goal?.status === 'active' ? { allowed: true } : { allowed: false, reasonCode: 'noGoalToPause' },
    resumeGoal: state.goal?.status !== 'paused' ? { allowed: false, reasonCode: 'noGoalToResume' }
      : (state.goalOrigin === 'harness' && !harnessState(state).goalSessionId
        ? { allowed: false, reasonCode: 'noSession' } : { allowed: true }),
    rewindFiles: done ? { allowed: true } : { allowed: false, reasonCode: 'rewindUnavailable' },
  };
}

function appendRow(state, row) {
  state.rows.push(row);
  state.rev += 1;
  pushTopic(state.topic, { kind: 'deltas', deltas: [{ op: 'row.appended', row }] });
}

// ── Harness 执行器桥 ──
// 真实产出由 Sonetto Harness CLI（harness/run.mjs，DSH SDK + 项目工具）执行；
// 本进程只负责把它的 activity/stream/status 记录投影成原生 v4 行。
// 仓库根相对本文件固定为 ../../；不在代码里写死盘符，Windows 与 Linux 共用同一默认布局。
const REPO_ROOT = resolve(here, '..', '..');
const HARNESS_ROOT = process.env.SONETTO_HARNESS_ROOT ?? join(REPO_ROOT, 'windows', 'vertin-backend-20261124');
const HARNESS_ENV_FILE = process.env.SONETTO_HARNESS_ENV_FILE ??
  (process.platform === 'win32'
    ? join(REPO_ROOT, 'artifacts', 'vertin-workbench-v1', 'gateway.env')
    : join(REPO_ROOT, '.env.harness'));
// app-server 本身由 Electron 的 Node 运行时拉起；DSH CLI 不能跑在 Electron 的 execPath 上
// （实测 STATUS_BREAKPOINT 秒退），执行器一律用系统 node。
function harnessNode() {
  const candidates = process.platform === 'win32'
    ? [process.env.SONETTO_HARNESS_NODE, 'C:/Program Files/nodejs/node.exe', process.env.NODE_BINARY]
    : [process.env.SONETTO_HARNESS_NODE, process.env.NODE_BINARY, '/usr/bin/node', '/usr/local/bin/node'];
  for (const candidate of candidates) if (candidate && existsSync(candidate)) return candidate;
  if (process.versions.electron) {
    throw new Error('SONETTO_HARNESS_NODE 未指向系统 node；不能用 Electron 的 execPath 运行 DSH 执行器。');
  }
  return process.execPath;
}
function harnessEnv() {
  const extra = {};
  if (!process.env.MUSE_LLM_API_KEY) {
    try {
      for (const line of readFileSync(HARNESS_ENV_FILE, 'utf8').split(/\r?\n/)) {
        const match = /^([A-Z0-9_]+)=(.*)$/.exec(line);
        if (match) extra[match[1]] = match[2];
      }
    } catch { /* 通过进程环境提供 MUSE_LLM_* */ }
  }
  return extra;
}

const NATIVE_TOOL_NAMES = { list_project_files: 'Glob', read_project_lines: 'Read',
  search_project_text: 'Grep', edit_project_text: 'Edit',
  create_project_file: 'Write', run_project_test: 'Bash', update_project_todos: 'TodoWrite',
  get_goal: 'GoalRead', create_goal: 'GoalRead', update_goal: 'GoalRead' };
const GOAL_TOOL_NAMES = new Set(['get_goal', 'create_goal', 'update_goal']);
function nativeToolName(name) { return name ? NATIVE_TOOL_NAMES[name] ?? name : name; }
function nativeToolInput(name, rawInput, workspace) {
  const value = rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput) ? rawInput : null;
  if (!value) return rawInput;
  const text = key => typeof value[key] === 'string' ? value[key] : undefined;
  const absolute = path => resolve(workspace, path ?? '');
  if (name === 'list_project_files') {
    const directory = absolute(text('path') ?? '.');
    return { file_path: directory, type: 'directory', cwd: directory,
      parsed_cmd: [{ type: 'list_files' }] };
  }
  if (name === 'search_project_text') {
    const pattern = text('query') ?? '';
    return { pattern, query: pattern, file_path: absolute(text('path') ?? '.'),
      parsed_cmd: [{ type: 'grep', pattern }] };
  }
  if (name === 'read_project_lines') return { file_path: absolute(text('path') ?? ''),
    offset: typeof value.start === 'number' ? value.start : 1,
    limit: typeof value.count === 'number' ? value.count : 50 };
  if (name === 'edit_project_text') return { file_path: absolute(text('path') ?? ''),
    old_string: text('oldText'), new_string: text('newText') };
  if (name === 'create_project_file') return { file_path: absolute(text('path') ?? ''), content: text('text') };
  if (name === 'run_project_test') {
    const args = Array.isArray(value.args) ? value.args.filter(item => typeof item === 'string') : [];
    return { command: [text('command'), ...args].filter(Boolean).join(' '), cwd: absolute(text('directory') ?? '.') };
  }
  return rawInput;
}
function harnessToolOutput(name, text) {
  let result;
  try { result = JSON.parse(text); } catch { return { text }; }
  if (!result || typeof result !== 'object') return { text };
  if (name === 'run_project_test' && typeof result.exitCode === 'number' && typeof result.output === 'string') {
    const output = '退出码 ' + result.exitCode + '\n' + result.output;
    return { text: output, display: { kind: 'bash_output', output, truncated: false } };
  }
  if (name === 'edit_project_text' && typeof result.file === 'string' && typeof result.line === 'number' &&
      typeof result.removed === 'string' && typeof result.inserted === 'string') {
    const oldLines = result.removed.split(/\r?\n/), newLines = result.inserted.split(/\r?\n/);
    return { text: result.file, display: { kind: 'file_diff', filePath: result.file,
      additions: newLines.length, deletions: oldLines.length,
      structuredPatch: [{ oldStart: result.line, newStart: result.line, oldLines: oldLines.length,
        newLines: newLines.length, lines: [...oldLines.map(line => '-' + line), ...newLines.map(line => '+' + line)] }] } };
  }
  if (name === 'read_project_lines' && typeof result.text === 'string') return { text: result.text };
  if (name === 'list_project_files' && Array.isArray(result.entries))
    return { text: result.entries.map(entry => entry.kind === 'directory' ? entry.name + '/' : entry.name).join('\n') };
  if (name === 'search_project_text' && Array.isArray(result.matches))
    return { text: result.matches.map(match => match.file + ':' + match.line + ': ' + match.text).join('\n') };
  if (name === 'create_project_file' && typeof result.file === 'string') return { text: '已写入 ' + result.file };
  return { text };
}

function goalSignature(state) {
  return JSON.stringify({ phase: state.phase, goal: state.goal ? {
    targetId: state.goal.targetId, objective: state.goal.objective, status: state.goal.status,
    iteration: state.goal.iteration } : null });
}
function projectHarnessGoal(state, goal, { run, origin = 'harness' } = {}) {
  const signature = goalSignature(state);
  const previousTarget = state.goal?.targetId ?? null;
  if (!goal) {
    if (!state.goal) return;
    state.goal = null;
    state.goalOrigin = 'user';
    harnessState(state).goalSessionId = null;
  } else {
    const phase = String(goal.phase ?? 'active');
    const status = phase === 'complete' ? 'verified' : phase === 'blocked' ? 'notSatisfied'
      : phase === 'paused' ? 'paused' : 'active';
    const objective = String(goal.objective ?? state.goal?.objective ?? '');
    const nextRounds = Number.isInteger(goal.roundsStarted) ? goal.roundsStarted : (state.goal?.iteration ?? 0);
    const sameTarget = String(goal.id ?? state.goal?.targetId ?? '') === String(previousTarget ?? '');
    state.goal = { targetId: String(goal.id ?? state.goal?.targetId ?? ''), objective,
      summaryTitle: objective.slice(0, 40), timeUsedSeconds: state.goal?.timeUsedSeconds ?? 0,
      activeRunStartedAtMs: status === 'active' ? now() : null, status,
      iteration: sameTarget ? Math.max(nextRounds, state.goal?.iteration ?? 0) : nextRounds,
      verifications: state.goal?.verifications ?? [], iterations: state.goal?.iterations ?? [] };
    if (state.goal.targetId !== previousTarget) {
      state.goalOrigin = origin;
      if (run?.dshSessionId) harnessState(state).goalSessionId = run.dshSessionId;
    }
    if (state.child) state.goalDriverRun = true;
  }
  if (goalSignature(state) !== signature) pushTopic(state.topic, { kind: 'deltas', deltas: [{ op: 'state.updated', patch: {
    goal: state.goal, availability: availabilityFor(state, state.phase) } }] });
  scheduleSave();
}
function applyHarnessGoal(state, text, run) {
  let parsed;
  try { parsed = JSON.parse(text); } catch { return; }
  if (!parsed || typeof parsed !== 'object' || !('goal' in parsed)) return;
  projectHarnessGoal(state, parsed.goal, { run });
}
// run.mjs 在恢复前把 goal 状态机的结果写成结构化记录：goal 必须仍是同一 target，
// phase 必须回到 active，activation 必须 armed；否则回合失败而不是假装恢复。
function applyHarnessGoalResume(state, run, record) {
  if (!record || typeof record !== 'object') return;
  trace?.('GOAL', JSON.stringify({ event: 'goalResume', record }).slice(0, 4000));
  const status = String(record.status ?? '');
  run.goalResumeStatus = status;
  const view = record.after && typeof record.after === 'object' ? record.after : record.before;
  if (!['resumed', 'already-armed'].includes(status)) {
    run.goalResumeError = String(record.message ?? status ?? 'goal resume failed');
    return;
  }
  if (!view || typeof view !== 'object') { run.goalResumeError = 'goal resume returned no goal state'; return; }
  const expected = state.goal?.targetId;
  if (expected && view.id && String(view.id) !== String(expected)) {
    run.goalResumeError = 'goal identity changed during resume: expected ' + expected + ', got ' + view.id;
    return;
  }
  projectHarnessGoal(state, view, { run, origin: 'harness' });
}
function applyHarnessGoalChange(state, run, change) {
  if (!change || typeof change !== 'object') return;
  if (change.operation === 'clear') { projectHarnessGoal(state, null, { run }); return; }
  projectHarnessGoal(state, change.goal, { run });
}
// goal 轮次开始不会产生 durable goal/change；run.mjs 从 goal 来源的
// user/message 里读到 round，投影成 iteration 进度。
function applyHarnessGoalProgress(state, run, progress) {
  if (!state.goal || !progress || typeof progress !== 'object') return;
  if (progress.goalId && String(progress.goalId) !== String(state.goal.targetId)) {
    run.goalResumeError = 'goal round belongs to a different goal: ' + progress.goalId;
    return;
  }
  const round = Number(progress.round);
  if (!Number.isInteger(round) || round <= Number(state.goal.iteration ?? 0)) return;
  state.goal = { ...state.goal, status: 'active', iteration: round, activeRunStartedAtMs: now() };
  pushTopic(state.topic, { kind: 'deltas', deltas: [{ op: 'state.updated', patch: {
    goal: state.goal, availability: availabilityFor(state, state.phase) } }] });
  scheduleSave();
}

function upsertRow(state, rowId, patch) {
  const index = state.rows.findIndex(row => row.rowId === rowId);
  if (index === -1) return;
  state.rows[index] = { ...state.rows[index], ...patch };
  state.rev += 1;
  pushTopic(state.topic, { kind: 'deltas', deltas: [{ op: 'row.upserted', row: state.rows[index] }] });
}

function handleHarnessActivity(state, run, activity) {
  if (!activity || typeof activity !== 'object') return;
  const toolCallId = String(activity.id ?? '');
  if (activity.kind === 'toolStart') {
    const rowId = ++state.rowCounter;
    const input = typeof activity.text === 'string' ? activity.text : '';
    let parsed; try { parsed = JSON.parse(input); } catch { parsed = undefined; }
    run.toolRows.set(toolCallId, { rowId, name: activity.name });
    run.lastTool = { rowId, toolCallId, name: activity.name };
    appendRow(state, { rowId, turnId: run.turnId, productTurnId: run.turnId, entityId: run.turnId,
      createdAt: now(), createdAtSeq: rowId, kind: 'toolCall', assistantResponseId: run.turnId,
      toolCallId, toolName: nativeToolName(activity.name), status: 'running', inputText: input,
      ...(parsed === undefined ? {} : { input: nativeToolInput(activity.name, parsed, state.workspace.workspacePath) }) });
    return;
  }
  if (activity.kind === 'toolEnd') {
    const known = run.toolRows.get(toolCallId);
    if (!known) return;
    run.toolRows.delete(toolCallId);
    const output = harnessToolOutput(known.name, String(activity.text ?? ''));
    upsertRow(state, known.rowId, activity.failed
      ? { status: 'error', output, error: { code: 'tool_failed', message: String(activity.text ?? '').slice(0, 400) } }
      : { status: 'success', output });
    if (!activity.failed && GOAL_TOOL_NAMES.has(known.name)) applyHarnessGoal(state, String(activity.text ?? ''), run);
    return;
  }
  if (activity.kind === 'modelStart') {
    if (run.reasoningRowId) return;
    const rowId = ++state.rowCounter;
    run.reasoningRowId = rowId;
    appendRow(state, { rowId, turnId: run.turnId, productTurnId: run.turnId, entityId: run.turnId,
      createdAt: now(), createdAtSeq: rowId, kind: 'reasoning', assistantResponseId: run.turnId,
      text: '', state: 'streaming' });
    return;
  }
  if (activity.kind === 'modelEnd') {
    if (run.reasoningRowId && run.reasoningText.length === 0) {
      upsertRow(state, run.reasoningRowId, { text: '', state: 'complete' });
    } else if (run.reasoningRowId) {
      upsertRow(state, run.reasoningRowId, { state: 'complete' });
    }
    return;
  }
  if (activity.kind === 'assistantText' && typeof activity.text === 'string') {
    run.finalText = activity.text;
    return;
  }
}
function appendAssistantText(state, run, piece) {
  run.assistantText += piece;
  if (!run.assistantRowId) {
    const rowId = ++state.rowCounter;
    run.assistantRowId = rowId;
    appendRow(state, { rowId, turnId: run.turnId, productTurnId: run.turnId, entityId: run.turnId,
      createdAt: now(), createdAtSeq: rowId, kind: 'assistantText', assistantResponseId: run.turnId,
      text: run.assistantText, state: 'streaming', model: state.model.modelId });
    return;
  }
  upsertRow(state, run.assistantRowId, { text: run.assistantText });
}

function appendReasoningText(state, run, piece) {
  run.reasoningText += piece;
  if (!run.reasoningRowId) {
    const rowId = ++state.rowCounter;
    run.reasoningRowId = rowId;
    appendRow(state, { rowId, turnId: run.turnId, productTurnId: run.turnId, entityId: run.turnId,
      createdAt: now(), createdAtSeq: rowId, kind: 'reasoning', assistantResponseId: run.turnId,
      text: run.reasoningText, state: 'streaming' });
    return;
  }
  upsertRow(state, run.reasoningRowId, { text: run.reasoningText });
}

async function replayHarnessStream(state, run, stream) {
  for (const chunk of Array.isArray(stream) ? stream : []) {
    const texts = Array.isArray(chunk?.texts) ? chunk.texts : [];
    const delays = Array.isArray(chunk?.dt) ? chunk.dt : [];
    const reasoning = chunk?.type === 'reasoning-chunks';
    for (let index = 0; index < texts.length; index += 1) {
      const delay = Math.max(0, Math.min(Number(delays[index] ?? 0), 40));
      if (delay) await new Promise(done => setTimeout(done, delay));
      const piece = String(texts[index] ?? '');
      if (!piece) continue;
      if (reasoning) appendReasoningText(state, run, piece);
      else appendAssistantText(state, run, piece);
    }
  }
}

function raisePermission(state, run, request) {
  if (!request || typeof request !== 'object') return;
  const name = String(request.name ?? '');
  const summary = String(request.summary ?? name).slice(0, 300);
  const toolName = name === 'create_project_file' ? 'Write' : name === 'run_project_test' ? 'Bash' : 'Edit';
  const interactionId = 'int-' + randomUUID();
  const toolCallId = run.lastTool?.toolCallId ?? interactionId;
  // 摘要形如「创建 notes.md」「修改 notes.md\n- 旧\n+ 新」；标题只取首行，正文留详情。
  const head = summary.split(String.fromCharCode(10))[0];
  const detailText = summary.slice(head.length).replace(/^[\r\n]+/, '');
  const entry = { interactionId, kind: 'permission', anchorRowId: run.lastTool?.rowId ?? run.headerId,
    createdAt: now(),
    payload: { kind: 'permission', toolCallId, toolName, summary: head,
      detail: { text: detailText },
      options: [{ optionId: 'allowOnce', label: '允许一次', kind: 'allowOnce' },
        { optionId: 'deny', label: '拒绝', kind: 'deny' }] } };
  state.permissions.set(interactionId, { requestId: String(request.id ?? '') });
  state.pendingInteractions = [...(state.pendingInteractions ?? []), entry];
  pushTopic(state.topic, { kind: 'deltas', deltas: [{ op: 'state.updated',
    patch: { pendingInteractions: state.pendingInteractions } }] });
}

// 冻结候选的 tools.mjs 用「trace 文件 + 决定文件」表达审批；这里把新出现的 permission 事件投影成原生权限卡。
function watchHarnessTrace(state, run, tracePath) {
  if (run.traceWatcher) return;
  run.traceFile = tracePath;
  state.traceFile = tracePath;
  run.traceOffset = 0;
  run.traceWatcher = setInterval(() => {
    let text;
    try { text = readFileSync(tracePath, 'utf8'); } catch { return; }
    if (text.length <= run.traceOffset) return;
    const chunk = text.slice(run.traceOffset);
    run.traceOffset = text.length;
    for (const line of chunk.split(/\r?\n/)) {
      if (!line.trim()) continue;
      let record;
      try { record = JSON.parse(line); } catch { continue; }
      if (record.event === 'permission') raisePermission(state, run, record);
    }
  }, 200);
}

function finishHarnessTurn(state, run, status, text) {
  if (run.finished) return;
  state.goalDriverRun = false;
  run.finished = true;
  if (run.traceWatcher) { clearInterval(run.traceWatcher); run.traceWatcher = null; }
  const finalText = text || run.finalText || run.assistantText;
  const completed = status === 'completed';
  if (!run.assistantRowId && finalText) {
    const rowId = ++state.rowCounter;
    run.assistantRowId = rowId;
    appendRow(state, { rowId, turnId: run.turnId, productTurnId: run.turnId, entityId: run.turnId,
      createdAt: now(), createdAtSeq: rowId, kind: 'assistantText', assistantResponseId: run.turnId,
      text: finalText, state: completed ? 'complete' : 'interrupted', model: state.model.modelId,
      ...(completed ? { actions: { canFork: true, canRetry: true } } : {}) });
  } else if (run.assistantRowId) {
    upsertRow(state, run.assistantRowId, { text: finalText || run.assistantText,
      state: completed ? 'complete' : status === 'failed' ? 'failed' : 'interrupted',
      ...(completed ? { actions: { canFork: true, canRetry: true } } : {}) });
  }
  if (run.reasoningRowId) upsertRow(state, run.reasoningRowId, { state: status === 'failed' ? 'interrupted' : 'complete' });
  for (const known of run.toolRows.values()) upsertRow(state, known.rowId, { status: 'cancelled' });
  run.toolRows.clear();
  const turnState = completed ? 'completedSuccess' : status === 'cancelled' || status === 'interrupted'
    ? 'completedInterrupted' : 'error';
  const headerState = completed ? 'completedSuccess' : status === 'cancelled' || status === 'interrupted'
    ? 'completedInterrupted' : 'failed';
  const baseline = state.turnBaseline;
  const fileResult = turnFileSummary(state, baseline);
  state.turnBaseline = null;
  const fileSummary = fileResult?.summary ?? null;
  if (fileResult) {
    state.turnFilePaths = { ...(state.turnFilePaths ?? {}), [run.turnId]: fileResult.paths };
    const checkpoint = state.turnCheckpoints ??= {};
    const turnCheckpoint = {};
    for (const path of fileResult.paths) {
      const before = baseline?.get(path) ?? null;
      const after = fileResult.after.get(path) ?? null;
      turnCheckpoint[path] = { before, after, beforeHash: before === null ? null : sha256Text(before),
        afterHash: after === null ? null : sha256Text(after) };
    }
    checkpoint[run.turnId] = turnCheckpoint;
    const checkpoints = Object.keys(checkpoint);
    for (const stale of checkpoints.slice(0, Math.max(0, checkpoints.length - 10))) delete checkpoint[stale];
    const paths = Object.keys(state.turnFilePaths);
    for (const stale of paths.slice(0, Math.max(0, paths.length - 20))) delete state.turnFilePaths[stale];
  }
  upsertRow(state, run.headerId, { state: headerState, endedAt: now(),
    ...(completed ? { actions: { canRewindFiles: true } } : {}),
    ...(fileSummary ? { fileChanges: fileSummary } : {}) });
  state.phase = turnState;
  state.updatedAt = now();
  state.sessionSnapshot.session.status = turnState === 'completedSuccess' ? 'completed'
    : turnState === 'error' ? 'error' : 'completed';
  state.sessionSnapshot.session.updatedAt = state.updatedAt;
  state.sessionSnapshot.projection.status = 'idle';
  pushTopic(state.topic, { kind: 'deltas', deltas: [{ op: 'state.updated', patch: { control: {
    ...templateFrame.frame.payload.snapshot.control, phase: turnState, canStop: false },
    availability: availabilityFor(state, turnState) } }] });
  pushSessionUpserted(state);
  if (!run.synthetic) state.history = [...(state.history ?? []), { message: run.text, reply: finalText }].slice(-12);
  if (run.goalResume && !['resumed', 'already-armed'].includes(String(run.goalResumeStatus ?? '')) && state.goal) {
    // The resume turn could not re-arm the persisted goal; keep the UI honest
    // and let the user retry instead of showing an active goal with no driver.
    state.goal = { ...state.goal, status: 'paused', activeRunStartedAtMs: null };
    pushTopic(state.topic, { kind: 'deltas', deltas: [{ op: 'state.updated', patch: {
      goal: state.goal, availability: availabilityFor(state, state.phase) } }] });
    scheduleSave();
  }
  if (state.pendingGoalResume && state.goal?.status === 'active' && !state.child) {
    state.pendingGoalResume = false;
    setImmediate(() => startGoalResume(state));
  }
  setTimeout(() => dequeueNext(state), 30);
  if ((state.pendingInteractions ?? []).length) {
    state.pendingInteractions = [];
    state.permissions.clear();
    pushTopic(state.topic, { kind: 'deltas', deltas: [{ op: 'state.updated',
      patch: { pendingInteractions: [] } }] });
  }
}

function startGoalResume(state) {
  state.pendingGoalResume = false;
  if (!state.goal || state.child || state.phase === 'running') return false;
  if (state.goalOrigin !== 'harness') return false;
  const dshSessionId = harnessState(state).goalSessionId;
  if (!dshSessionId) return false;
  const turnId = randomUUID();
  const headerId = ++state.rowCounter;
  const common = { turnId, productTurnId: turnId, createdAt: now(), createdAtSeq: headerId };
  state.phase = 'running';
  state.updatedAt = now();
  state.stopRequested = false;
  // This run exists only to continue the persisted goal, so a pause may stop it.
  state.goalDriverRun = true;
  state.turnBaseline = workspaceSnapshot(state.workspace.workspacePath);
  state.goal = { ...state.goal, status: 'active', activeRunStartedAtMs: now() };
  state.sessionSnapshot.session.status = 'running';
  state.sessionSnapshot.session.updatedAt = state.updatedAt;
  state.sessionSnapshot.projection.status = 'running';
  appendRow(state, { ...common, rowId: headerId, entityId: turnId, kind: 'turnHeader',
    origin: 'goalContinuation', executionKind: 'agent', state: 'running', startedAt: now() });
  pushTopic(state.topic, { kind: 'deltas', deltas: [{ op: 'state.updated', patch: {
    goal: state.goal,
    availability: availabilityFor(state, 'running'),
    control: { ...templateFrame.frame.payload.snapshot.control, phase: 'running', canStop: true } } }] });
  pushSessionUpserted(state);
  // No user prompt and no create_goal: run.mjs reopens the persisted DSH
  // session and the goal-resume plugin calls ctx.goals.resume in-process.
  // The goal-round-driver then emits the next same-session followup round.
  runHarnessTurn(state, { text: 'Resume the active goal in this session.', turnId, headerId, goalResume: true });
  scheduleSave();
  return true;
}
function runHarnessTurn(state, { text, turnId, headerId, goalResume = false }) {
  const persist = harnessState(state);
  const dshSessionId = goalResume ? persist.goalSessionId : 'dsh-' + turnId;
  const dataDir = harnessDataDir(state.sessionId);
  const run = { turnId, headerId, text, toolRows: new Map(), assistantRowId: null, assistantText: '',
    reasoningRowId: null, reasoningText: '', finalText: '', streamChain: Promise.resolve(), finished: false,
    goalResume, dshSessionId, dataDir, synthetic: goalResume, goalResumeStatus: null };
  if (!dshSessionId) {
    finishHarnessTurn(state, run, 'failed', '目标恢复失败：该目标没有可复用的 DSH session。');
    return;
  }
  let child;
  try {
    const runEntry = join(HARNESS_ROOT, 'harness', 'run.mjs');
    if (!existsSync(runEntry)) throw new Error('Harness 入口不存在: ' + runEntry + '（设置 SONETTO_HARNESS_ROOT）');
    const childEnv = { ...process.env, ...harnessEnv() };
    delete childEnv.ELECTRON_RUN_AS_NODE;
    childEnv.MUSE_HARNESS_WORKBENCH_JOB = '1';
    childEnv.SONETTO_HARNESS_DATA_DIR = dataDir;
    childEnv.SONETTO_HARNESS_SESSION_ID = dshSessionId;
    // 会话里刚接受的模型与思考档位必须进入本轮；只靠进程环境的旧值会让切换停留在界面。
    if (state.model?.modelId) childEnv.MUSE_LLM_MODEL = state.model.modelId;
    childEnv.MUSE_HARNESS_REASONING = state.reasoningLevel ?? 'high';
    if (state.agentPreset) childEnv.MUSE_HARNESS_PROFILE = state.agentPreset;
    if (goalResume) {
      // The persisted DSH session already contains the conversation; recent
      // turns from the app-server would duplicate it.
      delete childEnv.MUSE_HARNESS_RECENT_TURNS;
      delete childEnv.MUSE_HARNESS_COMPACT;
      childEnv.SONETTO_HARNESS_GOAL_RESUME = '1';
      childEnv.SONETTO_HARNESS_GOAL_ID = state.goal?.targetId ?? '';
      childEnv.SONETTO_HARNESS_GOAL_RESUME_ID = turnId;
    } else {
      childEnv.MUSE_HARNESS_RECENT_TURNS = JSON.stringify(state.history ?? []);
    }
    persist.lastSessionId = dshSessionId;
    const args = [runEntry, 'Vertin', state.cwd ?? state.workspace.workspacePath, text, '--chat-events', '--edit'];
    if (goalResume) args.push('--goal-resume');
    args.push('--data-dir', dataDir, '--dsh-session', dshSessionId);
    child = spawn(harnessNode(), args,
      { cwd: HARNESS_ROOT, env: childEnv,
        stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  } catch (error) {
    finishHarnessTurn(state, run, 'failed', '执行器启动失败：' + String(error));
    return;
  }
  state.child = child;
  let outcome;
  createInterface({ input: child.stdout }).on('line', line => {
    let record;
    try { record = JSON.parse(line); } catch { return; }
    if (record.sessionId) {
      run.dshSessionId = String(record.sessionId);
      persist.lastSessionId = run.dshSessionId;
      // A goal created during this run is owned by this DSH session; resume
      // must reopen exactly it.
      if (state.goal && state.goalOrigin === 'harness' && !persist.goalSessionId)
        persist.goalSessionId = run.dshSessionId;
      scheduleSave();
    }
    if (record.goalResume) applyHarnessGoalResume(state, run, record.goalResume);
    if (record.goalChange) applyHarnessGoalChange(state, run, record.goalChange);
    if (record.goalProgress) applyHarnessGoalProgress(state, run, record.goalProgress);
    if (record.activity) handleHarnessActivity(state, run, record.activity);
    if (record.stream) run.streamChain = run.streamChain.then(() => replayHarnessStream(state, run, record.stream));
    if (record.permissionRequest) raisePermission(state, run, record.permissionRequest);
    if (record.trace && record.assistant && !run.traceWatcher) watchHarnessTrace(state, run, record.trace);
    if (record.status) outcome = record;
  });
  createInterface({ input: child.stderr }).on('line', line => trace?.('HARNESS', String(line).slice(0, 600)));
  child.on('error', () => { /* close 事件统一收口 */ });
  child.once('close', () => {
    void (async () => {
      await run.streamChain;
      if (state.child === child) state.child = null;
      finishHarnessTurn(state, run, state.stopRequested ? 'cancelled' : (outcome?.status ?? 'failed'),
        outcome?.text ?? run.finalText ?? run.assistantText);
    })();
  });
}

function queueItemFor(text) {
  const id = 'queue-' + randomUUID();
  return { sourceCommandId: id, queueItemId: id, clientId: 'sonetto', kind: 'sendText', text,
    attachments: [], delivery: { requested: 'queue', admitted: 'queue' },
    order: { admissionSeq: stateSeq++ }, steer: { state: 'notRequested' },
    dispatch: { state: 'queued' }, admittedAt: now() };
}
let stateSeq = 0;
function pushQueue(state) {
  pushTopic(state.topic, { kind: 'deltas', deltas: [{ op: 'state.updated',
    patch: { queue: { items: state.queue ?? [], autoDrain: state.autoDrain !== false } } }] });
}
function dequeueNext(state) {
  if (!state.autoDrain || !(state.queue ?? []).length) return;
  const next = state.queue.shift();
  pushQueue(state);
  sendTextAck(state, { commandId: 'queue-' + next.id, payload: { text: next.text }, clientId: 'queue' });
}
function performCompact(state) {
  const before = Math.round((state.history ?? []).reduce((sum, turn) => sum + turn.message.length + (turn.reply ?? '').length, 0) / 4);
  const rowId = ++state.rowCounter;
  appendRow(state, { rowId, turnId: 'compact-' + randomUUID(), productTurnId: 'compact-' + randomUUID(),
    createdAt: now(), createdAtSeq: rowId, kind: 'timelineMarker',
    marker: { type: 'compact', origin: 'manual', status: 'success', tokensBefore: before, tokensAfter: 0 } });
  state.history = (state.history ?? []).slice(-1);
  pushSessionUpserted(state);
}
function workspacePathOf(params) {
  return params?.workspace?.workspacePath ?? params?.workspacePath
    ?? 'D:/Codex/Sonetto/artifacts/vertin-workbench-v1/native-workspace';
}
function backgroundProjection() {
  return backgroundJobs().filter(job => job.status === 'running').map(job => ({
    workId: job.id, kind: 'bash', title: job.command, status: 'running',
    startedAt: job.startedAt, cancellable: true, anchorRowId: null,
  }));
}
function publishBackground() {
  const works = backgroundProjection();
  for (const state of sessions.values()) {
    if (!state.topic) continue;
    pushTopic(state.topic, { kind: 'deltas', deltas: [{ op: 'state.updated', patch: { backgroundWorks: works } }] });
    pushSessionUpserted(state);
  }
}
function completeLocalTurn(state, envelope, assistantText) {
  const turnId = randomUUID();
  const headerId = ++state.rowCounter;
  const userRowId = ++state.rowCounter;
  const assistantId = ++state.rowCounter;
  const stamp = now();
  const common = { turnId, productTurnId: turnId, createdAt: stamp, createdAtSeq: headerId };
  if (!state.title) state.title = String(envelope.payload?.text ?? '').slice(0, 40);
  appendRow(state, { ...common, rowId: headerId, entityId: turnId, kind: 'turnHeader', origin: 'userInput',
    executionKind: 'agent', sourceCommandId: envelope.commandId, state: 'completedSuccess', startedAt: stamp, endedAt: stamp });
  appendRow(state, { ...common, rowId: userRowId, entityId: turnId + ':user', kind: 'userInput', origin: 'realUser',
    text: String(envelope.payload?.text ?? ''), sourceCommandId: envelope.commandId });
  appendRow(state, { ...common, rowId: assistantId, entityId: turnId + ':assistant', kind: 'assistantText',
    assistantResponseId: turnId, text: assistantText, state: 'complete', model: state.model.modelId });
  state.phase = 'completedSuccess';
  state.updatedAt = stamp;
  pushTopic(state.topic, { kind: 'deltas', deltas: [{ op: 'state.updated', patch: { control: {
    ...templateFrame.frame.payload.snapshot.control, phase: 'completedSuccess', canStop: false,
    sessionEnded: false, stopState: 'idle' } } }] });
  pushSessionUpserted(state);
}
async function localSlash(state, envelope, rawText) {
  const workspace = state.workspace.workspacePath;
  const base = state.rev;
  const accept = () => ({ commandId: envelope.commandId, status: 'accepted', revisionAtDecision: base });
  if (rawText === '/plugin on' || rawText === '/plugin off') {
    const result = setPluginEnabled(workspace, 'vertin-note@local', rawText.endsWith('on'));
    completeLocalTurn(state, envelope, result.enabled ? 'vertin-note 已启用' : 'vertin-note 已停用');
    return accept();
  }
  if (rawText === '/mcp') {
    const text = await callMcp(workspace);
    completeLocalTurn(state, envelope, 'MCP note_status: ' + text);
    return accept();
  }
  if (rawText === '/skill') {
    const body = readSkill(workspace);
    completeLocalTurn(state, envelope, body.includes('SKILL-OK') ? '已加载 vertin-note，回执 SKILL-OK' : 'Skill 缺少回执');
    return accept();
  }
  if (rawText === '/workflow') {
    const run = await runWorkflow(workspace);
    completeLocalTurn(state, envelope, '工作流 note-check ' + run.status + ' ' + run.runId);
    return accept();
  }
  if (rawText === '/background') {
    const job = startBackground(workspace);
    completeLocalTurn(state, envelope, '后台已启动 ' + job.id);
    return accept();
  }
  if (rawText === '/background stop') {
    const job = stopBackground();
    completeLocalTurn(state, envelope, job ? '后台已停止 ' + job.id : '没有运行中的后台任务');
    return accept();
  }
  return null;
}
async function sendTextAck(state, envelope) {
  const payload = envelope.payload ?? {};
  const base = state.rev;
  const rawText = String(payload.text ?? '').trim();
  // 官方 CLI 在 sendText 里解析 slash 命令；这里保持同一入口。
  if (rawText === '/compact' || rawText.startsWith('/compact ')) {
    performCompact(state);
    return { commandId: envelope.commandId, status: 'accepted', revisionAtDecision: base };
  }
  const local = await localSlash(state, envelope, rawText);
  if (local) return local;
  if (rawText === '/goal' || rawText.startsWith('/goal ')) {
    const objective = rawText.replace('/goal', '').trim();
    if (objective) {
      state.goal = { targetId: 'goal-' + randomUUID(), objective, summaryTitle: objective.slice(0, 40),
        timeUsedSeconds: 0, activeRunStartedAtMs: null, status: 'active', iteration: 0,
        verifications: [], iterations: [] };
      state.goalOrigin = 'user';
      pushTopic(state.topic, { kind: 'deltas', deltas: [{ op: 'state.updated', patch: {
        goal: state.goal, availability: availabilityFor(state, state.phase) } }] });
      scheduleSave();
    }
    return { commandId: envelope.commandId, status: 'accepted', revisionAtDecision: base };
  }
  if (state.child) {
    state.queue = [...(state.queue ?? []), queueItemFor(String(payload.text ?? ''))];
    pushQueue(state);
    return { commandId: envelope.commandId, status: 'accepted', revisionAtDecision: base };
  }
  const turnId = randomUUID();
  const headerId = ++state.rowCounter;
  const userRowId = ++state.rowCounter;
  const common = { turnId, productTurnId: turnId, createdAt: now(), createdAtSeq: headerId };
  state.phase = 'running';
  state.updatedAt = now();
  state.stopRequested = false;
  state.turnBaseline = workspaceSnapshot(state.workspace.workspacePath);
  state.sessionSnapshot.session.status = 'running';
  state.sessionSnapshot.session.updatedAt = state.updatedAt;
  state.sessionSnapshot.projection.status = 'running';
  if (!state.title) {
    state.title = String(payload.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 40);
    state.sessionSnapshot.session.title = state.title;
  }
  appendRow(state, { ...common, rowId: headerId, entityId: turnId, kind: 'turnHeader', origin: 'userInput',
    executionKind: 'agent', sourceCommandId: envelope.commandId, state: 'running', startedAt: now() });
  appendRow(state, { ...common, rowId: userRowId, entityId: turnId, kind: 'userInput', origin: 'realUser',
    text: String(payload.text ?? ''), sourceCommandId: envelope.commandId, clientId: envelope.clientId });
  pushTopic(state.topic, { kind: 'deltas', deltas: [{ op: 'state.updated', patch: { control: {
    ...templateFrame.frame.payload.snapshot.control, phase: 'running', canStop: true } } }] });
  pushSessionUpserted(state);
  runHarnessTurn(state, { text: String(payload.text ?? ''), turnId, headerId });
  return { commandId: envelope.commandId, status: 'accepted', revisionAtDecision: base };
}

const SNAPSHOT_SKIP = new Set(['.git', 'node_modules', '.venv', 'dist', 'build', '.next', 'target']);
function workspaceSnapshot(root, rel = '', out = new Map()) {
  let entries;
  try { entries = readdirSync(join(root, rel), { withFileTypes: true }); } catch { return out; }
  for (const entry of entries) {
    if (out.size >= 1500 || SNAPSHOT_SKIP.has(entry.name)) continue;
    const relPath = rel ? rel + '/' + entry.name : entry.name;
    if (entry.isDirectory()) { workspaceSnapshot(root, relPath, out); continue; }
    if (!entry.isFile()) continue;
    try {
      const full = join(root, relPath);
      if (statSync(full).size > 512 * 1024) continue;
      out.set(relPath, readFileSync(full, 'utf8'));
    } catch { /* unreadable/vanished */ }
  }
  return out;
}
function lineCounts(before, after) {
  const oldLines = before === undefined ? [] : before.split(/\r?\n/);
  const newLines = after === undefined ? [] : after.split(/\r?\n/);
  if (before === undefined) return { additions: newLines.length, deletions: 0 };
  if (after === undefined) return { additions: 0, deletions: oldLines.length };
  if (oldLines.length > 600 || newLines.length > 600)
    return { additions: newLines.length, deletions: oldLines.length };
  const dp = new Array(oldLines.length + 1).fill(0);
  for (let i = 1; i <= oldLines.length; i++) {
    let diagonal = 0;
    for (let j = 1; j <= newLines.length; j++) {
      const previous = dp[j];
      dp[j] = oldLines[i - 1] === newLines[j - 1] ? diagonal + 1 : Math.max(dp[j], dp[j - 1]);
      diagonal = previous;
    }
  }
  const common = dp[newLines.length];
  return { additions: newLines.length - common, deletions: oldLines.length - common };
}
function turnFileSummary(state, baseline) {
  if (!baseline) return null;
  const after = workspaceSnapshot(state.workspace.workspacePath);
  const paths = new Set([...baseline.keys(), ...after.keys()]);
  let additions = 0, deletions = 0;
  const changed = [];
  for (const path of paths) {
    if (baseline.get(path) === after.get(path)) continue;
    const counts = lineCounts(baseline.get(path), after.get(path));
    if (counts.additions === 0 && counts.deletions === 0) continue;
    additions += counts.additions;
    deletions += counts.deletions;
    changed.push(path);
  }
  return changed.length ? { summary: { additions, deletions, files: changed.length, state: 'active' }, paths: changed, after } : null;
}

function sha256Text(text) {
  return createHash('sha256').update(String(text)).digest('hex');
}
async function rewindPreview(state, target) {
  const turnId = target?.entityId;
  const checkpoint = turnId ? state.turnCheckpoints?.[turnId] : null;
  if (!checkpoint) {
    const changes = await fileChanges(state, target);
    return { canApply: false, ignoredFiles: [], safeFiles: [],
      unsafeFiles: changes.items.map(item => ({ path: item.path, operationCount: Math.max(1, item.writeCount ?? 1),
        toolNames: item.toolNames ?? [], reason: 'unsupported_checkpoint' })) };
  }
  const root = state.workspace.workspacePath;
  const safeFiles = [], unsafeFiles = [];
  for (const [path, entry] of Object.entries(checkpoint)) {
    let current = null;
    try { current = readFileSync(join(root, path), 'utf8'); } catch { /* missing file */ }
    const hash = current === null ? null : sha256Text(current);
    if (hash !== entry.afterHash) {
      unsafeFiles.push({ path, operationCount: 1, toolNames: ['Write'], reason: 'external_modified',
        ...(current === null ? { currentHash: 'missing' } : { currentHash: hash }) });
    } else {
      safeFiles.push({ path, operationCount: 1, toolNames: ['Write'], action: entry.before === null ? 'delete' : 'restore' });
    }
  }
  return { canApply: safeFiles.length > 0 && unsafeFiles.length === 0, ignoredFiles: [], safeFiles, unsafeFiles };
}
async function fileChanges(state, target) {
  const root = state.workspace.workspacePath;
  const git = args => execFileAsync('git', ['-C', root, ...args], { maxBuffer: 16 * 1024 * 1024, windowsHide: true });
  const status = (await git(['status', '--porcelain', '-z'])).stdout;
  const parts = status.split('\0');
  const items = [];
  let additions = 0, deletions = 0;
  for (let index = 0; index < parts.length; index += 1) {
    const line = parts[index];
    if (!line) continue;
    const x = line[0], y = line[1], path = line.slice(3);
    if (x === '?' && y === '?') {
      let content = '';
      try { content = readFileSync(join(root, path), 'utf8'); } catch { continue; }
      const lines = content.split(/\r?\n/); if (lines.at(-1) === '') lines.pop();
      additions += lines.length;
      items.push({ path, additions: lines.length, deletions: 0, writeCount: 1, toolNames: ['Write'],
        patches: [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: lines.length, lines: lines.map(text => '+' + text) }] });
      continue;
    }
    const diff = (await git(['diff', 'HEAD', '--unified=3', '--', path])).stdout;
    const hunks = []; let current = null;
    for (const diffLine of diff.split('\n')) {
      const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(diffLine);
      if (match) { if (current) hunks.push(current);
        current = { oldStart: +match[1], oldLines: +(match[2] ?? 1), newStart: +match[3], newLines: +(match[4] ?? 1), lines: [] };
        continue; }
      if (!current) continue;
      if (diffLine.startsWith('+++') || diffLine.startsWith('---') || diffLine.startsWith('\\ No newline')) continue;
      if (diffLine[0] === '+' || diffLine[0] === '-' || diffLine[0] === ' ') current.lines.push(diffLine);
    }
    if (current) hunks.push(current);
    const fileAdds = hunks.reduce((sum, hunk) => sum + hunk.lines.filter(diffLine => diffLine[0] === '+').length, 0);
    const fileDels = hunks.reduce((sum, hunk) => sum + hunk.lines.filter(diffLine => diffLine[0] === '-').length, 0);
    additions += fileAdds; deletions += fileDels;
    items.push({ path, additions: fileAdds, deletions: fileDels, writeCount: 1, toolNames: [], patches: hunks });
  }
  const scopedPaths = target?.entityId ? state.turnFilePaths?.[target.entityId] : null;
  if (Array.isArray(scopedPaths)) {
    const scoped = items.filter(item => scopedPaths.includes(item.path));
    return { files: scoped.length, additions: scoped.reduce((sum, item) => sum + (item.additions ?? 0), 0),
      deletions: scoped.reduce((sum, item) => sum + (item.deletions ?? 0), 0), items: scoped };
  }
  return { files: items.length, additions, deletions, items };
}

const SLASH_COMMANDS = [
  { name: 'compact', description: '压缩当前会话上下文', source: 'builtin' },
  { name: 'goal', description: '设置或管理持续目标', inputHint: '<目标描述>', source: 'builtin' },
  { name: 'plugin', description: '启用或停用 vertin-note', inputHint: 'on|off', source: 'custom' },
  { name: 'mcp', description: '调用本机 note MCP', source: 'custom' },
  { name: 'skill', description: '读取 vertin-note Skill', source: 'custom' },
  { name: 'workflow', description: '运行 note-check 工作流', source: 'custom' },
  { name: 'background', description: '启动或停止后台记录', inputHint: 'stop', source: 'custom' },
];

const CAPABILITIES = {
  sessionLifecycleWorkspace: true, sessionWorkspaceRouting: true, sessionDirectorySource: true,
  conversationFileChanges: true, worktreeCwd: true,
};

function sameWorkspace(state, workspaceId) {
  const wanted = normalizePath(workspaceId);
  if (!wanted) return false;
  return normalizePath(state.workspace?.workspacePath) === wanted
    || normalizePath(state.workspace?.workspaceKey) === wanted;
}

function timestampOf(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? numeric : now();
}

function lastOutcome(phase) {
  if (phase === 'completedSuccess') return 'completed';
  if (phase === 'error') return 'error';
  if (phase === 'completedInterrupted') return 'interrupted';
  return undefined;
}

function reconcileSession(sessionId, workspaceId) {
  const state = sessions.get(String(sessionId));
  if (!state || !sameWorkspace(state, workspaceId)) {
    return { sessionId: String(sessionId), exists: false, deleted: false };
  }
  const outcome = lastOutcome(state.phase);
  return { sessionId: state.sessionId, exists: true, deleted: false,
    ...(state.parentSessionId ? { parentSessionId: state.parentSessionId } : {}),
    title: state.title ?? '', titleSource: state.titleSource ?? 'default',
    createdAt: timestampOf(state.createdAt), updatedAt: timestampOf(state.updatedAt),
    ...(outcome ? { lastOutcome: outcome } : {}) };
}

function rowsRangePage(state, beforeRowId, limit) {
  const ordered = [...state.rows].sort((left, right) => Number(left.rowId) - Number(right.rowId));
  const eligible = beforeRowId == null
    ? ordered
    : ordered.filter((row) => Number(row.rowId) < Number(beforeRowId));
  const size = Math.min(200, Math.max(1, Number(limit) || 60));
  const start = Math.max(0, eligible.length - size);
  const entry = ensureTopic(state.topic);
  return { rows: eligible.slice(start), atSeq: entry.seq, atRevision: state.rev,
    atLogEpoch: state.logEpoch, hasMore: start > 0 };
}

async function dispatch(request) {
  const { id, method, params } = request;
  switch (method) {
    case 'runtime/capabilities': return respond(id, CAPABILITIES);
    case 'session/create': return respond(id, createSession(params));
    case 'session/list': return respond(id, { sessions: [...sessions.values()].map(state => ({
      sessionId: state.sessionId, workspace: state.workspace, sessionKind: 'interactive',
      title: state.title ?? '', mode: 'build',
      status: state.phase === 'running' ? 'running' : state.phase === 'error' ? 'error'
        : state.phase === 'completedSuccess' || state.phase === 'completedInterrupted' ? 'completed' : 'idle',
      createdAt: state.createdAt ?? now(), updatedAt: state.updatedAt ?? now() })) });
    case 'session/read': {
      const state = sessions.get(params?.sessionId);
      if (!state) return respond(id, {});
      state.sessionSnapshot.session.updatedAt = state.updatedAt ?? now();
      return respond(id, state.sessionSnapshot);
    }
    case 'session/messages': return respond(id, { messages: [] });
    case 'session/lifecycle/getState': return respond(id, {
      sessionId: params?.sessionId, state: sessions.get(params?.sessionId)?.lifecycle ?? 'ready',
      generation: 1, revision: 2, lastError: null });
    case 'session/lifecycle/ensureReady':
    case 'session/lifecycle/restart': {
      const state = sessions.get(params?.sessionId);
      if (state) state.lifecycle = 'ready';
      return respond(id, { completed: true });
    }
    case 'session/lifecycle/stop': {
      const state = sessions.get(params?.sessionId);
      if (state) state.lifecycle = 'stopped';
      return respond(id, { completed: true });
    }
    case 'workspace/readPresentation': return respond(id, {
      workspace: params?.workspace, mode: 'build', slashCommands: SLASH_COMMANDS });
    case 'workspace/updateOffPeakToolPolicy': return respond(id, {
      workspace: params?.workspace, enabled: params?.enabled === true });
    case 'workspace/updateDynamicWorkflowPolicy': return respond(id, {
      workspace: params?.workspace, enabled: params?.enabled === true });
    case 'workspace/updateInteractionPreferences': return respond(id, {
      workspace: params?.workspace,
      askUserQuestionAutoResolutionEnabled: params?.preferences?.askUserQuestionAutoResolutionEnabled === true,
      snoozedInteractionCount: 0 });
    case 'workspace/updateModelIoPreferences': return respond(id, {
      workspace: params?.workspace,
      fullRetentionEnabled: params?.preferences?.fullRetentionEnabled === true, updatedSessionCount: 0 });
    case 'plugins/list': return respond(id, listPlugins(workspacePathOf(params)));
    case 'plugins/overview': return respond(id, pluginOverview(workspacePathOf(params)));
    case 'plugins/setEnabled': {
      const result = setPluginEnabled(workspacePathOf(params), params?.pluginId, params?.enabled);
      return respond(id, result);
    }
    case 'plugins/listUiSurfaces': return respond(id, { surfaces: [] });
    case 'plugins/referenceCatalog': return respond(id, listPluginCatalog(workspacePathOf(params)));
    case 'skills/referenceCatalog': return respond(id, listSkills(workspacePathOf(params)));
    case 'mcp/list': return respond(id, await listMcp(workspacePathOf(params)));
    case 'workflows/list': return respond(id, listWorkflows(workspacePathOf(params), params?.scope));
    case 'workflows/get': return respond(id, getWorkflow(workspacePathOf(params), params?.name));
    case 'workflows/runs': return respond(id, listWorkflowRuns());
    case 'provider/updateAccountConfig': {
      const providers = params?.providers ?? {};
      return respond(id, { receivedRevision: String(params?.revision ?? ''),
        providerCount: Object.keys(providers).length, status: 'received' });
    }
    case 'provider/refreshRegistry': return respond(id, { refreshed: true });
    case 'v4/conversation/subscribe': {
      const topic = String(params?.topic ?? '');
      if (topic.startsWith('workspace-config/')) {
        const workspaceId = topic.slice('workspace-config/'.length);
        const { entry, subscriptionId } = subscribeTopic(topic);
        const ack = { subscriptionId, mode: 'snapshot', logEpoch: entry.logEpoch };
        setImmediate(() => {
          subscriptions.get(subscriptionId).ordinal += 1;
          notify('v4/conversation/frame', wireFrame(topic, subscriptionId,
            subscriptions.get(subscriptionId).ordinal, { deliveryKind: 'initial',
              payload: { kind: 'snapshot', snapshot: workspaceConfigSnapshot(workspaceId) },
              fromSeq: 0, toSeq: entry.seq }));
        });
        return respond(id, { ack });
      }
      if (topic.startsWith('sessions-index/')) {
        const workspaceId = topic.slice('sessions-index/'.length);
        const { entry, subscriptionId } = subscribeTopic(topic);
        const ack = { subscriptionId, mode: 'snapshot', logEpoch: entry.logEpoch };
        setImmediate(() => {
          subscriptions.get(subscriptionId).ordinal += 1;
          notify('v4/conversation/frame', wireFrame(topic, subscriptionId,
            subscriptions.get(subscriptionId).ordinal, { deliveryKind: 'initial',
              payload: { kind: 'snapshot', snapshot: sessionsIndexSnapshot(null, workspaceId) },
              fromSeq: 0, toSeq: entry.seq }));
        });
        return respond(id, { ack });
      }
      const sessionId = topic.startsWith('conversation/') ? topic.slice('conversation/'.length) : '';
      let state = sessions.get(sessionId);
      if (!state && sessionId) {
        // Host 的 tasks-index 可能保留本进程尚未恢复的历史任务；打开时补一个空会话，避免 unknown conversation。
        createSession({ sessionId, workspace: params?.workspace ?? { workspacePath: process.cwd(),
          workspaceKey: process.cwd().toUpperCase() } });
        state = sessions.get(sessionId);
      }
      if (!state) return respondError(id, -32602, 'unknown conversation');
      const { entry, subscriptionId } = subscribeTopic(topic);
      state.logEpoch = entry.logEpoch;
      const ack = { subscriptionId, mode: 'snapshot', logEpoch: entry.logEpoch,
        openTiming: { version: 1, initialFrameEncodeMs: 1, sessionRuntimeState: 'warm', snapshotRowCount: state.rows.length } };
      setImmediate(() => {
        subscriptions.get(subscriptionId).ordinal += 1;
        notify('v4/conversation/frame', wireFrame(topic, subscriptionId,
          subscriptions.get(subscriptionId).ordinal, { deliveryKind: 'initial',
            payload: { kind: 'snapshot', snapshot: conversationSnapshot(state, entry) },
            fromSeq: 0, toSeq: entry.seq }));
      });
      return respond(id, { ack });
    }
    case 'v4/conversation/resync': {
      const subscriptionId = params?.subscriptionId ?? 'sub-unknown';
      const sub = subscriptions.get(subscriptionId);
      const entry = sub ? topics.get(sub.topic) : null;
      const ack = { subscriptionId, mode: 'snapshot', logEpoch: entry?.logEpoch ?? newEpoch() };
      if (sub && entry) {
        const topic = sub.topic;
        const sessionState = topic.startsWith('conversation/') ? sessions.get(topic.slice('conversation/'.length)) : null;
        const snapshot = topic.startsWith('workspace-config/')
          ? workspaceConfigSnapshot(topic.slice('workspace-config/'.length))
          : topic.startsWith('sessions-index/') ? sessionsIndexSnapshot(topic.slice('sessions-index/'.length))
          : sessionState ? conversationSnapshot(sessionState, entry) : null;
        if (snapshot) setImmediate(() => {
          sub.ordinal += 1;
          notify('v4/conversation/frame', wireFrame(topic, subscriptionId, sub.ordinal, {
            deliveryKind: 'recovery', payload: { kind: 'snapshot', snapshot },
            fromSeq: 0, toSeq: entry.seq }));
        });
      }
      return respond(id, { ack });
    }
    case 'v4/conversation/unsubscribe': {
      const subscriptionId = params?.subscriptionId;
      const sub = subscriptions.get(subscriptionId);
      if (sub) {
        subscriptions.delete(subscriptionId);
        topics.get(sub.topic)?.subs.delete(subscriptionId);
      }
      return respond(id, {});
    }
    case 'v4/conversation/rowsRange': {
      const state = sessions.get(String(params?.sessionId ?? ''));
      if (!state) return respondError(id, -32602, 'unknown session');
      return respond(id, rowsRangePage(state, params?.beforeRowId, params?.limit));
    }
    case 'v4/connection/flow': return respond(id, {});
    case 'v4/commands/query': return respond(id, { results: (params?.commands ?? []).map(key => ({ key, result: 'unknown' })) });
    case 'v4/command': {
      const envelope = params ?? {};
      if (envelope.type === 'resolveInteraction') {
        const payload = envelope.payload ?? {};
        const interactionId = payload.interactionId;
        const optionId = payload.answer?.optionId;
        const owner = [...sessions.values()].find(state => state.permissions?.has(interactionId));
        if (!owner) return respond(id, { commandId: envelope.commandId, status: 'noop',
          reasonCode: 'interaction.gone', revisionAtDecision: 0 });
        const pending = owner.permissions.get(interactionId);
        owner.permissions.delete(interactionId);
        owner.pendingInteractions = (owner.pendingInteractions ?? []).filter(entry => entry.interactionId !== interactionId);
        const approved = optionId === 'allow' || optionId === 'allowOnce';
        try {
          if (owner.traceFile && pending.requestId) {
            writeFileSync(owner.traceFile + '.' + pending.requestId, approved ? 'allowOnce' : 'deny');
          }
        } catch { /* 执行器已退出 */ }
        pushTopic(owner.topic, { kind: 'deltas', deltas: [{ op: 'state.updated',
          patch: { pendingInteractions: owner.pendingInteractions } }] });
        return respond(id, { commandId: envelope.commandId, status: 'accepted', revisionAtDecision: owner.rev,
          result: { type: 'resolveInteraction', resolvedBy: { clientId: envelope.clientId ?? 'desktop', optionId } } });
      }
      if (envelope.type === 'createSession') {
        const payload = envelope.payload ?? {};
        const workspace = envelope.workspace ?? { workspacePath: process.cwd(), workspaceKey: process.cwd().toUpperCase() };
        const snapshot = createSession({ sessionId: payload.sessionId, workspace, mode: 'build' });
        const sessionId = snapshot.session.sessionId;
        const state = sessions.get(sessionId);
        if (payload.firstInput?.text) sendTextAck(state, { commandId: envelope.commandId, payload: payload.firstInput });
        return respond(id, { commandId: envelope.commandId, status: 'accepted', revisionAtDecision: 0,
          result: { type: 'createSession', sessionId } });
      }
      if (envelope.type === 'forkAssistant') {
        const parent = sessions.get(String(envelope.sessionId ?? ''));
        if (!parent) return respondError(id, -32602, 'unknown session');
        const targetCwd = envelope.payload?.targetCwd;
        const childId = targetCwd?.childSessionId ?? ('sess_' + randomUUID());
        const target = envelope.payload?.target ?? {};
        const cutRowId = typeof target.rowId === 'number' ? target.rowId : Infinity;
        const snapshot = createSession({ sessionId: childId, workspace: parent.workspace, mode: 'build' });
        const child = sessions.get(childId);
        if (child) {
          child.parentSessionId = parent.sessionId;
          child.title = parent.title ? parent.title + ' · 分支' : '';
          child.rows = structuredClone(parent.rows.filter(row => row.rowId <= cutRowId));
          child.rowCounter = child.rows.reduce((max, row) => Math.max(max, Number(row.rowId) || 0), 0);
          child.history = structuredClone(parent.history ?? []);
          child.sessionSnapshot.session.title = child.title;
          if (targetCwd?.cwd) {
            child.cwd = targetCwd.cwd;
            const creation = targetCwd.worktreeCreation;
            if (creation) {
              const rowId = ++child.rowCounter;
              child.rows.push({ rowId, turnId: 'worktree-' + randomUUID(), productTurnId: 'worktree-' + randomUUID(),
                createdAt: now(), createdAtSeq: rowId, kind: 'timelineMarker',
                marker: { type: 'worktreeCreated', path: creation.path, sha: creation.sha,
                  ref: creation.ref ?? null, output: String(creation.output ?? '').slice(0, 8000) } });
            }
          }
          pushSessionUpserted(child);
        }
        return respond(id, { commandId: envelope.commandId, status: 'accepted', revisionAtDecision: parent.rev,
          result: { type: 'forkAssistant', sessionId: childId } });
      }
      const state = sessions.get(String(envelope.sessionId ?? ''));
      if (!state) return respondError(id, -32602, 'unknown session');
      if (envelope.type === 'deleteSession') {
        state.stopRequested = true;
        try { state.child?.kill(); } catch { /* 已退出 */ }
        sessions.delete(state.sessionId);
        const entry = topics.get(state.topic);
        if (entry) for (const subscriptionId of [...entry.subs]) {
          subscriptions.delete(subscriptionId); entry.subs.delete(subscriptionId);
        }
        pushTopic(sessionsIndexTopicFor(state.workspace.workspacePath),
          { kind: 'deltas', deltas: [{ op: 'session.removed', sessionId: state.sessionId }] });
        scheduleSave();
        return respond(id, { commandId: envelope.commandId, status: 'accepted', revisionAtDecision: state.rev });
      }
      if (envelope.type === 'setAssistantFeedback') {
        const target = envelope.payload?.target ?? {};
        const feedback = envelope.payload?.feedback ?? null;
        const row = state.rows.find(item => item.rowId === target.rowId);
        if (!row) return respond(id, { commandId: envelope.commandId, status: 'stale',
          reasonCode: 'proto.staleRow', revisionAtDecision: state.rev });
        upsertRow(state, row.rowId, { feedback: feedback ?? undefined });
        return respond(id, { commandId: envelope.commandId, status: 'accepted', revisionAtDecision: state.rev });
      }
      if (envelope.type === 'compact') {
        if (envelope.payload?.managedQueueCompactionVersion !== undefined)
          return respondError(id, -32602, 'managed queue compaction is not supported');
        const before = Math.round((state.history ?? []).reduce((sum, turn) => sum + turn.message.length + (turn.reply ?? '').length, 0) / 4);
        const rowId = ++state.rowCounter;
        appendRow(state, { rowId, turnId: 'compact-' + randomUUID(), createdAt: now(), createdAtSeq: rowId,
          kind: 'timelineMarker', marker: { type: 'compact', origin: 'manual', status: 'success',
            tokensBefore: before, tokensAfter: 0 } });
        state.history = (state.history ?? []).slice(-1);
        pushSessionUpserted(state);
        return respond(id, { commandId: envelope.commandId, status: 'accepted', revisionAtDecision: state.rev });
      }
      if (envelope.type === 'deleteQueueItem') {
        const queueItemId = envelope.payload?.queueItemId;
        const before = (state.queue ?? []).length;
        state.queue = (state.queue ?? []).filter(item => item.queueItemId !== queueItemId);
        pushQueue(state);
        return respond(id, { commandId: envelope.commandId, status: before === state.queue.length ? 'noop' : 'accepted',
          ...(before === state.queue.length ? { reasonCode: 'queue.itemMissing' } : {}), revisionAtDecision: state.rev });
      }
      if (envelope.type === 'reorderQueueItem') {
        if (envelope.payload?.managedQueueReorderVersion !== undefined)
          return respondError(id, -32602, 'managed queue reorder is not supported');
        const { queueItemId, beforeQueueItemId } = envelope.payload ?? {};
        const items = [...(state.queue ?? [])];
        const index = items.findIndex(item => item.queueItemId === queueItemId);
        if (index === -1) return respond(id, { commandId: envelope.commandId, status: 'noop',
          reasonCode: 'queue.itemMissing', revisionAtDecision: state.rev });
        const [moved] = items.splice(index, 1);
        const target = beforeQueueItemId ? items.findIndex(item => item.queueItemId === beforeQueueItemId) : -1;
        items.splice(target < 0 ? items.length : target, 0, moved);
        state.queue = items.map((item, index) => ({ ...item, order: { ...item.order, queuePosition: index } }));
        pushQueue(state);
        return respond(id, { commandId: envelope.commandId, status: 'accepted', revisionAtDecision: state.rev });
      }
      if (envelope.type === 'editQueueItem') {
        if (envelope.payload?.managedQueueEditVersion !== undefined)
          return respondError(id, -32602, 'managed queue edit is not supported');
        const { queueItemId, newText } = envelope.payload ?? {};
        const item = (state.queue ?? []).find(entry => entry.queueItemId === queueItemId);
        if (!item) return respond(id, { commandId: envelope.commandId, status: 'noop',
          reasonCode: 'queue.itemMissing', revisionAtDecision: state.rev });
        item.text = String(newText ?? item.text);
        pushQueue(state);
        return respond(id, { commandId: envelope.commandId, status: 'accepted', revisionAtDecision: state.rev });
      }
      if (envelope.type === 'setAutoDrain') {
        state.autoDrain = envelope.payload?.autoDrain !== false;
        pushQueue(state);
        if (state.autoDrain && !state.child) dequeueNext(state);
        return respond(id, { commandId: envelope.commandId, status: 'accepted', revisionAtDecision: state.rev });
      }
      if (envelope.type === 'sendQueuedNow') {
        if (envelope.payload?.managedQueueCompactionVersion !== undefined)
          return respondError(id, -32602, 'managed queue compaction is not supported');
        if (envelope.payload?.managedQueueSendNowVersion !== undefined)
          return respondError(id, -32602, 'managed queue send-now is not supported');
        const queueItemId = envelope.payload?.queueItemId;
        const item = (state.queue ?? []).find(entry => entry.queueItemId === queueItemId);
        if (!item) return respond(id, { commandId: envelope.commandId, status: 'noop',
          reasonCode: 'queue.itemMissing', revisionAtDecision: state.rev });
        state.queue = state.queue.filter(entry => entry.queueItemId !== queueItemId);
        if (state.child) {
          state.queue = [item, ...state.queue];
          pushQueue(state);
        } else {
          pushQueue(state);
          sendTextAck(state, { commandId: envelope.commandId, payload: { text: item.text }, clientId: 'queue' });
        }
        return respond(id, { commandId: envelope.commandId, status: 'accepted', revisionAtDecision: state.rev });
      }
      if (envelope.type === 'switchModelConfig') {
        const payload = envelope.payload ?? {};
        const selection = payload.modelSelection
          ?? (payload.provider || payload.model ? {
            providerId: payload.provider ?? payload.providerId,
            modelId: payload.model ?? payload.modelId,
            options: { reasoningLevel: payload.thought ?? state.reasoningLevel ?? 'high' },
          } : null);
        if (selection?.providerId && selection?.modelId) {
          state.model = { providerId: selection.providerId, modelId: selection.modelId };
          state.reasoningLevel = selection.options?.reasoningLevel ?? state.reasoningLevel ?? 'high';
          pushTopic(state.topic, { kind: 'deltas', deltas: [{ op: 'state.updated', patch: { config: sessionConfig(state) } }] });
          scheduleSave();
        }
        return respond(id, { commandId: envelope.commandId, status: 'accepted', revisionAtDecision: state.rev });
      }
      if (envelope.type === 'setFollowupMode') {
        const mode = envelope.payload?.mode === 'guide' ? 'guide' : 'queue';
        state.followupMode = mode;
        pushTopic(state.topic, { kind: 'deltas', deltas: [{ op: 'state.updated', patch: { config: sessionConfig(state) } }] });
        scheduleSave();
        return respond(id, { commandId: envelope.commandId, status: 'accepted', revisionAtDecision: state.rev });
      }
      if (envelope.type === 'sendGoalCommand') {
        const text = String(envelope.payload?.text ?? '').trim();
        const objective = text.replace(/^\/goal\s*/, '').trim();
        if (objective) {
          state.goal = { targetId: 'goal-' + randomUUID(), objective,
            summaryTitle: objective.slice(0, 40), timeUsedSeconds: 0,
            activeRunStartedAtMs: null, status: 'active', iteration: 0,
            verifications: [], iterations: [] };
          state.goalOrigin = 'user';
          pushTopic(state.topic, { kind: 'deltas', deltas: [{ op: 'state.updated', patch: {
            goal: state.goal, availability: availabilityFor(state, state.phase) } }] });
          scheduleSave();
        }
        return respond(id, { commandId: envelope.commandId, status: 'accepted',
          revisionAtDecision: state.rev });
      }
      if (envelope.type === 'pauseGoal' || envelope.type === 'resumeGoal') {
        if (!state.goal) return respond(id, { commandId: envelope.commandId, status: 'rejected',
          reasonCode: envelope.type === 'pauseGoal' ? 'goal.noActiveGoal' : 'goal.noPausedGoal',
          revisionAtDecision: state.rev });
        if (envelope.type === 'resumeGoal' && state.goalOrigin === 'harness' && !harnessState(state).goalSessionId) {
          return respond(id, { commandId: envelope.commandId, status: 'rejected',
            reasonCode: 'goal.noSession', revisionAtDecision: state.rev });
        }
        if (envelope.type === 'pauseGoal' && state.goalOrigin === 'harness' && state.goalDriverRun && state.child) {
          // DSH goal rounds live in the harness child process; killing it is the only truthful stop.
          state.stopRequested = true;
          try { state.child.kill(); } catch { /* 已退出 */ }
        }
        state.goal = { ...state.goal, status: envelope.type === 'pauseGoal' ? 'paused' : 'active' };
        if (envelope.type === 'pauseGoal') state.pendingGoalResume = false;
        if (envelope.type === 'resumeGoal' && state.goalOrigin === 'harness' && !state.child) {
          // 原生原地恢复：不建新目标、不跑 create_goal，重开创建目标的 DSH session 并 re-arm。
          if (!startGoalResume(state)) {
            state.goal = { ...state.goal, status: 'paused', activeRunStartedAtMs: null };
            pushTopic(state.topic, { kind: 'deltas', deltas: [{ op: 'state.updated', patch: {
              goal: state.goal, availability: availabilityFor(state, state.phase) } }] });
            scheduleSave();
            return respond(id, { commandId: envelope.commandId, status: 'rejected',
              reasonCode: 'goal.resumeFailed', revisionAtDecision: state.rev });
          }
          return respond(id, { commandId: envelope.commandId, status: 'accepted', revisionAtDecision: state.rev });
        }
        if (envelope.type === 'resumeGoal' && state.goalOrigin === 'harness' && state.child) {
          // 暂停刚发出时旧执行器可能还没 close；挂起，等它收口后再原地恢复。
          state.pendingGoalResume = true;
        }
        pushTopic(state.topic, { kind: 'deltas', deltas: [{ op: 'state.updated', patch: {
          goal: state.goal, availability: availabilityFor(state, state.phase) } }] });
        scheduleSave();
        return respond(id, { commandId: envelope.commandId, status: 'accepted', revisionAtDecision: state.rev });
      }
      if (envelope.type === 'applyFileRewind') {
        if(envelope.payload?.managedPreviewId!==undefined) return respond(id,{commandId:envelope.commandId,
          status:'rejected',reasonCode:'managed_rewind_requires_bound_project',revisionAtDecision:state.rev});
        const target = envelope.payload?.target;
        const preview = await rewindPreview(state, target);
        if (!preview.canApply) {
          return respond(id, { commandId: envelope.commandId, status: 'accepted', revisionAtDecision: state.rev,
            result: { type: 'applyFileRewind', applied: false, preview, response: 'No file could be safely rewound.' } });
        }
        const root = state.workspace.workspacePath;
        try {
          for (const entry of preview.safeFiles) {
            const full = join(root, entry.path);
            if (entry.action === 'delete') unlinkSync(full);
            else {
              const checkpoint = state.turnCheckpoints?.[target.entityId]?.[entry.path];
              if (!checkpoint) throw new Error('checkpoint disappeared: ' + entry.path);
              writeFileSync(full, checkpoint.before, 'utf8');
            }
          }
        } catch (error) {
          return respond(id, { commandId: envelope.commandId, status: 'accepted', revisionAtDecision: state.rev,
            result: { type: 'applyFileRewind', applied: false, preview,
              response: 'File rewind failed: ' + String(error?.message ?? error) } });
        }
        const header = state.rows.find(row => row.kind === 'turnHeader' &&
          (row.entityId === target.entityId || row.turnId === target.entityId));
        if (header) {
          const actions = { ...(header.actions ?? {}) };
          delete actions.canRewindFiles;
          upsertRow(state, header.rowId, { fileChanges: { ...(header.fileChanges ?? {}), state: 'reverted' }, actions });
        }
        state.turnCheckpoints?.[target.entityId] && delete state.turnCheckpoints[target.entityId];
        scheduleSave();
        return respond(id, { commandId: envelope.commandId, status: 'accepted', revisionAtDecision: state.rev,
          result: { type: 'applyFileRewind', applied: true, preview, response: 'Restored files from the turn checkpoint.' } });
      }
      if (envelope.type === 'cancelBackgroundWork') {
        stopBackground(envelope.payload?.workId);
        publishBackground();
        return respond(id, { commandId: envelope.commandId, status: 'accepted', revisionAtDecision: state.rev });
      }
      if (envelope.type === 'startSavedWorkflow') {
        const found = getWorkflow(state.workspace.workspacePath, envelope.payload?.name);
        if (!found.ok) return respond(id, { commandId: envelope.commandId, status: 'rejected',
          reasonCode: 'fault.command.savedWorkflowStartRejected.not_found', revisionAtDecision: state.rev });
        const run = await runWorkflow(state.workspace.workspacePath);
        completeLocalTurn(state, { ...envelope, payload: { text: '运行工作流 note-check' } },
          '工作流 note-check 已完成，回执 WORKFLOW-OK。');
        return respond(id, { commandId: envelope.commandId, status: 'accepted', revisionAtDecision: state.rev,
          result: { type: 'startSavedWorkflow', runId: run.runId, toolCallId: 'launch-' + randomUUID() } });
      }
      if (envelope.type === 'sendText') {
        if (envelope.payload?.managedQueueIdleEditObservation !== undefined)
          return respondError(id, -32602, 'managed queue idle append is not supported');
        return respond(id, await sendTextAck(state, envelope));
      }
      if (envelope.type === 'stop') {
        state.stopRequested = true;
        state.pendingGoalResume = false;
        if (state.child) {
          try { state.child.kill(); } catch { /* 已退出 */ }
        }
        state.queue = [];
        state.phase = 'completedInterrupted';
        pushTopic(state.topic, { kind: 'deltas', deltas: [{ op: 'state.updated', patch: { control: {
          ...templateFrame.frame.payload.snapshot.control, phase: 'completedInterrupted', canStop: false },
          queue: { items: [], autoDrain: state.autoDrain !== false } } }] });
        pushSessionUpserted(state);
        scheduleSave();
        return respond(id, { commandId: envelope.commandId, status: 'accepted', revisionAtDecision: state.rev });
      }
      return respond(id, { commandId: envelope.commandId, status: 'accepted', revisionAtDecision: state.rev });
    }
    case 'v4/conversation/fileRewindPreview': {
      const state = sessions.get(String(params?.sessionId ?? ''));
      if (!state) return respondError(id, -32602, 'unknown session');
      return respond(id, await rewindPreview(state, params?.target));
    }
    case 'v4/conversation/fileChanges': {
      const state = sessions.get(String(params?.sessionId ?? ''));
      if (!state) return respondError(id, -32602, 'unknown session');
      return respond(id, await fileChanges(state, params?.target));
    }
    case 'v4/conversation/plans': return respond(id, { plans: [], atSeq: 0, atLogEpoch: newEpoch() });
    case 'v4/conversation/usage': return respond(id, { usage: [] });
    case 'v4/usage/stats': return respond(id, { ranges: [] });
    case 'v4/sessionsIndex/reconcile': {
      const ids = Array.isArray(params?.sessionIds) ? params.sessionIds.slice(0, 256) : [];
      return respond(id, { sessions: ids.map((sessionId) => reconcileSession(sessionId, params?.workspaceId)) });
    }
    case 'session/subscribe': return respond(id, {});
    default: return respondError(id, -32601, 'Method not found: ' + method);
  }
}

const lines = createInterface({ input: process.stdin });
loadState();
onBackgroundChange(publishBackground);
lines.on('line', (line) => {
  trace?.('IN', line);
  let request;
  try { request = JSON.parse(line); } catch { return; }
  if (!request || typeof request.method !== 'string') return;
  void Promise.resolve(dispatch(request)).catch((error) => {
    respondError(request.id, -32603, error instanceof Error ? error.message : String(error));
  });
});
}
