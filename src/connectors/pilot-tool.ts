import type { ToolActivationContext, ToolDefinition, ToolExecution } from '@deepseek-ai/dsh-tools';
import type { ToolsService } from '@deepseek-ai/dsh-tools';
import { PILOT_CAPABILITY, PILOT_PURPOSE } from './pilot-contract.js';

export const name = 'sonetto-connector-pilot';
export const inject = ['tools'];

function rootId(agent: ToolActivationContext['agent'] | undefined): string | undefined {
  if (!agent) return;
  const header = agent.session.header;
  if (header.parentSession || header.origin === 'subagent' || (header.delegationDepth ?? 0) > 0) return;
  return agent.id;
}

export function apply(ctx: { tools: Pick<ToolsService, 'register' | 'guard'> }): void {
  const url = process.env.SONETTO_CONNECTOR_BRIDGE;
  const token = process.env.SONETTO_CONNECTOR_BRIDGE_TOKEN;
  if (!url || !/^http:\/\/127\.0\.0\.1:\d+\/$/.test(url) || !token) return;

  const permits = new WeakMap<ToolActivationContext['agent'], string>();
  const request = (method: 'GET' | 'POST', runtime: string, signal: AbortSignal, call?: { id: string; permit: string }) =>
    fetch(url, {
      method, redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
      headers: { authorization: `Bearer ${token}`, 'x-sonetto-runtime': runtime,
        ...(call === undefined ? {} : { 'x-sonetto-call': call.id, 'x-sonetto-lease': call.permit }) },
    });

  const tool: ToolDefinition = {
    name: PILOT_CAPABILITY,
    description: PILOT_PURPOSE,
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: { type: 'string' } as never,
      render: (_arguments: unknown, result: unknown) => [{ type: 'text', text: String(result) }],
    },
    async execute(args, exec) {
      const runtime = rootId(exec.agent);
      const permit = exec.agent && permits.get(exec.agent);
      if (!runtime || !permit || exec.parent || typeof args !== 'object' || args === null || Object.keys(args).length) {
        throw new Error('connector_denied');
      }
      try {
        const response = await request('POST', runtime, exec.signal, { id: String(exec.callId), permit });
        if (!response.ok) throw new Error('connector_denied');
        return await response.text();
      } catch {
        throw new Error('connector_denied');
      }
    },
  };
  ctx.tools.register(tool, {
    async when({ agent, signal }: ToolActivationContext) {
      const runtime = rootId(agent);
      if (!runtime) return false;
      permits.delete(agent);
      try {
        const response = await request('GET', runtime, signal);
        if (!response.ok) return false;
        permits.set(agent, await response.text());
        return true;
      } catch { return false; }
    },
  });
  ctx.tools.guard((call: Readonly<ToolExecution>) =>
    call.name === PILOT_CAPABILITY && (!rootId(call.agent) || call.parent) ? 'connector_root_required' : undefined);
}
