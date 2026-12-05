import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { loadConfig } from '../dist/config.js';
import { prepareDirectories } from '../dist/workspace.js';
import { StateStore } from '../dist/state.js';

export function syntheticDshRun(sessionId, text, reason = 'completed') {
  return { sessionId, finalResponse: text, notifications: [], events: [
    { type: 'turn/start', seq: 0, data: { turn: 1 } },
    { type: 'assistant/message', seq: 1, surfaceOp: 'append', data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text }] } } },
    { type: 'turn/end', seq: 2, data: { turn: 1, reason: { kind: reason } } },
  ] };
}

export async function fixture(t, extra = {}, now) {
  await mkdir('.test-data', { recursive: true });
  const dataDir = await mkdtemp(resolve('.test-data/p1b-'));
  const config = loadConfig({ MUSE_LLM_PROVIDER: 'mock', MUSE_DATA_DIR: dataDir, ...extra });
  await prepareDirectories(config);
  const store = new StateStore(config.dataDir, now);
  const cleanups = [];
  t.after(async () => {
    try { for (const cleanup of cleanups) await cleanup(); }
    finally { try { store.close(); } catch {} await rm(dataDir, { recursive: true, force: true }); }
  });
  return { config, store, cleanup: (fn) => cleanups.unshift(fn) };
}

export function activeTurn(store, text = 'synthetic user content') {
  const session = store.createSession();
  const turn = store.createTurn(session.id, text);
  store.setTurn(turn.id, 'running');
  return { session, turn };
}

export function fakeExecutor() {
  return { calls: [], available: () => true, close: async () => {},
    async execute(request) {
      this.calls.push(request);
      return { status: 'succeeded', stdout: 'synthetic output', stderr: '', exitCode: 0, truncated: false };
    } };
}

export async function until(fn, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await delay(10);
  }
  assert.fail('expected state did not arrive within the test deadline');
}

export async function stdioAllowed(t) {
  const child = spawn(process.execPath, ['-e', 'process.stdout.write("muse-stdio-probe")'], { env: {}, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  let code;
  try { code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); }); }
  catch (error) {
    if (!['EPERM', 'EACCES'].includes(error.code)) throw error;
    t.skip('当前沙箱禁止 Node 子进程或管道；须在普通 Ubuntu 重跑真实进程检查。');
    return false;
  }
  assert.equal(code, 0, 'Node stdio probe must exit normally');
  if (output === '') {
    t.skip('当前沙箱截断 Node 子进程管道；此项真实 SDK/命令检查必须在允许本机 stdio 的普通 Ubuntu 重跑。');
    return false;
  }
  assert.equal(output, 'muse-stdio-probe', 'unexpected probe output is a failure, not a sandbox skip');
  return true;
}

/** Exercise the actual HTTP handler without requiring a loopback listener. */
export async function request(handler, method, url, value, headers = {}) {
  const result = await rawRequest(handler, method, url, value, headers);
  return { status: result.status, body: JSON.parse(result.text) };
}

/** Capture real static bytes and headers, as well as JSON, without a TCP listener. */
export async function rawRequest(handler, method, url, value, headers = {}) {
  const req = Readable.from(value === undefined ? [] : [Buffer.from(typeof value === 'string' ? value : JSON.stringify(value))]);
  Object.assign(req, { method, url, headers: { host: '127.0.0.1:3000', 'content-type': 'application/json', ...headers } });
  let result;
  const responseHeaders = {};
  const res = { statusCode: 200, setHeader(name, value) { responseHeaders[name.toLowerCase()] = value; }, end(content) {
    const bytes = content === undefined ? Buffer.alloc(0) : Buffer.from(content);
    result = { status: this.statusCode, headers: responseHeaders, bytes, text: bytes.toString('utf8') };
  } };
  await handler(req, res);
  return result;
}
