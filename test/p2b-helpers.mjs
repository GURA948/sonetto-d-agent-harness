import assert from 'node:assert/strict';
import { Context } from '@deepseek-ai/cordis';
import LlmRuntime from '@deepseek-ai/dsh-llm';
import { ToolsService } from '@deepseek-ai/dsh-tools';
import { apply as registerTools } from '../dist/dsh-tools-plugin.js';
import { apply as registerMock } from '../dist/mock-provider.js';
import { ConversationService } from '../dist/conversation.js';
import { createLogger } from '../dist/logger.js';
import { apiHandler } from '../dist/server.js';
import { fixture, syntheticDshRun } from './helpers.mjs';

export const success = syntheticDshRun;

/** Real registered tools and model seam, in-process Host adapter; not a subprocess/SDK substitute test. */
export async function lifeFixture(t, extra = {}, secrets = []) {
  const base = await fixture(t, extra);
  const ctx = new Context(), contexts = [];
  ctx.provide('systemPrompt', { tools() {}, context(value) { contexts.push(value); } });
  ctx.provide('approval', { request() { assert.fail('life tools must not enter command approval'); } });
  const tools = new ToolsService(ctx), llm = new LlmRuntime(ctx);
  registerMock(ctx);
  registerTools(ctx, { ...base.config, timeZone: base.config.briefing.timeZone });
  const history = new Map(), byRuntime = new Map(), calls = [];
  let hostError;
  const host = { async close() {}, async run(sessionId, text, _resume, _observe, runtimeId = sessionId) {
    try {
      const previous = byRuntime.get(runtimeId) || [];
      const agent = { session: { id: runtimeId, deriveMessages: () => previous } };
      const user = { id: `${sessionId}-${previous.length}`, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] };
      const admission = await ctx.waterfall('agent/pre-step', { agent }, () => ({ kind: 'enter', messages: [user] }));
      assert.equal(admission.kind, 'enter');
      const messages = [...previous, ...admission.messages];
      byRuntime.set(runtimeId, messages);
      history.set(sessionId, messages);
      for (let step = 0; step < 5; step++) {
        const chunks = [];
        for await (const chunk of llm.stream({ provider: 'muse-mock', model: 'synthetic', messages, sessionId: runtimeId })) chunks.push(chunk);
        const block = chunks.find((row) => row.type === 'block-end')?.block;
        assert.ok(block, 'mock must produce a complete block');
        if (block.type === 'text') return success(sessionId, block.text);
        const execution = { name: block.name, agent, callId: block.id, signal: new AbortController().signal };
        assert.equal(tools.checkGuards(execution), undefined);
        const args = JSON.parse(block.arguments);
        calls.push({ sessionId, name: block.name, args });
        const definition = tools.get(block.name);
        const value = await definition.execute(args, execution);
        messages.push({ id: `${block.id}-assistant`, role: 'assistant', source: { kind: 'model', provider: 'muse-mock', model: 'synthetic' }, content: [block] });
        messages.push({ id: `${block.id}-result`, role: 'tool', source: { kind: 'tool', callId: block.id }, content: [{ type: 'text', text: JSON.stringify(value) }] });
      }
      assert.fail('unexpected repeated tool loop');
    } catch (error) { hostError = error; throw error; }
  } };
  const logs = [];
  const chat = new ConversationService(base.store, host, createLogger(secrets, (line) => logs.push(line)), secrets);
  base.cleanup(async () => { await chat.close(); await ctx.fiber.dispose(); });
  const send = async (sessionId, message) => {
    const turn = chat.send(sessionId, message); await chat.settled();
    if (hostError) throw hostError;
    return chat.turn(turn.id);
  };
  return { ...base, chat, api: apiHandler(base.config, chat), send, tools, contexts, logs, calls, history };
}
