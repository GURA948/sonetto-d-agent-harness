import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { HarnessNotification, RunResult } from '@deepseek-ai/dsh-sdk-client';
import type { ConversationHost } from './conversation.js';
import type { RunInput } from './dsh-host.js';
import { dshSessionEvent } from './dsh-chat-events.js';
/** Isolated rc.5 candidate behind the unchanged H ConversationHost seam: one pinned CLI/SDK entry pair,
 * one single-process, same-UID trusted trial root, no rc.1 fallback, no old muse plugins, no fork/preview claims.
 * It does not claim resistance to concurrent local modification of the trial root. */
export const CANDIDATE_PROFILE = 'sonetto-assistant-hubs', CANDIDATE_ROOT_MARKER = '.sonetto-hubs-candidate.json', CANDIDATE_ROOT_VERSION = 2;
export const PINNED_DSH_BIN_SHA256 = '36f86742e0c3cc1c3b2dbaa6582ee00b0c37bc4f5a190f7531b5303bf3efb6d9';
export const PINNED_RC5_SDK_SHA256 = 'ff9f352d4c3bff284790279199e3a8a10b9c5cbc531e7732b29dc76568ad05bd';
const MANAGED_DIRS = ['data', 'dsh-home', 'workspace', 'runtime-home', 'tmp'] as const;
const PARENT_ENV_KEYS = ['PATH', 'SystemRoot', 'WINDIR', 'PATHEXT', 'LANG', 'LC_ALL', 'TZ'] as const;
const SQLITE_FILES = ['state.sqlite', 'state.sqlite-wal', 'state.sqlite-shm', 'state.sqlite-journal'] as const;

export class DshCandidateHostError extends Error {
  constructor(readonly code: string, message: string, options?: { cause?: unknown }) { super(message, options); this.name = 'DshCandidateHostError'; }
}
/** The rc.5 public options this candidate passes; `launch` is deliberately absent. */
export interface CandidateSdkOptions {
  dshBin: string; profile: string; patches: string[]; dshHome: string; processCwd: string;
  env: NodeJS.ProcessEnv; requestTimeoutMs: number; cwd: string; provider: string; model: string;
}
export interface CandidateSession { run(input: RunInput, options?: { onNotification?: (value: HarnessNotification) => void }): Promise<RunResult>; }
export interface CandidateHarness { start(): Promise<void>; session(id: string): CandidateSession; resumeSession(id: string): Promise<CandidateSession>; close(): Promise<void>; }
export interface CandidateSdkModule { DeepSeekHarness: new (options: CandidateSdkOptions) => CandidateHarness; }
export interface DshCandidateHostOptions {
  root: string; dshBin: string; sdkModule: string; provider: string; model: string; profile?: string; patches?: string[];
  /** Read-only named-profile files bound by content; prepared by tests/trusted callers, never scanned recursively. */
  profileFiles?: string[];
  requestTimeoutMs?: number; turnTimeoutMs?: number; startTimeoutMs?: number; closeTimeoutMs?: number;
  /** Explicit synthetic entry seam only; managed root vars cannot be overridden. */
  extraEnvironment?: NodeJS.ProcessEnv;
  initialise?: boolean; // first use only; a matching marker reopens without it
  loadSdk?: (moduleUrl: string) => Promise<CandidateSdkModule>; // synthetic entry seam; production imports the pin
}
export interface CandidatePlan {
  root: string; dshBin: string; sdkModule: string; profile: string;
  sdkOptions: CandidateSdkOptions; turnTimeoutMs: number; startTimeoutMs: number; closeTimeoutMs: number;
}
interface BoundFile { path: string; sha256: string; }
interface RootIdentity {
  profile: string; provider: string; model: string; patches: BoundFile[]; profileFiles: BoundFile[];
  dshBinSha256: string; sdkSha256: string;
}
interface RootMarker extends RootIdentity { kind: string; version: number; trialOnly: boolean; root: string; createdAt: string; }
interface OwnedHarness { harness: CandidateHarness; closing?: Promise<boolean>; }

