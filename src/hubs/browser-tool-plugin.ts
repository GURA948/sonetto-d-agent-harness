/**
 * P0-05b child-side browser tool for the hubs preview profile. It registers one
 * narrow `muse_hub_browser` tool and talks only to the parent typed bridge with the
 * agent token; it never sees CDP, does not expose open/takeover/hand-back, and uses
 * `exec.agent.session.id` as the task id. A guard requires a running turn, and the
 * bridge role gate rejects owner ops even if this file were altered.
 */
import { createBrowserBridgeClient, type BrowserStatus } from '../browser/browser-bridge.js';
export const name = 'sonetto-hubs-browser-tool';
export const inject = ['tools'];
const TOOL = 'muse_hub_browser';
const PARAMETERS = {
  type: 'object', additionalProperties: false, required: ['action'],
  properties: {
    action: { type: 'string', enum: ['status', 'read', 'click', 'type'] },
    selector: { type: 'string', minLength: 1, maxLength: 200 },
    text: { type: 'string', minLength: 1, maxLength: 1_000 },
  },
} as const;
const OUTPUT = { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false } as const;
const ACTIONS = ['status', 'read', 'click', 'type'] as const;
type Action = (typeof ACTIONS)[number];

function taskIdOf(exec: any): string | undefined {
  const id = exec?.agent?.session?.id;
  return typeof id === 'string' && id.length > 0 && id.length <= 300 ? id : undefined;
}
const denied = (reason: string): never => { throw new Error(`browser tool denied: ${reason}`); };
const boundedSelector = (value: unknown): string => {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > 200 || /[\u0000-\u001f\u007f]/.test(value)) return denied('invalid_selector');
  return value;
};
/** State text only: no HTML, cookies, lease tokens or bridge credentials reach the model. */
function statusText(status: BrowserStatus): string {
  return JSON.stringify({ taskId: status.taskId, state: status.state, controlEpoch: status.controlEpoch, lostReason: status.lostReason });
}
export function apply(ctx: any): void {
  const url = process.env.HUB_BROWSER_URL;
  const token = process.env.HUB_BROWSER_TOKEN;
  if (!url || !token) return; // browser plane not wired: no model-facing tool at all
  const client = createBrowserBridgeClient({ url, token, timeoutMs: 10_000 });
  const drive = async (args: any, exec: any): Promise<{ text: string }> => {
    const taskId = taskIdOf(exec);
    if (taskId === undefined) return denied('no_session');
    if (exec?.agent?.status !== 'running') return denied('turn_not_running');
    const action = args?.action;
    if (!ACTIONS.includes(action)) denied('invalid_action');
    const selector = action === 'status' ? '' : boundedSelector(args?.selector);
    if (action === 'type' && (typeof args?.text !== 'string' || args.text.length === 0 || args.text.length > 1_000)) denied('invalid_text');
    const status = await client.status(taskId!);
    if (status.state === 'user_control') denied('user_in_control');
    if (status.state !== 'agent') denied(status.state);
    if (action === 'status') return { text: statusText(status) };
    if (action === 'read') {
      const text = await client.read({ taskId: taskId!, selector, epoch: status.runtimeEpoch, controlEpoch: status.controlEpoch });
      return { text: text.slice(0, 2_000) };
    }
    if (action === 'click') {
      const point = await client.click({ taskId: taskId!, selector, epoch: status.runtimeEpoch, controlEpoch: status.controlEpoch });
      return { text: JSON.stringify({ ok: true, ...point }) };
    }
    await client.type({ taskId: taskId!, selector, text: args.text as string, epoch: status.runtimeEpoch, controlEpoch: status.controlEpoch });
    return { text: JSON.stringify({ ok: true }) };
  };
  /** Bridge/authority codes stay observable in the model-facing error text. */
  const run = async (args: any, exec: any): Promise<{ text: string }> => {
    try { return await drive(args, exec); }
    catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      if (typeof code === 'string' && code.length > 0) return denied(code);
      throw error;
    }
  };
  const definition = {
    name: TOOL, description: 'Observe and drive the one browser tab bound to this task (status/read/click/type).',
    parameters: PARAMETERS,
    output: { schema: OUTPUT as never, render: (_args: unknown, value: unknown) => [{ type: 'text', text: String((value as { text: string }).text) }] },
    execute: run,
  };
  ctx.tools.register(definition);
  ctx.tools.guard((exec: any) => {
    if (exec?.name !== TOOL) return undefined;
    if (taskIdOf(exec) === undefined) return 'browser tool requires a session';
    if (exec?.agent?.status !== 'running') return 'browser tool requires a running turn';
    return undefined;
  });
}
