import { isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalClientTimeZone } from '@deepseek-ai/dsh-util-time';
import { PHONE_INSTALLATION_ID } from './phone-display.js';
import { isClockTime } from './calendar.js';
import { isAndroidClickPackage, isHmsApprovalClickPackage, type HmsApprovalPushConfig, type HmsPushApplication } from './hms-approval-push.js';

export type OrdinaryEffort = 'off' | 'low' | 'high';
export const ordinaryDeepSeekModel = 'deepseek-v4.1-flash';

export class ConfigError extends Error {
  override name = 'ConfigError';
}

export interface AppConfig {
  readonly phoneToolToken?: string;
  readonly phoneVirtualControl?: boolean;
  readonly phoneNodeReadPilot?: boolean;
  readonly phoneNodeWriteInstallations?: readonly [string, string];
  readonly ordinaryChromiumPath?: string;
  readonly pairingToken?: string;
  /** Stable owner identity bound to the pairing credential; never a secret. */
  readonly ownerId?: string;
  readonly host: string;
  readonly port: number;
  readonly dataDir: string;
  readonly dshHome: string;
  readonly workspaceDir: string;
  readonly timeoutMs: number;
  readonly turnTimeoutMs: number;
  readonly approvalTimeoutMs: number;
  readonly commandTimeoutMs: number;
  readonly outputMaxBytes: number;
  readonly mockScript: string | undefined;
  /** Product switch: image input is enabled, earlier-turn images may be offloaded and fetched back by id. */
  readonly imageInput: boolean;
  /** History-image offload (CAM) within image input; off for same-entry A/B runs and deployments that only want input. */
  readonly imageOffload: boolean;
  readonly timetableFile: string;
  readonly monitorFixtureFile: string;
  readonly wake: { readonly fileName: string | null };
  readonly hmsApprovalPush?: HmsApprovalPushConfig;
  readonly hmsRegisteredApprovalPush?: HmsPushApplication & { registrationKey: string };
  readonly hmsProjectPush?: HmsApprovalPushConfig;
  readonly weather: {
    readonly provider: 'fixture' | 'open-meteo' | 'unavailable';
    readonly fixtureFile: string;
    readonly location: string;
    readonly latitude: number;
    readonly longitude: number;
    readonly timeZone: string;
    readonly timeoutMs: number;
  };
  readonly briefing: { readonly time: string; readonly timeZone: string };
  readonly llm: {
    readonly ordinaryDeepSeekEffort?: boolean;
    readonly provider: 'mock' | 'relay';
    readonly baseUrl: string;
    readonly model: string;
    /** Every model this deployment may route to. The default is always first. */
    readonly models: readonly string[];
    readonly apiKey: string | undefined;
  };
}

function integer(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new ConfigError(`${name} 必须是 ${min} 到 ${max} 之间的整数。`);
  }
  return value;
}

function coordinate(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(raw) || !Number.isFinite(value) || value < min || value > max) {
    // Supplied values can contain misplaced credentials; never interpolate them.
    throw new ConfigError(`${name} 必须是 ${min} 到 ${max} 之间的十进制经纬度。`);
  }
  return value;
}

function baseUrl(raw: string): string {
  try {
    const url = new URL(raw);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      throw new Error();
    }
    return url.toString().replace(/\/+$/, '');
  } catch {
    // Never include the supplied URL: it may contain a misplaced secret.
    throw new ConfigError('MUSE_LLM_BASE_URL 必须是 HTTP(S) 地址，且不能带账号、密码、查询参数或片段。');
  }
}

function hmsCredentials(env: NodeJS.ProcessEnv, prefix: 'MUSE_HMS_' | 'MUSE_HMS_PROJECT_') {
  const clientId = env[prefix+'CLIENT_ID']?.trim() ?? '';
  const clientSecret = env[prefix+'CLIENT_SECRET']?.trim() ?? '';
  const installationId = env[prefix+'INSTALLATION_ID']?.trim() ?? '';
  const pushToken = env[prefix+'PUSH_TOKEN']?.trim() ?? '';
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(clientId)
    || !/^[\x21-\x7e]{1,4096}$/.test(clientSecret)
    || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(installationId)
    || !/^[\x21-\x7e]{1,4096}$/.test(pushToken)) {
    throw new ConfigError(`HMS 推送须配置有效的 ${prefix}CLIENT_ID、${prefix}CLIENT_SECRET、${prefix}INSTALLATION_ID 和 ${prefix}PUSH_TOKEN。`);
  }
  return {clientId,clientSecret,installationId,pushToken};
}

