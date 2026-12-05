/**
 * Hubs preview entry (P0-05a), not the daily-usage main entry. One isolated root
 * hosts a real H `ConversationService`/`startServer` on the pinned rc.5 candidate
 * host, a generated named Profile (sdk-minimal + the frozen runtime policy plugin +
 * the offline model fixture) and a trust file generated from an explicit fixture.
 * H's dsh-tools-plugin is deliberately not mounted, so no rc.1/rc.5 plugin mix.
 * `--check` prepares directories, takes the controller lease, validates the
 * candidate host material and exits; the default mode serves and shuts down
 * gracefully on stdin end, SIGINT or SIGTERM. The pairing token is never logged.
 */
import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync, existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import { isAbsolute, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PREVIEW_PROFILE, PREVIEW_ROUTE, ensurePreviewProfile, profileDigest, type PreviewProfile, type ProfileInput } from './preview-profile.js';
import { startPreviewBrowser, type PreviewBrowser } from './preview-browser.js';
import { startPreviewDevice, type PreviewDevice } from './preview-device.js';
import { startPreviewBroker, type PreviewBroker } from './preview-broker.js';
import { schemaFingerprint } from '../connectors/catalog.js';
import { QQ_MAIL_DEFINITION } from '../connectors/adapters/qq-mail.js';
import {
  DEFAULT_FIXTURE, PreviewTrustError, loadFixture, readControl, trustFromFixture, writeTrustAtomic,
  type FixtureSpec, type PreviewControl, type PreviewServer, type PreviewTrust,
} from './preview-trust.js';

const REPO = fileURLToPath(new URL('../../', import.meta.url));
const CONNECTOR_BUILD = fileURLToPath(new URL('../connectors/', import.meta.url));
const MODEL_FIXTURE = fileURLToPath(new URL('../../test/fixtures/hub-preview-model.mjs', import.meta.url));
const DEFAULT_DSH = 'D:/Codex/Sonetto/dev-github/sonetto-dsh-rc5-runtime-assembly-20261128';
const DEFAULT_H_DIST = 'D:/Sonetto-QA/hubs-p0-20261129/host-manager-r3/dist';
/** Prefer an H build already compiled into this tree; otherwise fall back to the verified QA build. */
const defaultHDist = (): string => existsSync(join(REPO, 'dist', 'server.js')) ? join(REPO, 'dist') : DEFAULT_H_DIST;
const MAX_WAIT_MS = 20_000;
const slash = (path: string): string => path.replaceAll('\\', '/');
const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

export class PreviewError extends Error {
  constructor(readonly code: string, message: string) { super(message); this.name = 'PreviewError'; }
}
interface HostModules {
  loadConfig: (env: NodeJS.ProcessEnv, cwd?: string) => Record<string, any>;
  StateStore: new (dataDir: string) => any;
  ConversationService: new (...args: any[]) => any;
  createLogger: (secrets?: readonly string[], sink?: (line: string) => void) => any;
  acquireController: (dataDir: string) => Promise<{ close(): Promise<void> }>;
  prepareDirectories: (config: any) => Promise<void>;
  startServer: (config: any, chat?: any) => Promise<Server>;
  DshCandidateHost: new (options: Record<string, unknown>) => { start(): Promise<void>; close(): Promise<void> };
  planCandidate: (options: Record<string, unknown>) => unknown;
}
interface PreviewOptions {
  root: string; port: number; token: string; mcpUrl?: string; mcpToken?: string; ttlMs: number; fixturePath?: string;
  hDist: string; assembly: string; startupTimeoutMs: number; dataDir: string; dshHome: string; workspaceDir: string;
  tmpDir: string; trustPath: string; controlPath: string; readyPath: string; runtimeTrace: string;
  modelTrace: string; modelControlDir: string; previewTrace: string;
  browser: boolean; chromePath?: string; browserOrigins: string[]; browserPaths: string[];
  device: boolean; deviceCommandTimeoutMs: number; qqMcpUrl?: string;
  broker: boolean; brokerUser?: string; brokerAuthCode?: string;
}