function fail(code: string, message: string, cause?: unknown): never { throw new DshCandidateHostError(code, message, cause === undefined ? undefined : { cause }); }
function samePath(a: string, b: string): boolean { return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b; }
function sha256File(path: string, code: string): string {
  try { if (!statSync(path).isFile()) fail(code, `候选物料不是文件：${path}`); return createHash('sha256').update(readFileSync(path)).digest('hex'); }
  catch (error) { if (error instanceof DshCandidateHostError) throw error; fail(code, `候选物料不可读：${path}`, error); }
}
/** Read-only inspection of existing path components; no directory or file is created here. */
function assertNoLinks(path: string): void {
  const volume = parse(path).root;
  let current = volume;
  for (const part of path.slice(volume.length).split(sep).filter(Boolean)) {
    current = join(current, part);
    if (!existsSync(current)) return;
    if (lstatSync(current).isSymbolicLink()) fail('candidate-root-link', `候选路径包含目录链接：${current}`);
  }
}
function existingKind(path: string, kind: 'file' | 'dir'): 'missing' | 'present' {
  if (!existsSync(path)) return 'missing';
  const stats = lstatSync(path);
  if (stats.isSymbolicLink()) fail('candidate-root-link', `试验根内路径是目录链接：${path}`);
  if (kind === 'file' && !stats.isFile()) fail('candidate-root-invalid', `试验根内文件类型不符：${path}`);
  if (kind === 'dir' && !stats.isDirectory()) fail('candidate-root-invalid', `试验根内目录类型不符：${path}`);
  return 'present';
}
/** Pre-write inspection: rejects linked marker/SQLite/sessions paths and polluted layouts before any root write. */
function inspectRoot(root: string): 'missing' | 'present' {
  if (!existsSync(root)) return 'missing';
  const stats = lstatSync(root);
  if (stats.isSymbolicLink() || !stats.isDirectory()) fail('candidate-root-link', `候选根不是真实目录：${root}`);
  if (!samePath(realpathSync.native(root), root)) fail('candidate-root-link', `候选根是链接或含链接上级：${root}`);
  existingKind(join(root, CANDIDATE_ROOT_MARKER), 'file');
  for (const dir of MANAGED_DIRS) existingKind(join(root, dir), 'dir');
  existingKind(join(root, 'data', 'control'), 'dir');
  for (const file of SQLITE_FILES) existingKind(join(root, 'data', 'control', file), 'file');
  existingKind(join(root, 'dsh-home', 'sessions'), 'dir');
  return 'present';
}
function markerRecord(root: string, identity: RootIdentity): RootMarker {
  return { kind: 'sonetto-hubs-candidate-root', version: CANDIDATE_ROOT_VERSION, trialOnly: true, ...identity, root, createdAt: new Date().toISOString() };
}
function isBoundFile(item: unknown): item is BoundFile {
  return typeof item === 'object' && item !== null && typeof (item as BoundFile).path === 'string' && typeof (item as BoundFile).sha256 === 'string';
}
function isMarker(value: unknown): value is RootMarker {
  const marker = value as Partial<RootMarker> | null;
  return !!marker && typeof marker === 'object' && marker.kind === 'sonetto-hubs-candidate-root' && typeof marker.version === 'number'
    && typeof marker.trialOnly === 'boolean' && typeof marker.profile === 'string' && typeof marker.provider === 'string'
    && typeof marker.model === 'string' && Array.isArray(marker.patches) && marker.patches.every(isBoundFile)
    && Array.isArray(marker.profileFiles) && marker.profileFiles.every(isBoundFile)
    && typeof marker.root === 'string' && typeof marker.dshBinSha256 === 'string' && typeof marker.sdkSha256 === 'string' && typeof marker.createdAt === 'string';
}
function readMarker(path: string): RootMarker {
  let value: unknown;
  try { value = JSON.parse(readFileSync(path, 'utf8')); } catch (error) { fail('candidate-root-marker-invalid', `候选根标记不可读或不是 JSON：${path}`, error); }
  if (!isMarker(value)) fail('candidate-root-marker-invalid', `候选根标记结构不完整：${path}`);
  return value;
}
function sameBoundFiles(a: readonly BoundFile[], b: readonly BoundFile[]): boolean {
  return a.length === b.length && a.every((item, index) => samePath(item.path, b[index]?.path ?? '') && item.sha256 === b[index]?.sha256);
}
function openRoot(root: string, initialise: boolean, identity: RootIdentity): string {
  assertNoLinks(root);
  const existed = inspectRoot(root);
  const allowed = new Set<string>([CANDIDATE_ROOT_MARKER, ...MANAGED_DIRS]);
  if (existed === 'present') {
    for (const entry of readdirSync(root)) if (!allowed.has(entry)) fail('candidate-root-unexpected-entry', `候选根不是专用试验根，发现未登记条目：${entry}`);
  }
  const markerPath = join(root, CANDIDATE_ROOT_MARKER);
  if (existsSync(markerPath)) {
    const marker = readMarker(markerPath);
    if (marker.version !== CANDIDATE_ROOT_VERSION) fail('candidate-root-version-mismatch', `候选根标记版本 ${marker.version} 不是 ${CANDIDATE_ROOT_VERSION}。`);
    if (!marker.trialOnly) fail('candidate-root-marker-invalid', '候选根标记未声明仅试验。');
    if (marker.profile !== identity.profile) fail('candidate-root-profile-mismatch', `候选根绑定 Profile ${JSON.stringify(marker.profile)}，不能以 ${JSON.stringify(identity.profile)} 重开。`);
    if (marker.provider !== identity.provider || marker.model !== identity.model) fail('candidate-root-route-mismatch', '候选根绑定的 provider/model 与本次不一致；重开必须完全一致。');
    if (!sameBoundFiles(marker.patches, identity.patches)) fail('candidate-root-patch-mismatch', '候选根绑定的 patch 集合与本次不一致；重开必须完全一致。');
    if (!sameBoundFiles(marker.profileFiles, identity.profileFiles)) fail('candidate-profile-mismatch', '候选根绑定的 Profile 物料内容与本次不一致。');
    if (!samePath(marker.root, root)) fail('candidate-root-marker-invalid', '候选根标记路径与本次根不一致。');
    if (marker.dshBinSha256 !== identity.dshBinSha256) fail('candidate-runtime-mismatch', '候选根绑定的 CLI 哈希与本次物料不一致。');
    if (marker.sdkSha256 !== identity.sdkSha256) fail('candidate-runtime-mismatch', '候选根绑定的 SDK 哈希与本次物料不一致。');
    for (const dir of MANAGED_DIRS) if (existingKind(join(root, dir), 'dir') === 'missing') fail('candidate-root-invalid', `候选根标记存在但受管目录 ${dir} 缺失，拒绝当作正常重用。`);
  } else {
    if (!initialise) fail('candidate-root-unmarked', '候选根没有试验标记；首次使用需显式初始化。');
    for (const file of SQLITE_FILES) if (existsSync(join(root, 'data', 'control', file)) || existsSync(join(root, 'control', file))) {
      fail('candidate-root-legacy-data', '候选根中已有未登记的旧数据库文件，拒绝复用。');
    }
    if (existsSync(join(root, 'dsh-home', 'sessions'))) fail('candidate-root-legacy-data', '候选根中已有未登记的旧 DSH 会话目录，拒绝复用。');
  }
  // Only after every read-only check may the trial root be created or extended.
  mkdirSync(root, { recursive: true, mode: 0o700 });
  for (const dir of MANAGED_DIRS) mkdirSync(join(root, dir), { recursive: true, mode: 0o700 });
  if (!existsSync(markerPath)) writeFileSync(markerPath, JSON.stringify(markerRecord(root, identity), null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  return root;
}
function buildEnvironment(root: string, extra: NodeJS.ProcessEnv | undefined, parent: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of PARENT_ENV_KEYS) if (parent[key] !== undefined) env[key] = parent[key];
  for (const [key, value] of Object.entries(extra ?? {})) if (value !== undefined && key !== 'NODE_OPTIONS') env[key] = value;
  const home = join(root, 'runtime-home'), tmp = join(root, 'tmp');
  return { ...env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, 'config'), XDG_DATA_HOME: join(home, 'data'), XDG_CACHE_HOME: join(home, 'cache'),
    TMP: tmp, TEMP: tmp, TMPDIR: tmp, DSH_HOME: join(root, 'dsh-home'), DSH_TELEMETRY_DISABLED: '1' };
}
function bounded<T>(task: Promise<T>, ms: number, code: string, message: string): Promise<T> {
  return new Promise<T>((accept, reject) => {
    const timer = setTimeout(() => reject(new DshCandidateHostError(code, message)), ms);
    task.then((value) => { clearTimeout(timer); accept(value); }, (error: unknown) => { clearTimeout(timer); reject(error); });
  });
}

