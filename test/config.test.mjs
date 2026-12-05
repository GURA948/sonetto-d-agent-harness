import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import test from 'node:test';
import { ConfigError, loadConfig, openAiBaseUrl } from '../dist/config.js';
import { hostEnvironment, hostPatch } from '../dist/dsh-host.js';

test('no key selects mock with portable defaults', () => {
  const config = loadConfig({});
  assert.equal(config.llm.provider, 'mock');
  assert.equal(config.llm.apiKey, undefined);
  assert.equal(config.llm.baseUrl, 'https://8888ok.cc');
  assert.equal(config.llm.model, 'deepseek-v4.1-flash');
  assert.equal(config.dataDir, resolve('data'));
  assert.equal(config.host, '127.0.0.1');
  assert.equal(config.port, 3000);
  assert.equal(config.commandTimeoutMs, 10000);
  assert.equal(config.approvalTimeoutMs, 60000);
  assert.equal(config.hmsApprovalPush, undefined);
  assert.equal(config.turnTimeoutMs, 300000);
  assert.equal(config.outputMaxBytes, 16384);
  assert.deepEqual(config.briefing, { time: '07:30', timeZone: 'Asia/Shanghai' });
  assert.equal(config.weather.provider, 'fixture');
  assert.equal(config.weather.location, '示例城市');
  assert.equal(config.weather.timeoutMs, 2000);
  assert.equal(config.weather.latitude, 30.7);
  assert.equal(config.weather.longitude, 114.57);
  assert.equal(config.weather.timeZone, 'Asia/Shanghai');
});

test('environment configures gateway, model, port, timeout and relative paths', () => {
  const config = loadConfig({
    MUSE_LLM_BASE_URL: 'https://gateway.example/v1/', MUSE_LLM_MODEL: 'example-model',
    MUSE_HOST: 'localhost', MUSE_PORT: '4321', MUSE_DSH_TIMEOUT_MS: '1234',
    MUSE_DATA_DIR: '.test-data/config', MUSE_DSH_HOME: '.test-data/host',
    MUSE_WORKSPACE_DIR: '.test-data/workspace',
  });
  assert.equal(config.llm.baseUrl, 'https://gateway.example/v1');
  assert.equal(openAiBaseUrl(config.llm.baseUrl), 'https://gateway.example/v1');
  assert.equal(openAiBaseUrl('https://gateway.example'), 'https://gateway.example/v1');
  assert.equal(config.llm.model, 'example-model');
  assert.equal(config.host, 'localhost');
  assert.equal(config.port, 4321);
  assert.equal(config.timeoutMs, 1234);
  assert.equal(config.dataDir, resolve('.test-data/config'));
  assert.equal(config.dshHome, resolve('.test-data/host'));
  assert.equal(config.workspaceDir, resolve('.test-data/workspace'));
});

test('primary credential wins; alias works; explicit mock ignores both', () => {
  assert.equal(loadConfig({ MUSE_LLM_API_KEY: 'synthetic-primary', DEEPSEEK_API_KEY: 'synthetic-alias' }).llm.apiKey, 'synthetic-primary');
  assert.equal(loadConfig({ MUSE_LLM_API_KEY: ' ', DEEPSEEK_API_KEY: 'synthetic-alias' }).llm.apiKey, 'synthetic-alias');
  assert.equal(loadConfig({ DEEPSEEK_API_KEY: 'synthetic-alias' }).llm.provider, 'relay');
  const forced = loadConfig({ MUSE_LLM_PROVIDER: 'mock', MUSE_LLM_API_KEY: 'synthetic-primary', DEEPSEEK_API_KEY: 'synthetic-alias' });
  assert.equal(forced.llm.provider, 'mock');
  assert.equal(forced.llm.apiKey, undefined);
});

