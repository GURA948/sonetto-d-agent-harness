import type { ToolsService } from '@deepseek-ai/dsh-tools';
import { QQ_PILOT_CAPABILITY, QQ_PILOT_PURPOSE } from './connector-offer.js';
import { PILOT_CAPABILITY } from './pilot-contract.js';
import { apply as applyLeaseTool } from './pilot-tool.js';

export const name = 'sonetto-connector-qq-pilot';
export const inject = ['tools'];

/** Reuse the fixed argument, root-agent and lease checks of the already pinned synthetic tool. */
export function apply(ctx: { tools: Pick<ToolsService, 'register' | 'guard'> }): void {
  applyLeaseTool({ tools: {
    register: (tool, options) => ctx.tools.register({ ...tool, name: QQ_PILOT_CAPABILITY, description: QQ_PILOT_PURPOSE }, options),
    guard: check => ctx.tools.guard(call => call.name === QQ_PILOT_CAPABILITY
      ? check({ ...call, name: PILOT_CAPABILITY }) : undefined),
  } });
}