export function planCandidate(options: DshCandidateHostOptions, parent: NodeJS.ProcessEnv = process.env): CandidatePlan {
  for (const [name, value] of [['dshBin', options.dshBin], ['sdkModule', options.sdkModule]] as const) if (!isAbsolute(value)) fail('candidate-option-invalid', `候选 ${name} 必须是绝对路径。`);
  if (!isAbsolute(options.root)) fail('candidate-option-invalid', '候选根必须是绝对路径。');
  if (!options.provider || !options.model) fail('candidate-route-missing', '候选必须显式给出 provider 与 model，不能依赖 SDK 默认路由。');
  const profile = options.profile ?? CANDIDATE_PROFILE;
  const dshBinSha256 = sha256File(options.dshBin, 'candidate-runtime-missing');
  if (dshBinSha256 !== PINNED_DSH_BIN_SHA256) fail('candidate-runtime-mismatch', '候选 CLI 哈希与固定 rc.5 物料不一致。');
  const sdkSha256 = sha256File(options.sdkModule, 'candidate-runtime-missing');
  if (sdkSha256 !== PINNED_RC5_SDK_SHA256) fail('candidate-runtime-mismatch', '候选 SDK 哈希与固定 rc.5 物料不一致。');
  const root = resolve(options.root);
  const patches = (options.patches ?? []).map((patch): BoundFile => {
    const absolute = resolve(root, patch), inside = relative(root, absolute);
    if (!inside || inside.startsWith('..') || isAbsolute(inside)) fail('candidate-patch-invalid', `候选 patch 必须是试验根内的文件：${patch}`);
    assertNoLinks(absolute);
    return { path: inside.split(sep).join('/'), sha256: sha256File(absolute, 'candidate-patch-invalid') };
  });
  const profileFiles = (options.profileFiles ?? []).map((file): BoundFile => {
    if (!isAbsolute(file)) fail('candidate-option-invalid', `候选 Profile 物料必须是绝对路径：${file}`);
    return { path: resolve(file), sha256: sha256File(resolve(file), 'candidate-profile-mismatch') };
  });
  openRoot(root, options.initialise === true, { profile, provider: options.provider, model: options.model, patches, profileFiles, dshBinSha256, sdkSha256 });
  const sdkOptions: CandidateSdkOptions = {
    dshBin: resolve(options.dshBin), profile, patches: patches.map((patch) => resolve(root, patch.path)), dshHome: join(root, 'dsh-home'),
    processCwd: join(root, 'workspace'), env: buildEnvironment(root, options.extraEnvironment, parent), requestTimeoutMs: options.requestTimeoutMs ?? 120_000,
    cwd: join(root, 'workspace'), provider: options.provider, model: options.model,
  };
  return { root, dshBin: sdkOptions.dshBin, sdkModule: resolve(options.sdkModule), profile, sdkOptions,
    turnTimeoutMs: options.turnTimeoutMs ?? 180_000, startTimeoutMs: options.startTimeoutMs ?? 20_000, closeTimeoutMs: options.closeTimeoutMs ?? 15_000 };
}
async function defaultLoadSdk(moduleUrl: string): Promise<CandidateSdkModule> { return await import(moduleUrl) as CandidateSdkModule; }

