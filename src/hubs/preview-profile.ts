/**
 * P0-05a named rc.5 Profile material for the hubs preview entry. Generates the
 * dshHome/profile tree once and then verifies every bound byte on reuse; a changed
 * connector build or fixture is a drift error, never a silent overwrite.
 */
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, realpath, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const PREVIEW_PROFILE = 'sonetto-hubs-preview';
export const PILOT_PROFILE = 'sonetto-connector-pilot';
export const QQ_PILOT_PROFILE = 'sonetto-qq-pilot';
/** The rc.5 public route the offline fixture model serves; the host pins it. */
export const PREVIEW_ROUTE = { provider: 'deepseek-official', model: 'deepseek-v4-pro' } as const;

const RUNTIME_FILES = ['catalog.js', 'policy.js', 'runtime-policy.js'] as const;
// The pinned rc.5 CLI normalizes its empty root to this template on startup.
const PILOT_ROOT_CONFIG = `# dsh profile root — an empty entry list. The tree is composed as patches:
# each bundle in package.json's dsh.profile.bundles, then cordis.patch.yml, then any
# --patch overlays. Edit cordis.patch.yml, not this file.
[]
`;
const SDK_DEPS: ReadonlyArray<readonly [string, string]> = [
  ['cordis', 'vendor/cordis'], ['dsh-llm', 'packages/llm/llm'],
  ['dsh-tools', 'packages/core/tools'], ['dsh-system-prompt', 'packages/core/system-prompt'],
  ['dsh-tool-executor-native', 'packages/core/tool-executor-native'],
  ['dsh-mcp-manager', 'packages/mcp/mcp-manager'],
];
/** The preview child deliberately does not mount H's dsh-tools-plugin (rc.1/rc.5 mix). */
const DISABLED = ['llm-deepseek', 'session-title', 'mcp-resources', 'persistent-bash',
  'persistent-pwsh', 'tool-fs', 'tool-working-directory'] as const;

export class PreviewProfileError extends Error {
  constructor(readonly code: string, message: string) { super(message); this.name = 'PreviewProfileError'; }
}

const slash = (path: string): string => path.replaceAll('\\', '/');
const sha256 = (data: Buffer | string): string => createHash('sha256').update(data).digest('hex');