test('HMS approval delivery selects a supported click package and keeps credentials out of the model host', () => {
  const env = {
    MUSE_HMS_CLIENT_ID: '123456789',
    MUSE_HMS_CLIENT_SECRET: 'synthetic-hms-secret',
    MUSE_HMS_INSTALLATION_ID: '70000000-1000-4000-8000-900000000000',
    MUSE_HMS_PUSH_TOKEN: 'synthetic-hms-device-token',
    MUSE_HMS_CLICK_PACKAGE: 'https://fixture.invalid/private',
  };
  assert.equal(loadConfig(env).hmsApprovalPush, undefined);
  const hmsEnv = { ...env, MUSE_APPROVAL_PUSH_PROVIDER: 'hms' };
  const config = loadConfig({ ...hmsEnv, MUSE_HMS_CLICK_PACKAGE: undefined });
  assert.deepEqual(config.hmsApprovalPush, {
    clientId: env.MUSE_HMS_CLIENT_ID, clientSecret: env.MUSE_HMS_CLIENT_SECRET,
    installationId: env.MUSE_HMS_INSTALLATION_ID, pushToken: env.MUSE_HMS_PUSH_TOKEN,
  });
  assert.deepEqual(loadConfig({ ...hmsEnv, MUSE_HMS_CLICK_PACKAGE: ' ' }).hmsApprovalPush, config.hmsApprovalPush);
  const debug = loadConfig({ ...hmsEnv, MUSE_HMS_CLICK_PACKAGE: 'local.muse.reminders' });
  assert.equal(debug.hmsApprovalPush.clickPackage, 'local.muse.reminders');

  const previewEnv = { ...hmsEnv, MUSE_HMS_CLICK_PACKAGE: 'local.muse.reminders.approvalpreview' };
  const preview = loadConfig(previewEnv);
  assert.equal(preview.hmsApprovalPush.clickPackage, previewEnv.MUSE_HMS_CLICK_PACKAGE);
  for (const invalid of [env.MUSE_HMS_CLICK_PACKAGE, 'LOCAL.MUSE.REMINDERS', '//local.muse.reminders', 'local.muse.reminders.fixture']) {
    assert.throws(() => loadConfig({ ...hmsEnv, MUSE_HMS_CLICK_PACKAGE: invalid }),
      (error) => error instanceof ConfigError && error.message.includes('MUSE_HMS_CLICK_PACKAGE') && !error.message.includes(invalid));
  }

  const host = hostEnvironment(preview, previewEnv);
  assert.ok(!Object.keys(host).some((key) => key.startsWith('MUSE_HMS_')));
  const patch = JSON.stringify(hostPatch(preview));
  assert.ok(!patch.includes(env.MUSE_HMS_CLIENT_SECRET) && !patch.includes(env.MUSE_HMS_PUSH_TOKEN));

  const registeredEnv = { ...hmsEnv, MUSE_APPROVAL_PUSH_PROVIDER: 'hms-registered', MUSE_HMS_CLICK_PACKAGE: '',
    MUSE_HMS_INSTALLATION_ID: '', MUSE_HMS_PUSH_TOKEN: '', MUSE_HMS_REGISTRATION_KEY: 'b'.repeat(64),
    MUSE_HMS_PHONE_APPROVAL_CLICK_PACKAGE: 'local.sonetto.fixture', MUSE_PAIRING_TOKEN: 'p'.repeat(43) };
  const registered = loadConfig(registeredEnv);
  assert.equal(registered.hmsApprovalPush, undefined);
  assert.equal(registered.hmsRegisteredApprovalPush.phoneApprovalClickPackage, registeredEnv.MUSE_HMS_PHONE_APPROVAL_CLICK_PACKAGE);
  for (const conflict of [{ MUSE_HMS_PUSH_TOKEN: 'synthetic-old-token' }, { MUSE_HMS_REGISTRATION_KEY: 'synthetic-bad-key' },
    { MUSE_PAIRING_TOKEN: undefined }, { MUSE_HMS_PHONE_APPROVAL_CLICK_PACKAGE: undefined }])
    assert.throws(() => loadConfig({ ...registeredEnv, ...conflict }), ConfigError);
  assert.ok(!JSON.stringify(hostEnvironment(registered, registeredEnv)).includes(registeredEnv.MUSE_HMS_REGISTRATION_KEY));
  assert.ok(!JSON.stringify(hostPatch(registered)).includes(registeredEnv.MUSE_HMS_CLIENT_SECRET));
});