/** rc.5 candidate host behind the unchanged H ConversationHost seam. */
export class DshCandidateHost implements ConversationHost {
  private readonly plan: CandidatePlan;
  private readonly loadSdk: (moduleUrl: string) => Promise<CandidateSdkModule>;
  private harness: CandidateHarness | undefined; private owned: OwnedHarness | undefined;
  private startingOwned: OwnedHarness | undefined; private starting: Promise<CandidateHarness> | undefined;
  private closing: Promise<void> | undefined; private closed = false; private poisoned = false;
  private readonly opened = new Set<string>();
  constructor(options: DshCandidateHostOptions) { this.plan = planCandidate(options); this.loadSdk = options.loadSdk ?? defaultLoadSdk; }
  /** Explicit startup so a supervised entry can surface the exact failure. */
  start(): Promise<void> { return this.ensureHarness().then(() => undefined); }

  /** Close exactly one constructed instance at most once; a timeout or throw is unconfirmed, never claimed reclaimed. */
  private disposeOwned(owned: OwnedHarness | undefined): Promise<boolean> {
    if (!owned) return Promise.resolve(true);
    owned.closing ??= bounded(Promise.resolve().then(() => owned.harness.close()), this.plan.closeTimeoutMs,
      'candidate-close-timeout', '候选 rc.5 运行时关闭超时。').then(() => true, () => false);
    return owned.closing.then((confirmed) => {
      if (this.owned === owned) this.owned = undefined;
      if (this.startingOwned === owned) this.startingOwned = undefined;
      if (this.harness === owned.harness) this.harness = undefined;
      return confirmed;
    });
  }

