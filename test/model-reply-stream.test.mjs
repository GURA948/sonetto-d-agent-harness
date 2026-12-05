import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { ModelReplyStream } from '../dist/model-reply-stream.js';
import { openReplyPreview, ReplyPreviewReceiver } from '../dist/reply-preview.js';
import { TemporaryModel } from '../dist/temporary-model.js';
import { until } from './helpers.mjs';

const start = (index, blockType) => ({ type: 'block-start', index, blockType });
const delta = (index, text) => ({ type: 'text-delta', index, text });
const end = (index, text) => ({ type: 'block-end', index, block: { type: 'text', text } });

test('DSH attempt projects nonempty text blocks in first-seen order, preserving whitespace and the first authoritative close', () => {
  // The display event and the final assembler now see the same accepted frames.
  const published = [];
  const state = new ModelReplyStream(100, (value) => published.push(value));
  const startReasoning = start(4, 'reasoning');
  const reasoning = { type: 'reasoning-delta', index: 4, text: 'private' };
  const tool = { type: 'tool-call-delta', index: 9, id: 'call-9', argumentsDelta: '{}' };
  const usage = { type: 'usage', usage: { inputTokens: 1, outputTokens: 3 } };
  for (const chunk of [start(2, 'text'), startReasoning, reasoning, tool, usage, delta(0, 'Second'), delta(2, 'First'),
    delta(0, ' update'), end(1, ' '), end(2, 'Confirmed'), end(0, 'Second update')]) assert.equal(state.push(chunk), chunk);
  for (const chunk of [start(0, 'text'), delta(0, ' late'), end(2, 'late close'), delta(4, 'wrong lane'), delta(9, 'wrong lane'),
    delta(-1, 'invalid'), delta(Number.NaN, 'invalid'), delta(1.5, 'invalid'), delta(8, ''), delta(5, {}),
    { type: 'unrecognized', index: 11 }, { type: 'block-end', index: 11 }, null]) assert.equal(state.push(chunk), undefined);
  assert.deepEqual(published, [
    'Second', 'First\n\nSecond', 'First\n\nSecond update', 'First\n\nSecond update\n\n ', 'Confirmed\n\nSecond update\n\n ',
  ]);
  assert.equal(state.text, 'Confirmed\n\nSecond update\n\n ');
  assert.equal(state.overflowed, false);
});

test('valid finish is preserved once and invalid or missing terminal outcomes cannot become implicit stops', () => {
  const valid = { type: 'finish', reason: { kind: 'max-tokens' }, replayState: { response: {} } };
  const state = new ModelReplyStream(5);
  state.push(delta(0, 'ABCDE'));
  state.push(delta(1, 'oversized'));
  assert.equal(state.text, 'ABCDE');
  assert.equal(state.overflowed, true);
  assert.equal(state.push(valid), valid);
  assert.equal(state.finishKind, 'max-tokens');
  assert.equal(state.push(delta(7, 'Late')), undefined);
  assert.equal(state.push({ type: 'finish', reason: { kind: 'stop' } }), undefined);
  assert.equal(state.incompleteFinish(), undefined);

  for (const invalid of [{ type: 'finish' }, { type: 'finish', reason: { kind: 'unknown' } },
    { type: 'finish', reason: { kind: 'error', failure: {} } }]) {
    const broken = new ModelReplyStream(10);
    assert.equal(broken.push(invalid)?.reason.failure.code, 'MUSE_INVALID_MODEL_FINISH');
    assert.equal(broken.finishKind, 'error');
  }
  const truncated = new ModelReplyStream(10);
  assert.equal(truncated.incompleteFinish()?.reason.failure.code, 'MUSE_INVALID_MODEL_FINISH');
});

test('loopback preview revises earlier text and a stale attempt cannot append or clear the new one', async (t) => {
  const receiver = new ReplyPreviewReceiver();
  t.after(() => receiver.close());
  const environment = await receiver.start();
  for (const [name, value] of Object.entries(environment)) {
    const original = process.env[name];
    t.after(() => original === undefined ? delete process.env[name] : process.env[name] = original);
    process.env[name] = value;
  }
  const seen = [];
  receiver.observe('runtime', { turnId: 'turn', update: (text) => seen.push(text) });
  const first = openReplyPreview('runtime', 'turn', 1);
  assert.ok(first);
  first.publish('First draft');
  await until(() => seen.at(-1) === 'First draft');
  first.publish('First draft expanded');
  await until(() => seen.at(-1) === 'First draft expanded');
  first.publish('Revised first');
  await until(() => seen.at(-1) === 'Revised first');

  const next = openReplyPreview('runtime', 'turn', 2);
  assert.ok(next);
  next.publish('Latest attempt');
  await until(() => seen.at(-1) === 'Latest attempt');
  first.publish('Stale');
  first.finish(false);
  next.publish('Latest attempt finished');
  await until(() => seen.at(-1) === 'Latest attempt finished');
  next.finish(false);
  await until(() => seen.at(-1) === '');
  assert.deepEqual(seen, ['', 'First draft', 'First draft expanded', 'Revised first', '', 'Latest attempt', 'Latest attempt finished', '']);
});

test('the installed temporary relay streams only text and accepts stop, while length and cancellation fail', async (t) => {
  let calls = 0;
  const model = 'deepseek-v4.1-flash';
  const server = createServer(async (request, response) => {
    for await (const _ of request) { /* Consume the synthetic request. */ }
    const call = ++calls;
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const frame = (delta, finish_reason = null) => response.write(`data: ${JSON.stringify({
      id: 'synthetic-temporary-reply', object: 'chat.completion.chunk', created: 1, model,
      choices: [{ index: 0, delta, finish_reason }],
    })}\n\n`);
    frame({ role: 'assistant', reasoning_content: 'Private relay reasoning' });
    frame({ content: `Visible response ${call}` });
    frame({}, call === 2 ? 'length' : 'stop');
    response.end('data: [DONE]\n\n');
  });
  t.after(() => { server.closeAllConnections(); server.close(); });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const temporary = new TemporaryModel({ turnTimeoutMs: 5000, llm: {
    provider: 'relay', model, baseUrl: `http://127.0.0.1:${server.address().port}`, apiKey: 'synthetic-only',
  } });
  t.after(() => temporary.close());
  const turns = [{ id: 'synthetic-id', message: 'Synthetic request', reply: null }];
  const drafts = [];
  const stop = await temporary.reply(turns, new AbortController().signal, (text) => drafts.push(text));
  assert.equal(stop, 'Visible response 1');
  assert.deepEqual(drafts, [stop]);
  await assert.rejects(temporary.reply(turns, new AbortController().signal), { code: 'temporary_model_failed' });
  const cancelled = new AbortController();
  await assert.rejects(temporary.reply(turns, cancelled.signal, () => cancelled.abort()), { code: 'temporary_model_failed' });
  assert.equal(calls, 3);
});