const integer = (value: string | undefined, fallback: number, min: number, max: number, name: string): number => {
  if (value === undefined || value.trim() === '') return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) throw new PreviewError('preview_env_invalid', `${name} 必须是 ${min}–${max} 的整数。`);
  return parsed;
};
/** HUB_PREVIEW_BROWSER=1 requires an explicit loopback origin/path allowlist (no wildcard). */
function parseBrowserEnv(env: NodeJS.ProcessEnv): Pick<PreviewOptions, 'browser' | 'chromePath' | 'browserOrigins' | 'browserPaths'> {
  const flag = env.HUB_PREVIEW_BROWSER?.trim() ?? '0';
  if (flag !== '0' && flag !== '1') throw new PreviewError('preview_env_invalid', 'HUB_PREVIEW_BROWSER 仅支持 0 或 1。');
  const browser = flag === '1';
  if (!browser) return { browser, browserOrigins: [], browserPaths: [] };
  const origins = (env.HUB_BROWSER_ORIGINS ?? '').split(',').map((item) => item.trim()).filter(Boolean);
  const paths = (env.HUB_BROWSER_PATHS ?? '/').split(',').map((item) => item.trim()).filter(Boolean);
  if (origins.length === 0) throw new PreviewError('preview_browser_origins_missing', '启用浏览器预览时必须给出 HUB_BROWSER_ORIGINS。');
  for (const origin of origins) {
    let url: URL;
    try { url = new URL(origin); } catch { throw new PreviewError('preview_browser_origins_invalid', `HUB_BROWSER_ORIGINS 条目无效：${origin}`); }
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.origin !== origin || url.pathname !== '/' || url.search !== '' || url.hash !== '' || url.username !== '' || url.password !== '') {
      throw new PreviewError('preview_browser_origins_invalid', `只接受 http://127.0.0.1:<port> 形式的 origin：${origin}`);
    }
  }
  if (paths.length === 0 || paths.some((path) => !path.startsWith('/') || path.includes('..') || path.length > 256)) {
    throw new PreviewError('preview_browser_paths_invalid', 'HUB_BROWSER_PATHS 必须是以 / 开头、不含 .. 的路径。');
  }
  const chromePath = env.HUB_BROWSER_EXECUTABLE?.trim();
  if (chromePath !== undefined && (!isAbsolute(chromePath) || chromePath.includes('\0'))) {
    throw new PreviewError('preview_env_invalid', 'HUB_BROWSER_EXECUTABLE 必须是宿主上的绝对路径。');
  }
  return { browser, browserOrigins: origins, browserPaths: paths, ...(chromePath === undefined ? {} : { chromePath }) };
}
/** HUB_PREVIEW_DEVICE and HUB_PREVIEW_QQ_MCP_URL are optional; both stay host-declared. */
function parseHubEnv(env: NodeJS.ProcessEnv): Pick<PreviewOptions, 'device' | 'deviceCommandTimeoutMs' | 'qqMcpUrl' | 'broker' | 'brokerUser' | 'brokerAuthCode'> {
  const flag = env.HUB_PREVIEW_DEVICE?.trim() ?? '0';
  if (flag !== '0' && flag !== '1') throw new PreviewError('preview_env_invalid', 'HUB_PREVIEW_DEVICE 仅支持 0 或 1。');
  const brokerFlag = env.HUB_PREVIEW_BROKER?.trim() ?? '0';
  if (brokerFlag !== '0' && brokerFlag !== '1') throw new PreviewError('preview_env_invalid', 'HUB_PREVIEW_BROKER 仅支持 0 或 1。');
  const qqMcpUrl = env.HUB_PREVIEW_QQ_MCP_URL?.trim() || undefined;
  if (qqMcpUrl !== undefined && !/^https?:\/\//i.test(qqMcpUrl)) throw new PreviewError('preview_env_invalid', 'HUB_PREVIEW_QQ_MCP_URL 必须是 http(s) URL。');
  const broker = brokerFlag === '1';
  const brokerUser = env.HUB_BROKER_USER?.trim() || undefined;
  const brokerAuthCode = env.HUB_BROKER_AUTH_CODE?.trim() || undefined;
  if (broker && (brokerUser === undefined || brokerAuthCode === undefined)) {
    throw new PreviewError('preview_broker_secret_missing', '启用 Broker 预览时必须给出 HUB_BROKER_USER 与 HUB_BROKER_AUTH_CODE。');
  }
  return {
    device: flag === '1',
    deviceCommandTimeoutMs: integer(env.HUB_DEVICE_COMMAND_TIMEOUT_MS, 1_500, 25, 60_000, 'HUB_DEVICE_COMMAND_TIMEOUT_MS'),
    ...(qqMcpUrl === undefined ? {} : { qqMcpUrl }),
    broker, ...(brokerUser === undefined ? {} : { brokerUser }), ...(brokerAuthCode === undefined ? {} : { brokerAuthCode }),
  };
}
function resolveOptions(env: NodeJS.ProcessEnv): PreviewOptions {
  const rawRoot = env.HUB_PREVIEW_ROOT?.trim();
  if (rawRoot !== undefined && !isAbsolute(rawRoot)) throw new PreviewError('preview_env_invalid', 'HUB_PREVIEW_ROOT 必须是绝对路径。');
  const root = resolve(rawRoot ?? join(REPO, '.preview'));
  const mcpUrl = env.HUB_PREVIEW_MCP_URL?.trim() || undefined;
  if (mcpUrl !== undefined && !/^https?:\/\//i.test(mcpUrl)) throw new PreviewError('preview_mcp_url_invalid', 'HUB_PREVIEW_MCP_URL 必须是 http(s) URL。');
  const mcpToken = env.HUB_PREVIEW_MCP_TOKEN?.trim() || undefined;
  if (mcpToken !== undefined && /[\r\n]/.test(mcpToken)) throw new PreviewError('preview_env_invalid', 'HUB_PREVIEW_MCP_TOKEN 不能包含换行。');
  const supplied = env.HUB_PREVIEW_TOKEN?.trim();
  if (supplied !== undefined && !/^[A-Za-z0-9_-]{32,128}$/.test(supplied)) throw new PreviewError('preview_env_invalid', 'HUB_PREVIEW_TOKEN 需要 32–128 个 URL 安全字符。');
  const fixture = env.HUB_PREVIEW_FIXTURE?.trim();
  if (fixture !== undefined && !isAbsolute(fixture)) throw new PreviewError('preview_env_invalid', 'HUB_PREVIEW_FIXTURE 必须是绝对路径。');
  const workspaceDir = join(root, 'workspace'), tmpDir = join(root, 'tmp');
  return {
    root, port: integer(env.HUB_PREVIEW_PORT, 0, 0, 65535, 'HUB_PREVIEW_PORT'), token: supplied ?? randomBytes(24).toString('hex'),
    ...(mcpUrl === undefined ? {} : { mcpUrl }), ...(mcpToken === undefined ? {} : { mcpToken }),
    ttlMs: integer(env.HUB_PREVIEW_TTL_MS, 3_600_000, 1_000, 86_400_000, 'HUB_PREVIEW_TTL_MS'),
    ...(fixture === undefined ? {} : { fixturePath: fixture }),
    hDist: resolve(env.SONETTO_H_DIST?.trim() || defaultHDist()), assembly: resolve(env.SONETTO_DSH_INSTALL?.trim() || DEFAULT_DSH),
    startupTimeoutMs: Math.min(integer(env.HUB_PREVIEW_STARTUP_TIMEOUT_MS, MAX_WAIT_MS, 1_000, MAX_WAIT_MS, 'HUB_PREVIEW_STARTUP_TIMEOUT_MS'), MAX_WAIT_MS),
    dataDir: join(root, 'data'), dshHome: join(root, 'dsh-home'), workspaceDir, tmpDir,
    trustPath: join(workspaceDir, 'trust.json'), controlPath: join(workspaceDir, 'preview-control.json'),
    readyPath: join(tmpDir, 'ready.json'), runtimeTrace: join(tmpDir, 'runtime.jsonl'), modelTrace: join(tmpDir, 'model.jsonl'),
    modelControlDir: join(tmpDir, 'model-control'), previewTrace: join(tmpDir, 'preview.jsonl'), ...parseBrowserEnv(env), ...parseHubEnv(env),
  };
}
async function loadHost(hDist: string): Promise<HostModules> {
  const load = (name: string) => import(pathToFileURL(join(hDist, `${name}.js`)).href);
  try {
    const [candidate, config, state, conversation, logger, lease, workspace, server] = await Promise.all([
      load('dsh-candidate-host'), load('config'), load('state'), load('conversation'),
      load('logger'), load('controller-lease'), load('workspace'), load('server'),
    ]);
    return {
      loadConfig: config.loadConfig, StateStore: state.StateStore, ConversationService: conversation.ConversationService,
      createLogger: logger.createLogger, acquireController: lease.acquireController,
      prepareDirectories: workspace.prepareDirectories, startServer: server.startServer,
      DshCandidateHost: candidate.DshCandidateHost, planCandidate: candidate.planCandidate,
    };
  } catch (error) { throw new PreviewError('preview_host_modules_unavailable', `候选 H 编译件不可用：${hDist}（${String(error)}）`); }
}
function trace(opts: PreviewOptions, entry: Record<string, unknown>): void {
  try { appendFileSync(opts.previewTrace, `${JSON.stringify({ at: Date.now(), ...entry })}\n`); } catch { /* diagnostics only */ }
}
function configEnv(opts: PreviewOptions): NodeJS.ProcessEnv {  return {
    MUSE_HOST: '127.0.0.1', MUSE_PORT: String(opts.port), MUSE_PAIRING_TOKEN: opts.token,
    MUSE_DATA_DIR: opts.dataDir, MUSE_DSH_HOME: opts.dshHome, MUSE_WORKSPACE_DIR: opts.workspaceDir,
    MUSE_LLM_PROVIDER: 'mock', MUSE_LLM_MODEL: PREVIEW_ROUTE.model,
    MUSE_DSH_TIMEOUT_MS: '20000', MUSE_TURN_TIMEOUT_MS: '30000', MUSE_APPROVAL_TIMEOUT_MS: '5000',
  };
}
function hostOptions(opts: PreviewOptions, material: PreviewProfile, toolEnv: NodeJS.ProcessEnv = {}): Record<string, unknown> {
  return {
    root: opts.root, initialise: true, profile: PREVIEW_PROFILE, profileFiles: [...material.profileFiles],
    dshBin: join(opts.assembly, 'apps/cli/lib/bin.js'), sdkModule: join(opts.assembly, 'packages/sdk/client/lib/index.js'),
    provider: PREVIEW_ROUTE.provider, model: PREVIEW_ROUTE.model, requestTimeoutMs: MAX_WAIT_MS,
    turnTimeoutMs: 30_000, startTimeoutMs: opts.startupTimeoutMs, closeTimeoutMs: 10_000,
    extraEnvironment: {
      HUB_RUNTIME_TRUST: slash(opts.trustPath), HUB_RUNTIME_READY: slash(opts.readyPath),
      HUB_RUNTIME_TRACE: slash(opts.runtimeTrace), HUB_MODEL_TRACE: slash(opts.modelTrace),
      HUB_RUNTIME_CONTROL: slash(opts.modelControlDir), ...toolEnv,
    },
  };
}
/** Compiled profile material for the browser tool; the parent keeps every CDP handle. */
function browserSources(): { plugin: string; bridge: string } {
  return { plugin: fileURLToPath(new URL('./browser-tool-plugin.js', import.meta.url)), bridge: fileURLToPath(new URL('../browser/browser-bridge.js', import.meta.url)) };
}
function deviceSources(): { plugin: string } {
  return { plugin: fileURLToPath(new URL('./device-tool-plugin.js', import.meta.url)) };
}
/** Add the frozen QQ Mail adapter as a read-only connector when its MCP wrapper URL is configured. */
function withQqMail(fixture: FixtureSpec, opts: PreviewOptions): FixtureSpec {
  if (opts.qqMcpUrl === undefined || fixture.connections.some((connection) => connection.kind === 'qq-mail')) return fixture;
  const capability = QQ_MAIL_DEFINITION.capabilities[0];
  const parameters: Record<string, unknown> = { type: 'object', additionalProperties: false, properties: {}, required: [] };
  if (capability === undefined) throw new PreviewError('preview_qq_unavailable', '冻结 QQ 适配器没有可投影能力。');
  if (schemaFingerprint(parameters) !== capability.schemaDigest) throw new PreviewError('preview_qq_schema_mismatch', 'QQ 工具 schema 与冻结适配器 digest 不一致。');
  return {
    definitions: [...fixture.definitions, { kind: QQ_MAIL_DEFINITION.kind, vendor: QQ_MAIL_DEFINITION.vendor,
      capabilities: [{ capabilityId: capability.capabilityId, method: capability.method, description: 'Sonetto preview QQ Mail read_inbox', parameters }] }],
    connections: [...fixture.connections, { connectionId: 'preview-qq-mail', kind: QQ_MAIL_DEFINITION.kind, subjectRef: 'preview-qq-mail', accountKey: 'synthetic' }],
  };
}
/** Fixture-derived loopback servers; every configured connection must be hosted. */
function trustServers(opts: PreviewOptions, fixture: FixtureSpec): PreviewServer[] {
  if (fixture.connections.length > 0 && opts.mcpUrl === undefined && opts.qqMcpUrl === undefined) throw new PreviewTrustError('preview_mcp_url_missing', '夹具含连接时必须给出 HUB_PREVIEW_MCP_URL。');
  return fixture.connections.map((connection) => {
    const qq = connection.kind === 'qq-mail';
    const url = qq ? opts.qqMcpUrl : opts.mcpUrl;
    if (url === undefined) throw new PreviewTrustError('preview_mcp_url_missing', `连接 ${connection.connectionId} 缺少服务器 URL。`);
    return {
      connectionId: connection.connectionId, url,
      ...(qq || opts.mcpToken === undefined ? {} : { token: `Bearer ${opts.mcpToken}` }),
    };
  });
}
function recordTrust(opts: PreviewOptions, trust: PreviewTrust, control: PreviewControl): void {
  writeTrustAtomic(opts.trustPath, trust);
  trace(opts, {
    event: 'trust', sha256: sha256(JSON.stringify(trust)), connections: trust.connections.length,
    approved: trust.connections.reduce((sum, item) => sum + item.approvedCapabilities.length, 0),
    sessions: Object.keys(control.sessions).length, disabled: control.disabledConnections.length,
  });
}
function profileInput(opts: PreviewOptions): ProfileInput {
  return {
    dshHome: opts.dshHome, assembly: opts.assembly, connectorDir: CONNECTOR_BUILD, modelFixture: MODEL_FIXTURE,
    ...(opts.browser ? { browserSources: browserSources() } : {}),
    ...(opts.device ? { deviceSources: deviceSources() } : {}),
  };
}
/** Regenerate trust from the declarative fixture and the host control file. */
async function generateTrust(opts: PreviewOptions): Promise<PreviewTrust> {
  const fixture = withQqMail(opts.fixturePath === undefined ? DEFAULT_FIXTURE : loadFixture(opts.fixturePath), opts);
  const control = readControl(opts.controlPath);
  const trust = trustFromFixture({ fixture, control, servers: trustServers(opts, fixture), ttlMs: opts.ttlMs });
  recordTrust(opts, trust, control);
  return trust;
}
async function waitReady(opts: PreviewOptions): Promise<Record<string, any>> {
  const deadline = Date.now() + opts.startupTimeoutMs;
  while (Date.now() < deadline) {
    try {
      const value = JSON.parse(await readFile(opts.readyPath, 'utf8')) as Record<string, any>;
      if (value !== null && typeof value === 'object') {
        if (value.failed === true) throw new PreviewError('preview_runtime_failed', 'rc.5 运行时插件启动失败（就绪标记 failed）。');
        return value;
      }
    } catch (error) { if (error instanceof PreviewError) throw error; }
    await delay(50);
  }
  throw new PreviewError('preview_runtime_not_ready', `rc.5 运行时在 ${opts.startupTimeoutMs}ms 内未写出就绪标记。`);
}
/** The observed MCP schemas must equal the fixture's declared digests before serving. */
function verifyObserved(trust: PreviewTrust, ready: Record<string, any>): void {
  const snapshots: any[] = Array.isArray(ready.snapshots) ? ready.snapshots : [];
  const registered: any[] = Array.isArray(ready.registered) ? ready.registered : [];
  const names = new Set<string>();
  for (const connection of trust.connections) {
    const definition = trust.definitions.find((item) => item.kind === connection.kind);
    const snapshot = snapshots.find((item) => item?.connectionId === connection.connectionId);
    for (const capability of definition?.capabilities ?? []) names.add(`mcp__${connection.serverNamespace}__${capability.method}`);
    for (const approved of connection.approvedCapabilities) {
      const capability = definition?.capabilities.find((item) => item.capabilityId === approved.capabilityId);
      const tools: any[] = Array.isArray(snapshot?.tools) ? snapshot.tools : [];
      const matches = tools.filter((item) => item?.name === capability?.method && item?.schemaDigest === approved.schemaDigest);
      if (capability === undefined || matches.length !== 1) {
        throw new PreviewError('preview_capability_mismatch', `观测到的供应方 schema 与声明不一致：${approved.capabilityId}`);
      }
    }
  }
  if (registered.length !== names.size) throw new PreviewError('preview_capability_mismatch', `运行时登记了 ${registered.length} 个工具，声明 ${names.size} 个。`);
}
function verifyPort(server: Server): number {
  const address = server.address();
  if (address === null || typeof address === 'string') throw new PreviewError('preview_listen_failed', '预览端口未按预期监听。');
  return address.port;
}
async function bounded<T>(task: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([task, new Promise<T>((_accept, reject) => { timer = setTimeout(() => reject(new PreviewError('preview_close_timeout', `关闭步骤超过 ${ms}ms。`)), ms); })]);
  } finally { if (timer !== undefined) clearTimeout(timer); }
}

export async function runCheck(env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const opts = resolveOptions(env), modules = await loadHost(opts.hDist);
  await mkdir(opts.tmpDir, { recursive: true });
  const config = modules.loadConfig(configEnv(opts), opts.root);
  await modules.prepareDirectories(config);
  const lease = await modules.acquireController(config.dataDir);
  try {
    const material = await ensurePreviewProfile(profileInput(opts));
    const trust = await generateTrust(opts);
    modules.planCandidate(hostOptions(opts, material));
    process.stdout.write(`preview-check ok root=${opts.root} profile=${PREVIEW_PROFILE} connections=${trust.connections.length} `
      + `boundFiles=${material.profileFiles.length} digest=${(await profileDigest(material)).slice(0, 16)}\n`);
    return 0;
  } finally { await lease.close().catch(() => undefined); }
}

export async function runPreview(env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const opts = resolveOptions(env), modules = await loadHost(opts.hDist);
  const disposers: Array<() => Promise<void>> = [];
  let interval: NodeJS.Timeout | undefined;
  let browser: PreviewBrowser | undefined;
  let device: PreviewDevice | undefined;
  let broker: PreviewBroker | undefined;
  const closeAll = async (): Promise<void> => {
    for (const dispose of disposers.reverse()) {
      try { await bounded(Promise.resolve().then(dispose), 15_000); }
      catch (error) { process.stderr.write(`preview-close-warning ${String(error)}\n`); }
    }
  };
  try {
    await mkdir(opts.tmpDir, { recursive: true }); await mkdir(opts.modelControlDir, { recursive: true });
    await rm(opts.readyPath, { force: true }); // a stale ready marker must not satisfy this boot
    const config = modules.loadConfig(configEnv(opts), opts.root);
    await modules.prepareDirectories(config);
    const lease = await modules.acquireController(config.dataDir);
    disposers.push(() => lease.close());
    const material = await ensurePreviewProfile(profileInput(opts));
    const fixture = withQqMail(opts.fixturePath === undefined ? DEFAULT_FIXTURE : loadFixture(opts.fixturePath), opts);
    const servers = trustServers(opts, fixture), initialControl = readControl(opts.controlPath);
    const initialTrust = trustFromFixture({ fixture, control: initialControl, servers, ttlMs: opts.ttlMs });
    recordTrust(opts, initialTrust, initialControl);
    let lastControl = JSON.stringify(initialControl);
    interval = setInterval(() => {
      try {
        const control = readControl(opts.controlPath), key = JSON.stringify(control);
        if (key === lastControl) return;
        recordTrust(opts, trustFromFixture({ fixture, control, servers, ttlMs: opts.ttlMs }), control);
        lastControl = key;
      } catch (error) { trace(opts, { event: 'trust_error', message: String(error) }); }
    }, 250);
    interval.unref();
    if (opts.browser) {
      browser = await startPreviewBrowser({ origins: opts.browserOrigins, paths: opts.browserPaths, ...(opts.chromePath === undefined ? {} : { chromePath: opts.chromePath }), closeReportPath: join(opts.tmpDir, 'browser-close.json') });
      await writeFile(join(opts.tmpDir, 'browser-owner.json'), JSON.stringify({ url: browser.ownerUrl, token: browser.ownerToken }), { mode: 0o600 });
      disposers.push(() => browser!.close());
    }
    if (opts.device) {
      device = await startPreviewDevice({ root: opts.root, commandTimeoutMs: opts.deviceCommandTimeoutMs });
      await writeFile(join(opts.tmpDir, 'device-owner.json'), JSON.stringify({ url: device.ownerUrl, token: device.ownerToken }), { mode: 0o600 });
      disposers.push(() => device!.close());
    }
    if (opts.broker) {
      broker = await startPreviewBroker({ secret: `${opts.brokerUser}\u0000${opts.brokerAuthCode}` });
      await writeFile(join(opts.tmpDir, 'broker-resolve.json'), JSON.stringify({ url: broker.resolveUrl, token: broker.resolveToken }), { mode: 0o600 });
      await writeFile(join(opts.tmpDir, 'broker-owner.json'), JSON.stringify({ url: broker.ownerUrl, token: broker.ownerToken }), { mode: 0o600 });
      disposers.push(() => broker!.close());
    }
    const toolEnv: NodeJS.ProcessEnv = {
      ...(browser === undefined ? {} : { HUB_BROWSER_URL: browser.url, HUB_BROWSER_TOKEN: browser.agentToken }),
      ...(device === undefined ? {} : { HUB_DEVICE_URL: device.url, HUB_DEVICE_TOKEN: device.agentToken }),
    };
    const host = new modules.DshCandidateHost(hostOptions(opts, material, toolEnv));
    disposers.push(() => host.close());
    await host.start();
    verifyObserved(initialTrust, await waitReady(opts));
    const store = new modules.StateStore(config.dataDir);
    disposers.push(async () => store.close());
    const logger = modules.createLogger([opts.token], (line: string) => process.stdout.write(`${line}\n`));
    const chat = new modules.ConversationService(store, host, logger, [opts.token], {
      reply: async () => { throw new PreviewError('preview_temporary_model_disabled', '预览入口不提供临时模型回退。'); },
      close: async () => { /* no temporary session state */ },
    });
    disposers.push(() => chat.close());
    const server = await modules.startServer(config, chat);
    disposers.push(async () => {
      server.closeAllConnections();
      await new Promise<void>((accept, reject) => server.close((error) => error ? reject(error) : accept()));
    });
    const port = verifyPort(server);
    process.stdout.write(`preview listening port=${port} root=${opts.root} profile=${PREVIEW_PROFILE} `
      + `connections=${initialTrust.connections.length} approved=${initialTrust.connections.reduce((sum, item) => sum + item.approvedCapabilities.length, 0)}\n`);
    trace(opts, { event: 'listening', port, profile: PREVIEW_PROFILE });
    await new Promise<void>((accept) => {
      process.once('SIGINT', () => accept());
      process.once('SIGTERM', () => accept());
      process.stdin.once('end', () => accept());
      process.stdin.once('close', () => accept());
      if (!process.stdin.isTTY) process.stdin.resume();
    });
    trace(opts, { event: 'stopping' });
    return 0;
  } finally {
    if (interval !== undefined) clearInterval(interval);
    if (browser !== undefined) await browser.close().catch((error) => process.stderr.write(`preview-browser-close-warning ${String(error)}\n`));
    if (device !== undefined) await device.close().catch((error) => process.stderr.write(`preview-device-close-warning ${String(error)}\n`));
    if (broker !== undefined) await broker.close().catch((error) => process.stderr.write(`preview-broker-close-warning ${String(error)}\n`));
    await closeAll();
  }
}

function describe(error: unknown): { code: string; message: string } {
  const code = error !== null && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
  if (typeof code === 'string' && code.length > 0) {
    return { code: code.slice(0, 120), message: String((error as { message?: unknown }).message ?? '').replace(/\s+/g, ' ').slice(0, 300) };
  }
  return { code: 'preview_failed', message: String(error).replace(/\s+/g, ' ').slice(0, 300) };
}

const task = process.argv.includes('--check') ? runCheck() : runPreview();
task.then((code) => { process.exitCode = code; }, (error: unknown) => {
  const { code, message } = describe(error);
  process.stderr.write(`preview-error code=${code} message=${message}\n`);
  process.exitCode = 1;
});