  private ensureHarness(): Promise<CandidateHarness> {
    if (this.closed) return Promise.reject(new DshCandidateHostError('candidate-host-closed', '候选 Host 已关闭，不会重启或回退。'));
    if (this.poisoned) return Promise.reject(new DshCandidateHostError('candidate-reap-unconfirmed', '上一次回收未确认；拒绝自动启动第二个实例。'));
    if (this.harness) return Promise.resolve(this.harness);
    if (this.starting) return this.starting;
    const task = (async () => {
      const startBy = performance.now() + this.plan.startTimeoutMs;
      let module: CandidateSdkModule;
      try {
        module = await bounded(this.loadSdk(pathToFileURL(this.plan.sdkModule).href), this.plan.startTimeoutMs,
          'candidate-start-timeout', '候选 rc.5 SDK 加载超时，不会回退。');
      } catch (error) {
        if (error instanceof DshCandidateHostError) throw error;
        fail('candidate-sdk-unavailable', '固定 rc.5 SDK 模块加载失败；不会改用 rc.1 客户端。', error);
      }
      if (this.closed) fail('candidate-host-closed', '候选 Host 在加载 SDK 期间被关闭。');
      if (performance.now() >= startBy) fail('candidate-start-timeout', '候选 rc.5 启动预算已耗尽，不会回退。');
      if (typeof module.DeepSeekHarness !== 'function') fail('candidate-sdk-unavailable', '固定 SDK 模块未导出 DeepSeekHarness；不会改用 rc.1 客户端。');
      let harness: CandidateHarness;
      try { harness = new module.DeepSeekHarness(this.plan.sdkOptions); } catch (error) { fail('candidate-start-failed', `候选 rc.5 实例构造失败：${error instanceof Error ? error.message : String(error)}`, error); }
      const owned: OwnedHarness = { harness };
      this.startingOwned = owned;
      try {
        const remaining = startBy - performance.now();
        if (remaining <= 0) fail('candidate-start-timeout', '候选 rc.5 启动预算已耗尽，不会回退。');
        await bounded(harness.start(), Math.ceil(remaining), 'candidate-start-timeout', `候选 rc.5 运行时启动超过 ${this.plan.startTimeoutMs}ms，已放弃，不会回退。`);
      } catch (error) {
        if (!await this.disposeOwned(owned)) this.poisoned = true;
        if (error instanceof DshCandidateHostError) throw error;
        fail('candidate-start-failed', `候选 rc.5 运行时启动失败：${error instanceof Error ? error.message : String(error)}`, error);
      }
      if (this.closed) {
        if (!await this.disposeOwned(owned)) this.poisoned = true;
        fail('candidate-host-closed', '候选 Host 在启动期间被关闭。');
      }
      if (this.startingOwned === owned) this.startingOwned = undefined;
      this.owned = owned; this.harness = harness;
      return harness;
    })().finally(() => { this.starting = undefined; });
    this.starting = task;
    return task;
  }