test('invalid configuration fails without exposing supplied values', () => {
  for (const env of [
    { MUSE_PORT: '-1' }, { MUSE_PORT: '1.5' }, { MUSE_PORT: '65536' },
    { MUSE_DSH_TIMEOUT_MS: 'NaN' }, { MUSE_LLM_PROVIDER: 'unknown' },
    { MUSE_HOST: '0.0.0.0' }, { MUSE_OUTPUT_MAX_BYTES: '0' },
    { MUSE_COMMAND_TIMEOUT_MS: '120001' }, { MUSE_APPROVAL_TIMEOUT_MS: '-1' },
    { MUSE_LLM_API_KEY: 'synthetic\nheader' },
    { MUSE_LLM_BASE_URL: 'https://synthetic:password@gateway.example' },
    { MUSE_LLM_BASE_URL: 'https://gateway.example/?key=synthetic' },
    { MUSE_LLM_BASE_URL: 'file:synthetic' },
    { MUSE_BRIEFING_TIME: '7:30' }, { MUSE_BRIEFING_TIME: '24:00' }, { MUSE_BRIEFING_TIME: '07:60' },
    { MUSE_TIMEZONE: 'synthetic-unknown-zone' }, { MUSE_TIMEZONE: '+08:00' },
    { MUSE_WEATHER_PROVIDER: 'synthetic-unknown' }, { MUSE_WEATHER_TIMEOUT_MS: '0' },
    { MUSE_WEATHER_LOCATION: 'synthetic\nprivate' },
    { MUSE_WEATHER_LATITUDE: '90.1' }, { MUSE_WEATHER_LATITUDE: '-90.1' },
    { MUSE_WEATHER_LONGITUDE: '180.1' }, { MUSE_WEATHER_LONGITUDE: '-180.1' },
    { MUSE_WEATHER_LATITUDE: 'NaN' }, { MUSE_WEATHER_LONGITUDE: 'Infinity' },
    { MUSE_WEATHER_LATITUDE: '0x10' }, { MUSE_WEATHER_LONGITUDE: '30,40' },
    { MUSE_WEATHER_LATITUDE: 'synthetic-private-config' },
    { MUSE_APPROVAL_PUSH_PROVIDER: 'synthetic' }, { MUSE_APPROVAL_PUSH_PROVIDER: 'hms' },
    { MUSE_APPROVAL_PUSH_PROVIDER: 'hms', MUSE_HMS_INSTALLATION_ID: 'synthetic-private' },
  ]) {
    assert.throws(() => loadConfig(env), (error) => error instanceof ConfigError && !error.message.includes('synthetic'));
  }
});

test('public weather is opt-in, with public coordinates and the briefing timezone', () => {
  const defaults = loadConfig({ MUSE_WEATHER_PROVIDER: 'open-meteo' });
  assert.equal(defaults.weather.provider, 'open-meteo');
  assert.match(defaults.weather.location, /武汉阳逻/);
  assert.equal(defaults.llm.model, 'deepseek-v4.1-flash');
  const config = loadConfig({ MUSE_WEATHER_PROVIDER: 'open-meteo', MUSE_WEATHER_LATITUDE: '-33.86',
    MUSE_WEATHER_LONGITUDE: '151.21', MUSE_TIMEZONE: 'Australia/Sydney', MUSE_WEATHER_LOCATION: '悉尼公共参考点' });
  assert.equal(config.weather.latitude, -33.86);
  assert.equal(config.weather.longitude, 151.21);
  assert.equal(config.weather.timeZone, config.briefing.timeZone);
  assert.equal(config.weather.timeZone, 'Australia/Sydney');
  assert.equal(config.weather.location, '悉尼公共参考点');
  assert.equal(loadConfig({ MUSE_WEATHER_PROVIDER: 'open-meteo', MUSE_WEATHER_LATITUDE: '0', MUSE_WEATHER_LONGITUDE: '0' }).weather.location, '配置的公共参考地点');
  for (const value of [-90, 90]) assert.equal(loadConfig({ MUSE_WEATHER_LATITUDE: String(value) }).weather.latitude, value);
  for (const value of [-180, 180]) assert.equal(loadConfig({ MUSE_WEATHER_LONGITUDE: String(value) }).weather.longitude, value);
});