async function ensureBytes(path: string, bytes: Buffer): Promise<void> {
  if (existsSync(path)) {
    if (!(await readFile(path)).equals(bytes)) throw new PreviewProfileError('preview_profile_drift', `Profile 物料已存在但内容不同：${path}`);
    return;
  }
  try { await writeFile(path, bytes, { flag: 'wx', mode: 0o600 }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    if (!(await readFile(path)).equals(bytes)) throw new PreviewProfileError('preview_profile_drift', `Profile 物料并发写入不一致：${path}`);
  }
}
async function ensureLink(link: string, target: string): Promise<void> {
  if (!existsSync(target)) throw new PreviewProfileError('preview_profile_target_missing', `rc.5 依赖不存在：${target}`);
  if (existsSync(link)) {
    const current = await realpath(link).catch(() => ''), expected = await realpath(target);
    if (process.platform === 'win32' ? current.toLowerCase() !== expected.toLowerCase() : current !== expected) throw new PreviewProfileError('preview_profile_drift', `Profile 依赖链接指向别处：${link}`);
    return;
  }
  await symlink(target, link, process.platform === 'win32' ? 'junction' : 'dir');
}
export interface ProfileInput {
  dshHome: string; assembly: string; connectorDir: string; modelFixture: string;
  browserSources?: { plugin: string; bridge: string };
  deviceSources?: { plugin: string };
}
export interface PreviewProfile { profile: string; profileFiles: string[] }

/** Create or verify the named profile; returns the exact file list bound by content. */
export function ensurePreviewProfile(input: ProfileInput): Promise<PreviewProfile> {
  return ensureProfile(input, PREVIEW_PROFILE, RUNTIME_FILES, SDK_DEPS, 'runtime-policy.js');
}

export function ensurePilotProfile(input: Omit<ProfileInput, 'browserSources' | 'deviceSources'>, qq = false): Promise<PreviewProfile> {
  const files = ['pilot-tool.js', 'pilot-contract.js'];
  if (qq) files.push('qq-pilot-tool.js', 'connector-offer.js');
  return ensureProfile(input, qq ? QQ_PILOT_PROFILE : PILOT_PROFILE, files,
    SDK_DEPS.filter(([name]) => name === 'dsh-llm'), qq ? 'qq-pilot-tool.js' : 'pilot-tool.js', PILOT_ROOT_CONFIG);
}

async function ensureProfile(input: ProfileInput, profileName: string, runtimeFiles: readonly string[],
  deps: typeof SDK_DEPS, toolEntry: string, rootConfig = '[]\n'): Promise<PreviewProfile> {
  if (!existsSync(input.modelFixture)) throw new PreviewProfileError('preview_profile_target_missing', `离线模型夹具不存在：${input.modelFixture}`);
  const profile = join(input.dshHome, 'profiles', profileName), modules = join(profile, 'node_modules');
  const selected = join(modules, '@sonetto', 'runtime-policy');
  await mkdir(join(modules, '@deepseek-ai'), { recursive: true }); await mkdir(selected, { recursive: true });
  for (const name of runtimeFiles) {
    const source = join(input.connectorDir, name);
    if (!existsSync(source)) throw new PreviewProfileError('preview_profile_target_missing', `编译后的连接件不存在：${source}`);
    await ensureBytes(join(selected, name), await readFile(source));
  }
  await ensureBytes(join(selected, 'model.mjs'), await readFile(input.modelFixture));
  const browserModules = join(modules, '@sonetto', 'browser');
  if (input.browserSources !== undefined) {
    if (!existsSync(input.browserSources.plugin) || !existsSync(input.browserSources.bridge)) throw new PreviewProfileError('preview_profile_target_missing', '浏览器插件编译件不存在。');
    await mkdir(browserModules, { recursive: true });
    await ensureBytes(join(selected, 'browser-tool-plugin.js'), await readFile(input.browserSources.plugin));
    await ensureBytes(join(browserModules, 'browser-bridge.js'), await readFile(input.browserSources.bridge));
  }
  if (input.deviceSources !== undefined) {
    if (!existsSync(input.deviceSources.plugin)) throw new PreviewProfileError('preview_profile_target_missing', '设备插件编译件不存在。');
    await ensureBytes(join(selected, 'device-tool-plugin.js'), await readFile(input.deviceSources.plugin));
  }
  for (const [name, relative] of deps) await ensureLink(join(modules, '@deepseek-ai', name), join(input.assembly, relative));
  const dependencies: Record<string, string> = { '@sonetto/runtime-policy': 'workspace:*' };
  for (const [name] of deps) dependencies[`@deepseek-ai/${name}`] = 'workspace:*';
  const packageJson = JSON.stringify({ name: `dsh-profile-${profileName}`, private: true, dependencies, dsh: { profile: { bundles: ['@deepseek-ai/dsh-sdk-minimal'] } } });
  const rows = [...DISABLED.map((id) => ({ id, disabled: true })), { insert: [
    { id: 'hubs-preview-model', name: slash(join(selected, 'model.mjs')) },
    { id: 'hubs-runtime-policy', name: slash(join(selected, toolEntry)) },
    ...(input.browserSources === undefined ? [] : [{ id: 'hubs-browser-tool', name: slash(join(selected, 'browser-tool-plugin.js')) }]),
    ...(input.deviceSources === undefined ? [] : [{ id: 'hubs-device-tool', name: slash(join(selected, 'device-tool-plugin.js')) }]),
  ] }];
  const files: Array<readonly [string, string]> = [
    [join(profile, 'package.json'), packageJson], [join(profile, 'cordis.yml'), rootConfig], [join(profile, 'cordis.patch.yml'), JSON.stringify(rows)],
  ];
  for (const [path, body] of files) await ensureBytes(path, Buffer.from(body, 'utf8'));
  const bound = [...files.map(([path]) => path), ...runtimeFiles.map((name) => join(selected, name)), join(selected, 'model.mjs')];
  if (input.browserSources !== undefined) bound.push(join(selected, 'browser-tool-plugin.js'), join(browserModules, 'browser-bridge.js'));
  if (input.deviceSources !== undefined) bound.push(join(selected, 'device-tool-plugin.js'));
  for (const path of bound) if (!existsSync(path)) throw new PreviewProfileError('preview_profile_target_missing', `Profile 物料缺失：${path}`);
  return { profile, profileFiles: bound };
}

/** Content digest of the bound material, for startup logs and evidence. */
export async function profileDigest(material: PreviewProfile): Promise<string> {
  const hash = createHash('sha256');
  for (const path of [...material.profileFiles].sort()) hash.update(`${slash(path)}\0${sha256(await readFile(path))}\n`);
  return hash.digest('hex');
}