  async run(sessionId: string, message: RunInput, resume: boolean, observer?: (value: HarnessNotification) => void, runtimeId = sessionId, _preview?: unknown, model?: string): Promise<RunResult> {
    if (model !== undefined && model !== this.plan.sdkOptions.model) throw new DshCandidateHostError('candidate-model-unsupported', `候选固定路由为 ${this.plan.sdkOptions.provider}/${this.plan.sdkOptions.model}，不支持切换到 ${model}。`);
    const harness = await this.ensureHarness(), owned = this.owned;
    try {
      const session = resume && !this.opened.has(runtimeId)
        ? await bounded(harness.resumeSession(runtimeId), this.plan.turnTimeoutMs, 'candidate-resume-timeout', '候选 rc.5 会话恢复超时，已放弃，不会回退。')
        : harness.session(runtimeId);
      this.opened.add(runtimeId);
      const onNotification = observer === undefined ? undefined : (value: HarnessNotification) => {
        if (this.harness === harness && dshSessionEvent(value, runtimeId) !== undefined) observer({ ...value, params: { ...value.params, sessionId } });
      };
      // Text is the only input class claimed this round; arrays pass through unchanged for the rc.5 wire.
      return await bounded(session.run(message, onNotification === undefined ? undefined : { onNotification }), this.plan.turnTimeoutMs, 'candidate-turn-timeout', `候选 rc.5 本轮超过 ${this.plan.turnTimeoutMs}ms，已回收子进程，不会回退。`);
    } catch (error) {
      this.opened.clear();
      if (!await this.disposeOwned(owned)) {
        this.poisoned = true;
        throw new DshCandidateHostError('candidate-reap-unconfirmed', '候选实例回收未确认；拒绝自动启动第二个实例。', { cause: error });
      }
      if (error instanceof DshCandidateHostError) throw error;
      fail('candidate-turn-failed', `候选 rc.5 会话失败：${error instanceof Error ? error.message : String(error)}`, error);
    }
  }

  close(): Promise<void> {
    if (!this.closing) {
      this.closed = true;
      const owned = this.owned, inFlight = this.startingOwned;
      this.owned = undefined; this.harness = undefined; this.opened.clear();
      this.closing = (async () => {
        if (!await this.disposeOwned(owned)) this.poisoned = true;
        if (inFlight && inFlight !== owned && !await this.disposeOwned(inFlight)) this.poisoned = true;
        if (this.poisoned) fail('candidate-reap-unconfirmed', '候选实例关闭未确认；不能按正常关服处理。');
      })();
    }
    return this.closing;
  }
}