function hmsApprovalPush(env: NodeJS.ProcessEnv): AppConfig['hmsApprovalPush'] | AppConfig['hmsRegisteredApprovalPush'] {
  const provider = env.MUSE_APPROVAL_PUSH_PROVIDER?.trim() || 'off';
  if (provider === 'off') return;
  if (provider !== 'hms' && provider !== 'hms-registered')
    throw new ConfigError('MUSE_APPROVAL_PUSH_PROVIDER 仅支持 off、hms 或 hms-registered。');
  const clickPackage = env.MUSE_HMS_CLICK_PACKAGE?.trim();
  if (clickPackage && !isHmsApprovalClickPackage(clickPackage)) {
    throw new ConfigError('MUSE_HMS_CLICK_PACKAGE 仅支持 local.muse.reminders 或 local.muse.reminders.approvalpreview。');
  }
  const phoneApprovalClickPackage = env.MUSE_HMS_PHONE_APPROVAL_CLICK_PACKAGE?.trim();
  if (phoneApprovalClickPackage && !isAndroidClickPackage(phoneApprovalClickPackage))
    throw new ConfigError('MUSE_HMS_PHONE_APPROVAL_CLICK_PACKAGE 须为已登记的 Android 包名。');
  const packages = { ...(isHmsApprovalClickPackage(clickPackage) ? { clickPackage } : {}),
    ...(phoneApprovalClickPackage ? { phoneApprovalClickPackage } : {}) };
  if (provider === 'hms') return { ...hmsCredentials(env,'MUSE_HMS_'), ...packages };
  const clientId = env.MUSE_HMS_CLIENT_ID?.trim() ?? '';
  const clientSecret = env.MUSE_HMS_CLIENT_SECRET?.trim() ?? '';
  const registrationKey = env.MUSE_HMS_REGISTRATION_KEY?.trim() ?? '';
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(clientId) || !/^[\x21-\x7e]{1,4096}$/.test(clientSecret) ||
      !/^[a-f0-9]{64}$/i.test(registrationKey) || !/^[A-Za-z0-9_-]{32,128}$/.test(env.MUSE_PAIRING_TOKEN ?? '') ||
      env.MUSE_HMS_INSTALLATION_ID?.trim() || env.MUSE_HMS_PUSH_TOKEN?.trim() || !phoneApprovalClickPackage)
    throw new ConfigError('设备登记模式需要配对凭据、HMS 应用凭据、64 位十六进制登记密钥及手机审批包名。静态安装 ID 和 token 须移除。');
  return { clientId, clientSecret, registrationKey, ...packages };
}

function hmsProjectPush(env: NodeJS.ProcessEnv): HmsApprovalPushConfig | undefined {
  const projectClickPackage=env.MUSE_HMS_PROJECT_CLICK_PACKAGE?.trim();
  if (!projectClickPackage) return;
  if (!isAndroidClickPackage(projectClickPackage)) throw new ConfigError('MUSE_HMS_PROJECT_CLICK_PACKAGE 须为已登记的 Android 包名。');
  return {...hmsCredentials(env,'MUSE_HMS_PROJECT_'),projectClickPackage};
}

/** A model id is an operator-chosen label; never interpolate the raw env value into errors. */
function modelIds(env: NodeJS.ProcessEnv, fallback: string): readonly string[] {
  const raw = env.MUSE_LLM_MODELS?.trim();
  const values = raw ? raw.split(',').map((value) => value.trim()).filter(Boolean) : [fallback];
  if (values.length < 1 || values.length > 16) throw new ConfigError('MUSE_LLM_MODELS 需要 1–16 个逗号分隔的模型标识。');
  if (values.some((value) => !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value))) {
    throw new ConfigError('MUSE_LLM_MODELS 含有无效的模型标识。');
  }
  if (new Set(values).size !== values.length) throw new ConfigError('MUSE_LLM_MODELS 不能重复。');
  if (!values.includes(fallback)) throw new ConfigError('MUSE_LLM_MODEL 必须包含在 MUSE_LLM_MODELS 中。');
  return [fallback, ...values.filter((value) => value !== fallback)];
}