test('synthetic sources, daily time and timezone are portable environment settings', () => {
  const config = loadConfig({ MUSE_TIMETABLE_FILE: './samples/table.json', MUSE_MONITOR_FIXTURE: './samples/monitor.json', MUSE_WEATHER_FIXTURE: './samples/weather.json',
    MUSE_WEATHER_PROVIDER: 'unavailable', MUSE_WEATHER_LOCATION: '南京', MUSE_BRIEFING_TIME: '08:15', MUSE_TIMEZONE: 'UTC', MUSE_WEATHER_TIMEOUT_MS: '345' }, '/portable');
  assert.equal(config.timetableFile, resolve('/portable', 'samples/table.json'));
  assert.equal(config.monitorFixtureFile, resolve('/portable', 'samples/monitor.json'));
  assert.equal(config.weather.fixtureFile, resolve('/portable', 'samples/weather.json'));
  assert.equal(config.weather.provider, 'unavailable');
  assert.equal(config.weather.location, '南京');
  assert.equal(config.weather.timeoutMs, 345);
  assert.deepEqual(config.briefing, { time: '08:15', timeZone: 'UTC' });
  const patch = hostPatch(config).find((row) => row.insert?.some((item) => item.id === 'muse-tools')).insert[1].config;
  assert.equal(patch.timetableFile, config.timetableFile);
  assert.equal(patch.timeZone, 'UTC');
});

test('Host gets an isolated environment and secret-free persisted configuration', () => {
  const inherited = { PATH: process.env.PATH, DEEPSEEK_API_KEY: 'synthetic-unrelated', OPENAI_API_KEY: 'synthetic-other', NODE_OPTIONS: '--invalid', DSH_HOME: 'other-home' };
  const mock = loadConfig({});
  const env = hostEnvironment(mock, inherited);
  assert.equal(env.PATH, process.env.PATH);
  assert.equal(env.DEEPSEEK_API_KEY, undefined);
  assert.equal(env.OPENAI_API_KEY, undefined);
  assert.equal(env.NODE_OPTIONS, undefined);
  assert.equal(env.DSH_HOME, mock.dshHome);
  assert.equal(env.HOME, resolve('data/runtime-home'));
  const live = loadConfig({ DEEPSEEK_API_KEY: 'synthetic-alias' });
  const child = hostEnvironment(live, inherited);
  assert.equal(child.MUSE_LLM_API_KEY, 'synthetic-alias');
  assert.equal(child.DEEPSEEK_API_KEY, undefined);
  const patch = hostPatch(live);
  assert.equal(JSON.stringify(patch).includes('synthetic-alias'), false);
  const provider = patch.at(-1).insert[0].config.providers['muse-relay'];
  assert.equal(provider.baseURL, 'https://8888ok.cc/v1');
  assert.equal(provider.apiKeyEnv, 'MUSE_LLM_API_KEY');
  assert.equal(provider.api, 'openai-completions');
});

test('phone owner pairing credential is validated and never passed to the model host', () => {
  const owner = 's'.repeat(43);
  const config = loadConfig({ MUSE_PAIRING_TOKEN: owner });
  assert.equal(config.pairingToken, owner);
  assert.equal(hostEnvironment(config, { MUSE_PAIRING_TOKEN: owner }).MUSE_PAIRING_TOKEN, undefined);
  assert.equal(JSON.stringify(hostPatch(config)).includes(owner), false);
  for (const invalid of ['short', `${owner}\n`, 'x'.repeat(129)]) {
    assert.throws(() => loadConfig({ MUSE_PAIRING_TOKEN: invalid }), error => error instanceof ConfigError && !error.message.includes(invalid));
  }
});

test('the optional owner identity is validated and stays out of the model host environment', () => {
  const config = loadConfig({ MUSE_PAIRING_TOKEN: 't'.repeat(43), MUSE_OWNER_ID: 'muse.owner-1' });
  assert.equal(config.ownerId, 'muse.owner-1');
  assert.equal(hostEnvironment(config).MUSE_OWNER_ID, undefined);
  assert.equal(JSON.stringify(hostPatch(config)).includes('muse.owner-1'), false);
  for (const invalid of ['has space', 'x'.repeat(65), 'secret\nvalue']) {
    assert.throws(() => loadConfig({ MUSE_OWNER_ID: invalid }), error => error instanceof ConfigError && !error.message.includes(invalid));
  }
});
