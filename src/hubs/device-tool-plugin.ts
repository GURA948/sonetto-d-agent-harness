/**
 * P0-05c child-side device tool. One narrow `muse_hub_device` tool talks only to
 * the parent device bridge with the agent token; the task id is the current
 * session, and the bridge resolves the owner-bound node. No node id, epoch or
 * action target is accepted from the model, and the guard requires a running turn.
 */
export const name = 'sonetto-hubs-device-tool';
export const inject = ['tools'];
const TOOL = 'muse_hub_device';
const PARAMETERS = {
  type: 'object', additionalProperties: false, required: ['action'],
  properties: { action: { type: 'string', enum: ['status', 'read', 'write'] } },
} as const;
const OUTPUT = { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false } as const;
const ACTIONS = ['status', 'read', 'write'] as const;
const denied = (reason: string): never => { throw new Error(`device tool denied: ${reason}`); };
function taskIdOf(exec: any): string | undefined {
  const id = exec?.agent?.session?.id;
  return typeof id === 'string' && id.length > 0 && id.length <= 200 ? id : undefined;
}
async function rpc(url: string, token: string, op: string, taskId: string): Promise<unknown> {
  let response: Awaited<ReturnType<typeof fetch>>;
  try {
    response = await fetch(url, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ op, taskId, args: {} }), signal: AbortSignal.timeout(15_000),
    });
  } catch { return denied('bridge_unreachable'); }
  let payload: unknown = null;
  try { payload = await response.json(); } catch { payload = null; }
  if (!response.ok) {
    const code = payload !== null && typeof payload === 'object' && typeof (payload as { code?: unknown }).code === 'string'
      ? (payload as { code: string }).code : 'bridge_error';
    denied(code);
  }
  if (payload === null || typeof payload !== 'object' || !('result' in payload)) denied('invalid_response');
  return (payload as { result: unknown }).result;
}
export function apply(ctx: any): void {
  const url = process.env.HUB_DEVICE_URL;
  const token = process.env.HUB_DEVICE_TOKEN;
  if (!url || !token) return; // device plane not wired: no model-facing tool
  const run = async (args: any, exec: any): Promise<{ text: string }> => {
    const taskId = taskIdOf(exec);
    if (taskId === undefined) denied('no_session');
    if (exec?.agent?.status !== 'running') denied('turn_not_running');
    const action = args?.action;
    if (!ACTIONS.includes(action)) denied('invalid_action');
    const result = await rpc(url, token, action, taskId!);
    const text = typeof result === 'string' ? result : JSON.stringify(result);
    return { text: text.slice(0, 2_000) };
  };
  const definition = {
    name: TOOL, description: 'Read or write the one device node bound to this task (status/read/write).',
    parameters: PARAMETERS,
    output: { schema: OUTPUT as never, render: (_args: unknown, value: unknown) => [{ type: 'text', text: String((value as { text: string }).text) }] },
    execute: run,
  };
  ctx.tools.register(definition);
  ctx.tools.guard((exec: any) => {
    if (exec?.name !== TOOL) return undefined;
    if (taskIdOf(exec) === undefined) return 'device tool requires a session';
    if (exec?.agent?.status !== 'running') return 'device tool requires a running turn';
    return undefined;
  });
}