/** Environment wins over .env (loaded by Node at the executable entry point). */
export function loadConfig(env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): AppConfig {
  let phoneNodeWriteInstallations: readonly [string, string] | undefined;
  if (env.MUSE_PHONE_NODE_SCOPED_WRITE_PILOT === '1') {
    const ids = env.MUSE_PHONE_NODE_SCOPED_INSTALLATIONS?.split(',') ?? [];
    if (ids.length !== 2 || !ids.every(id => PHONE_INSTALLATION_ID.test(id)) || ids[0] === ids[1])
      throw new ConfigError('Scoped phone write pilot requires two distinct synthetic installation IDs.');
    phoneNodeWriteInstallations = [ids[0]!, ids[1]!];
  }
  const pairingToken = env.MUSE_PAIRING_TOKEN;
  if (pairingToken !== undefined && !/^[A-Za-z0-9_-]{32,128}$/.test(pairingToken)) {
    throw new ConfigError('配对令牌需要 32–128 个 URL 安全字符。');
  }
  const ordinaryChromiumPath = env.MUSE_BROWSER_CHROMIUM_PATH?.trim();
  if (ordinaryChromiumPath && (!pairingToken || !isAbsolute(ordinaryChromiumPath) || /[\x00-\x1f\x7f]/.test(ordinaryChromiumPath))) {
    throw new ConfigError('受限浏览器验证需要配对凭据和 Chromium 可执行文件的绝对路径。');
  }
  // A deployment may bind the pairing credential to a stable owner identity so
  // approval audits name the person instead of only a credential class.
  const ownerId = env.MUSE_OWNER_ID?.trim() || undefined;
  if (ownerId !== undefined && !/^[A-Za-z0-9._-]{1,64}$/.test(ownerId)) {
    throw new ConfigError('MUSE_OWNER_ID 需要 1–64 个字母、数字、点、下划线或连字符。');
  }
  const selection = env.MUSE_LLM_PROVIDER?.trim() || 'auto';
  if (!['auto', 'mock'].includes(selection)) {
    throw new ConfigError('MUSE_LLM_PROVIDER 仅支持 auto 或 mock。');
  }
  const suppliedKey = env.MUSE_LLM_API_KEY?.trim() || env.DEEPSEEK_API_KEY?.trim() || undefined;
  // Explicit mock ignores credentials, including ones inherited by a test runner.
  const apiKey = selection === 'mock' ? undefined : suppliedKey;
  const model = env.MUSE_LLM_MODEL?.trim() || 'deepseek-v4.1-flash';
  const models = modelIds(env, model);
  if (apiKey && /[^\x21-\x7e]/.test(apiKey)) {
    throw new ConfigError('模型密钥含有无效字符，请检查密钥环境变量。');
  }
  const dataDir = resolve(cwd, env.MUSE_DATA_DIR?.trim() || 'data');
  const host = env.MUSE_HOST?.trim() || '127.0.0.1';
  if (!['127.0.0.1', '::1', 'localhost'].includes(host)) {
    throw new ConfigError('P1 本地接口的 MUSE_HOST 必须是 127.0.0.1、::1 或 localhost。');
  }
  const time = env.MUSE_BRIEFING_TIME?.trim() || '07:30';
  if (!isClockTime(time)) throw new ConfigError('MUSE_BRIEFING_TIME 必须是 24 小时制 HH:mm。');
  const timeZone = canonicalClientTimeZone(env.MUSE_TIMEZONE?.trim() || 'Asia/Shanghai');
  if (!timeZone) throw new ConfigError('MUSE_TIMEZONE 必须是有效的 IANA 时区或 UTC。');
  const weatherProvider = env.MUSE_WEATHER_PROVIDER?.trim() || 'fixture';
  if (weatherProvider !== 'fixture' && weatherProvider !== 'open-meteo' && weatherProvider !== 'unavailable') {
    throw new ConfigError('MUSE_WEATHER_PROVIDER 仅支持 fixture、open-meteo 或 unavailable。');
  }
  const latitude = coordinate(env, 'MUSE_WEATHER_LATITUDE', 30.70, -90, 90);
  const longitude = coordinate(env, 'MUSE_WEATHER_LONGITUDE', 114.57, -180, 180);
  const publicLocation = latitude === 30.70 && longitude === 114.57 ? '武汉阳逻（湖北大学阳逻校区附近）' : '配置的公共参考地点';
  const location = env.MUSE_WEATHER_LOCATION?.trim() || (weatherProvider === 'open-meteo' ? publicLocation : '示例城市');
  if (location.length > 120 || /[\x00-\x1f\x7f]/.test(location)) throw new ConfigError('MUSE_WEATHER_LOCATION 必须是简短的城市名称。');
  const wakeFileName = env.MUSE_WAKE_FILE?.trim() || null;
  if (wakeFileName && (!/^[a-z0-9_-]{1,48}\.json$/.test(wakeFileName) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])\./i.test(wakeFileName))) {
    throw new ConfigError('MUSE_WAKE_FILE 必须是 wake-sources 目录中的 JSON 文件名。');
  }
  const approvalPush = hmsApprovalPush(env);
  const projectPush = hmsProjectPush(env);
  // MUSE_IMAGE_TRIAL is the earlier trial's name; keep it as a replay alias only.
  const imageInput = env.MUSE_IMAGE_INPUT === '1' || env.MUSE_IMAGE_TRIAL === '1';
  return {
    ...(ordinaryChromiumPath ? { ordinaryChromiumPath } : {}),
    ...(pairingToken ? { pairingToken } : {}),
    ...(ownerId ? { ownerId } : {}),
    phoneVirtualControl: env.MUSE_PHONE_VIRTUAL_CONTROL === '1',
    ...(phoneNodeWriteInstallations ? { phoneNodeWriteInstallations } : {}),
    ...(env.MUSE_PHONE_NODE_READ_PILOT === '1' ? { phoneNodeReadPilot: true } : {}),
    host,
    port: integer(env, 'MUSE_PORT', 3000, 0, 65535),
    dataDir,
    dshHome: resolve(cwd, env.MUSE_DSH_HOME?.trim() || resolve(dataDir, 'dsh')),
    workspaceDir: resolve(cwd, env.MUSE_WORKSPACE_DIR?.trim() || resolve(dataDir, 'workspace')),
    timeoutMs: integer(env, 'MUSE_DSH_TIMEOUT_MS', 30_000, 100, 300_000),
    turnTimeoutMs: integer(env, 'MUSE_TURN_TIMEOUT_MS', 300_000, 100, 900_000),
    approvalTimeoutMs: integer(env, 'MUSE_APPROVAL_TIMEOUT_MS', 60_000, 100, 300_000),
    commandTimeoutMs: integer(env, 'MUSE_COMMAND_TIMEOUT_MS', 10_000, 100, 120_000),
    outputMaxBytes: integer(env, 'MUSE_OUTPUT_MAX_BYTES', 16_384, 256, 1_048_576),
    mockScript: env.MUSE_MOCK_SCRIPT?.trim() ? resolve(cwd, env.MUSE_MOCK_SCRIPT.trim()) : undefined,
    // MUSE_IMAGE_TRIAL is the earlier trial's name; keep it as a replay alias only.
    imageInput,
    // Same-entry A/B needs image input without the offload owner; default follows image input.
    imageOffload: imageInput && env.MUSE_IMAGE_OFFLOAD !== '0',
    timetableFile: env.MUSE_TIMETABLE_FILE?.trim() ? resolve(cwd, env.MUSE_TIMETABLE_FILE.trim())
      : fileURLToPath(new URL('./fixtures/synthetic-timetable.json', import.meta.url)),
    monitorFixtureFile: env.MUSE_MONITOR_FIXTURE?.trim() ? resolve(cwd, env.MUSE_MONITOR_FIXTURE.trim())
      : fileURLToPath(new URL('./fixtures/synthetic-monitor.json', import.meta.url)),
    wake: { fileName: wakeFileName },
    ...(approvalPush ? ('registrationKey' in approvalPush ? { hmsRegisteredApprovalPush: approvalPush }
      : { hmsApprovalPush: approvalPush }) : {}),
    ...(projectPush ? { hmsProjectPush: projectPush } : {}),
    weather: {
      provider: weatherProvider,
      fixtureFile: env.MUSE_WEATHER_FIXTURE?.trim() ? resolve(cwd, env.MUSE_WEATHER_FIXTURE.trim())
        : fileURLToPath(new URL('./fixtures/synthetic-weather.json', import.meta.url)),
      location,
      // Approximate public reference point, never device or server-IP geolocation.
      latitude, longitude,
      timeZone,
      timeoutMs: integer(env, 'MUSE_WEATHER_TIMEOUT_MS', 2000, 100, 10_000),
    },
    briefing: { time, timeZone },
    llm: {
      provider: apiKey ? 'relay' : 'mock',
      ...(env.MUSE_ORDINARY_DEEPSEEK_EFFORT === '1' ? { ordinaryDeepSeekEffort: true } : {}),
      baseUrl: baseUrl(env.MUSE_LLM_BASE_URL?.trim() || 'https://8888ok.cc'),
      model,
      models,
      apiKey,
    },
  };
}

/** pi-ai's OpenAI adapter expects the API prefix, not the site's origin. */
export function openAiBaseUrl(url: string): string {
  return url.endsWith('/v1') ? url : `${url}/v1`;
}
