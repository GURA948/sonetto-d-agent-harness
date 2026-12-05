import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { writeFile } from 'node:fs/promises';
import test from 'node:test';
import { MockAdapter, loadMockScript } from '../dist/mock-provider.js';
import { fixture } from './helpers.mjs';

const user = (text) => ({ id: 'synthetic-user', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] });
const tool = (status, message = '') => ({ id: 'synthetic-result', role: 'tool', source: { kind: 'tool', callId: 'synthetic-call' }, content: [{ type: 'text', text: JSON.stringify({ status, message, stdout: status === 'succeeded' ? 'actual synthetic result' : '' }) }] });
async function generate(adapter, messages) {
  const chunks = [];
  for await (const chunk of adapter.stream({ provider: 'muse-mock', model: 'synthetic', messages })) chunks.push(chunk);
  return chunks;
}

test('scripted mock emits actual tool-call streams and explains denial without retrying', async () => {
  const script = loadMockScript(resolve('test/fixtures/p1b-mock.json'));
  const adapter = new MockAdapter(script);
  const first = await generate(adapter, [user('合成删除')]);
  const call = first.find((item) => item.type === 'block-end').block;
  assert.equal(call.type, 'tool-call');
  assert.equal(call.name, 'muse_command');
  assert.equal(JSON.parse(call.arguments).command, 'rm -- sample.txt');
  assert.equal(first.at(-1).reason.kind, 'tool-calls');
  for (const status of ['blocked', 'cancelled', 'timed_out', 'unknown']) {
    const denied = await generate(adapter, [user('合成删除'), tool(status, '没有确认，未执行。')]);
    assert.equal(denied.some((item) => item.type === 'tool-call-delta'), false);
    assert.equal(denied.find((item) => item.type === 'block-end').block.text, '没有确认，未执行。');
  }
});

test('mock uses resumed DSH message history and keeps separate histories independent', async () => {
  const adapter = new MockAdapter();
  const old = await generate(adapter, [user('合成首条'), user('接着聊')]);
  const fresh = await generate(adapter, [user('接着聊')]);
  assert.match(old.find((item) => item.type === 'block-end').block.text, /此前有 1 条/);
  assert.match(fresh.find((item) => item.type === 'block-end').block.text, /此前有 0 条/);
});

test('mock script validation reports no private file contents', async (t) => {
  const { config } = await fixture(t);
  const path = join(config.dataDir, 'bad-script.json');
  for (const content of ['synthetic-private-invalid', '{"turns":[{"match":"x","commands":[{"command":"x","env":{"secret":"synthetic"}}]}]}']) {
    await writeFile(path, content);
    assert.throws(() => loadMockScript(path), (error) => error.message === 'mock_script_invalid');
  }
});
