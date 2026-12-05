import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { loadConfig } from '../dist/config.js';
import { DshHost, HostError, successfulRun } from '../dist/dsh-host.js';
import { MockAdapter, MOCK_RESPONSE } from '../dist/mock-provider.js';
import { syntheticDshRun } from './helpers.mjs';

async function fixture(t, extra = {}) {
  await mkdir('.test-data', { recursive: true });
  const dataDir = await mkdtemp(resolve('.test-data/host-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  return loadConfig({ MUSE_DATA_DIR: dataDir, ...extra });
}

const success = () => syntheticDshRun('synthetic', MOCK_RESPONSE);

test('mock adapter returns deterministic DSH stream without network or user content', async () => {
  const chunks = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = () => { throw new Error('mock must never use network'); };
  try {
    for await (const chunk of new MockAdapter().stream({ provider: 'muse-mock', model: 'example', messages: [] })) chunks.push(chunk);
  } finally { globalThis.fetch = originalFetch; }
  assert.equal(chunks.find((chunk) => chunk.type === 'block-end').block.text, MOCK_RESPONSE);
  assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'stop' } });
});

test('official SDK launch owns startup, check and idempotent close with isolated mock env', async (t) => {
  const config = await fixture(t);
  let options;
  let starts = 0, closes = 0, runs = 0;
  const host = new DshHost(config, (value) => {
    options = value;
    return { start: async () => { starts++; }, run: async () => { runs++; return success(); }, close: async () => { closes++; } };
  });
  await host.start();
  assert.equal(starts, 1);
  assert.equal(options.provider, 'muse-mock');
  assert.equal(options.launch.command, process.execPath);
  assert.ok(options.launch.args.includes('sdk-minimal'));
  assert.equal(options.launch.env.MUSE_LLM_API_KEY, undefined);
  assert.equal(options.launch.env.DEEPSEEK_API_KEY, undefined);
  const overlay = JSON.parse(await readFile(join(config.dshHome, 'muse.patch.json'), 'utf8'));
  assert.equal(overlay.find((item) => item.id === 'persistent-bash').disabled, true);
  await host.check();
  await host.close();
  await host.close();
  assert.equal(closes, 1);
  assert.equal(runs, 1);
});

test('model errors that resolve run() still fail the check and close the Host', async (t) => {
  const config = await fixture(t, { MUSE_LLM_API_KEY: 'synthetic-model-secret' });
  let closes = 0;
  const host = new DshHost(config, () => ({
    start: async () => {}, close: async () => { closes++; },
    run: async () => syntheticDshRun('synthetic', 'synthetic-model-secret', 'error'),
  }));
  await host.start();
  const overlay = await readFile(join(config.dshHome, 'muse.patch.json'), 'utf8');
  assert.equal(overlay.includes('synthetic-model-secret'), false);
  await assert.rejects(host.check(), (error) => error instanceof HostError && !error.message.includes('synthetic-'));
  assert.equal(closes, 1);
  assert.equal(successfulRun({ ...success(), events: [] }), false);
  assert.equal(successfulRun(syntheticDshRun('synthetic', '')), false);
});

test('startup failure and a stalled model call release the owned subprocess', async (t) => {
  const config = await fixture(t, { MUSE_DSH_TIMEOUT_MS: '100' });
  let closes = 0;
  const broken = new DshHost(config, () => ({
    start: async () => { throw new Error('Authorization: Bearer test-token'); },
    run: async () => success(), close: async () => { closes++; },
  }));
  await assert.rejects(broken.start(), (error) => error instanceof HostError && !error.message.includes('synthetic-'));
  const stalled = new DshHost(config, () => ({ start: async () => {}, run: () => new Promise(() => {}), close: async () => { closes++; } }));
  await stalled.start();
  await assert.rejects(stalled.check(), HostError);
  assert.equal(closes, 2);
});

test('resumed chat explicitly restores the session once, then reuses the owned live session', async (t) => {
  const config = await fixture(t);
  const requests = [], runs = [];
  const host = new DshHost(config, () => ({ start: async () => {}, close: async () => {},
    client: { request: async (...args) => { requests.push(args); } },
    run: async (input, options) => { runs.push({ input, options }); return success(); } }));
  await host.start();
  await host.run('synthetic-session', 'synthetic-first', true);
  await host.run('synthetic-session', 'synthetic-second', true);
  assert.deepEqual(requests, [['session/resume', { sessionId: 'synthetic-session' }]]);
  assert.equal(runs[1].options.sessionId, 'synthetic-session');
  await host.close();
});

