import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { DEFAULT_CONTEXT_WINDOW, roleProfile } from '../harness/runtime/role-profile.mjs';

const entry = fileURLToPath(new URL('../harness/run.mjs', import.meta.url));

test('gura Pi pressure gate uses the configured half-window target', () => {
  for (const contextWindow of [16000, 16001, DEFAULT_CONTEXT_WINDOW]) {
    const profile = roleProfile({ role: 'gura', stateDir: '.', contextWindow });
    const { config } = profile.layers.flatMap(layer => layer.insert ?? [])
      .find(layer => layer.id === 'pi-coding-context-compaction');
    assert.equal(config.thresholdRatio, 0.5);
    assert.equal(contextWindow - config.reserveTokens, Math.floor(contextWindow / 2));
  }
});

for (const role of ['Sonetto','gura']) test(role+' product profile publishes compaction after reopen', { timeout: 75000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'sonetto-product-profile-'));
  t.after(() => rm(root, { recursive: true }));
  for (const [role, memory] of [
    ['sonetto', '- [helios@1] Helios OLD_MEMORY\n- [helios@2] Helios NEW_MEMORY\n- [other@2] Helios __forgotten__\n'],
    ['vertin', '- [helios@1] Helios OTHER_ROLE_MEMORY\n'],
  ]) {
    const directory = join(root, 'native', 'memory', role);
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, 'MEMORY.md'), memory);
  }

  const exchanges = [];
  const server = createServer(async (req, res) => {
    const request = JSON.parse(Buffer.concat(await Array.fromAsync(req)));
    exchanges.push(request);
    const compacting = request.messages.some(({content}) => String(content).includes('You are now acting as a compaction engine'));
    const text = compacting ? 'SUMMARY_PRESERVES_HELIOS_GOAL' : 'ALL_RIGHT';
    const frame = (delta, finish_reason) => `data: ${JSON.stringify({
      id: 'profile-fixture', object: 'chat.completion.chunk', created: 1, model: 'profile-fixture',
      choices: [{ index: 0, delta, finish_reason }],
    })}\n\n`;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(frame({ role: 'assistant', content: text }, null) + frame({}, 'stop') + 'data: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const document = join(root, 'source.txt');
  await writeFile(document, 'Existing project material');
  const session = randomUUID();
  let prior = null;
  async function turn(prompt, nextMode='product') {
    const job = randomUUID();
    const child = spawn(process.execPath, [entry, 'Sonetto', document, prompt, '--chat-events'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...process.env,
        MUSE_LLM_BASE_URL: `http://127.0.0.1:${server.address().port}/v1`,
        MUSE_LLM_API_KEY: 'isolated-test', MUSE_LLM_MODEL: 'profile-fixture',
        MUSE_HARNESS_SESSION_ROOT: join(root, 'native'),
        MUSE_HARNESS_SESSION_CLAIM: JSON.stringify({ session, job, version: 'a'.repeat(64),
          previousJob: prior, peerHistory: [] }),
        MUSE_HARNESS_CONTEXT_WINDOW: '16000', MUSE_HARNESS_PROFILE: nextMode,
        MUSE_HARNESS_SECRETARY: role==='Sonetto' ? '1' : '', MUSE_HARNESS_TRIAL: '1', MUSE_HARNESS_PROJECT_MANAGER: role==='gura' ? '1' : '',
        MUSE_HARNESS_MANAGED_PEER: '', MUSE_HARNESS_PROJECT: '', MUSE_HARNESS_CHAT_URL: '',
        MUSE_HARNESS_MAINTENANCE_JOB: '', MUSE_HARNESS_FEEDBACK_ENABLED: '',
        TMPDIR: root, TEMP: root, TMP: root,
      },
    });
    const stdout = [], stderr = [];
    child.stdout.setEncoding('utf8').on('data', chunk => stdout.push(chunk));
    child.stderr.setEncoding('utf8').on('data', chunk => stderr.push(chunk));
    const [code] = await once(child,'close');
    assert.equal(code, 0, stderr.join('') + stdout.join(''));
    prior = job;
    const lines = stdout.join('').trim().split('\n').map(JSON.parse);
    assert.equal(lines.at(-1).text, 'ALL_RIGHT');
    return lines;
  }

  const history = ' alphabetic horizon lantern winter journey river harbor'.repeat(role==='gura' ? 475 : 230);
  const first = await turn('Helios project objective. ' + history);
  const firstRequest = exchanges[0];
  assert.equal(firstRequest.tools.some(({function:tool}) => tool.name === 'recall_role_memory'),role==='Sonetto');
  assert.equal(firstRequest.messages.some(({content}) => String(content).includes('NEW_MEMORY')),role==='Sonetto');
  assert.ok(!JSON.stringify(firstRequest.messages).includes('OLD_MEMORY'));
  assert.ok(!JSON.stringify(firstRequest.messages).includes('OTHER_ROLE_MEMORY'));
  assert.ok(firstRequest.messages.some(({content}) => String(content).includes('当前在试用')));
  assert.equal(first[0].profile, role==='Sonetto' ? 'assistant' : 'developer');
  assert.ok(!firstRequest.tools.some(({function:tool}) => /^hermes_|^pi_bash|^swe_/.test(tool.name)));

  const beforeReopen = await turn('Second unrelated project detail. ' + history);
  const third = await turn('Continue the original Helios objective. '+(role==='gura' ? history : ''));
  const reopened=role==='gura' ? await turn('Continue with the compacted project notes.') : third;
  const native = reopened.find(line => line.nativeSession).nativeSession;
  assert.equal(native.id, first[0].sessionId);
  assert.equal(native.resumed, true);
  assert.ok([...beforeReopen,...third,...reopened].some(line => line.compaction && !line.compaction.failed && line.compaction.sessionId===native.id),
    JSON.stringify({ events: reopened, requests: exchanges.map(({ tools, messages }) => [!!tools, messages.length]) }));
  assert.ok(exchanges.at(-1).messages.some(({content}) => String(content).includes('SUMMARY_PRESERVES_HELIOS_GOAL')));

  const fallback = await turn('Read the same project history in native mode.', 'native');
  assert.equal(fallback[0].profile, 'native');
  assert.equal(fallback.find(line => line.nativeSession).nativeSession.id, native.id);
  assert.ok(!exchanges.at(-1).tools.some(({function:tool}) => tool.name === 'recall_role_memory'));
});