test('chat timeout reaps Host; failed resume never silently replaces persisted history', async (t) => {
  const config = await fixture(t, { MUSE_TURN_TIMEOUT_MS: '100' });
  let closes = 0, runs = 0;
  const stalled = new DshHost(config, () => ({ start: async () => {}, close: async () => { closes++; },
    run: () => new Promise(() => {}), client: { request: async () => {} } }));
  await stalled.start();
  await assert.rejects(stalled.run('synthetic-session', 'synthetic-message', false), HostError);
  assert.equal(closes, 1);
  const missing = new DshHost(config, () => ({ start: async () => {}, close: async () => { closes++; },
    run: async () => { runs++; return success(); }, client: { request: async () => { throw new Error('synthetic-private-failure'); } } }));
  await missing.start();
  await assert.rejects(missing.run('missing-session', 'synthetic-message', true), (error) => error instanceof HostError && !error.message.includes('synthetic-private'));
  assert.equal(runs, 0);
  assert.equal(closes, 2);
});

test('image input is off by default: no route image declaration and no second offload owner', async (t) => {
  const config = await fixture(t, { MUSE_LLM_PROVIDER: 'auto', MUSE_LLM_API_KEY: 'synthetic-model-key' });
  const host = new DshHost(config, () => ({ start: async () => {}, close: async () => {}, run: async () => success() }));
  await host.start();
  const overlay = JSON.parse(await readFile(`${config.dshHome}/muse.patch.json`, 'utf8'));
  const serialized = JSON.stringify(overlay);
  assert.equal(serialized.includes('context-attachment-manager'), false);
  assert.equal(serialized.includes('vendor/cam-dsh'), false);
  assert.equal(overlay.some((entry) => entry.id === 'image-offload'), false);
  const provider = overlay.find((entry) => Array.isArray(entry.insert) && entry.insert.some((item) => item.id === 'muse-llm'));
  const route = provider.insert.find((item) => item.id === 'muse-llm').config.providers['muse-relay'];
  assert.equal(route.defaultInput, undefined);
  const tools = overlay.find((entry) => Array.isArray(entry.insert) && entry.insert.some((item) => item.id === 'muse-tools'));
  assert.equal(tools.insert.find((item) => item.id === 'muse-tools').config.imageInput, false);
  await host.close();
});

test('image input switch declares the image route and installs one CAM offload owner', async (t) => {
  const config = await fixture(t, { MUSE_IMAGE_INPUT: '1', MUSE_LLM_PROVIDER: 'auto', MUSE_LLM_API_KEY: 'synthetic-model-key' });
  const inputs = [];
  const host = new DshHost(config, () => ({ start: async () => {}, close: async () => {},
    run: async (input) => { inputs.push(input); return success(); } }));
  await host.start();
  const overlay = JSON.parse(await readFile(`${config.dshHome}/muse.patch.json`, 'utf8'));
  const provider = overlay.find((entry) => Array.isArray(entry.insert) && entry.insert.some((item) => item.id === 'muse-llm'));
  const route = provider.insert.find((item) => item.id === 'muse-llm').config.providers['muse-relay'];
  assert.deepEqual(route.defaultInput, ['text', 'image']);
  assert.equal(overlay.some((entry) => entry.id === 'image-offload' && entry.disabled === true), true);
  const tools = overlay.find((entry) => Array.isArray(entry.insert) && entry.insert.some((item) => item.id === 'muse-tools'));
  assert.equal(tools.insert.find((item) => item.id === 'muse-tools').config.imageInput, true);
  const cam = overlay.filter((entry) => Array.isArray(entry.insert))
    .flatMap((entry) => entry.insert).filter((item) => item.id === 'context-attachment-manager');
  assert.equal(cam.length, 1);
  assert.match(cam[0].name, /vendor[\\/]cam-dsh[\\/]index\.js$/);

  const blocks = [
    { type: 'text', text: '看图' },
    { type: 'image', data: 'AAAA', mimeType: 'image/png', name: 'synthetic.png' },
  ];
  await host.run('synthetic-session', blocks, false);
  assert.deepEqual(inputs[0], blocks);
  await host.close();
});

test('offload can be turned off while image input stays on (same-entry A/B)', async (t) => {
  const config = await fixture(t, { MUSE_IMAGE_INPUT: '1', MUSE_IMAGE_OFFLOAD: '0', MUSE_LLM_PROVIDER: 'auto', MUSE_LLM_API_KEY: 'synthetic-model-key' });
  const host = new DshHost(config, () => ({ start: async () => {}, close: async () => {}, run: async () => success() }));
  await host.start();
  const overlay = JSON.parse(await readFile(`${config.dshHome}/muse.patch.json`, 'utf8'));
  const serialized = JSON.stringify(overlay);
  assert.equal(serialized.includes('context-attachment-manager'), false);
  assert.equal(overlay.some((entry) => entry.id === 'image-offload'), false);
  const provider = overlay.find((entry) => Array.isArray(entry.insert) && entry.insert.some((item) => item.id === 'muse-llm'));
  const route = provider.insert.find((item) => item.id === 'muse-llm').config.providers['muse-relay'];
  assert.deepEqual(route.defaultInput, ['text', 'image']);
  const tools = overlay.find((entry) => Array.isArray(entry.insert) && entry.insert.some((item) => item.id === 'muse-tools'));
  assert.equal(tools.insert.find((item) => item.id === 'muse-tools').config.imageInput, true);
  await host.close();
});
