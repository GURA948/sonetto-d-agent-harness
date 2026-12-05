/** P0-04a adapter boundary (synthetic only): callers inject transport; adapters only validate, call and project. */
export type McpToolCaller = (method: string, args: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>;

/** MCP tools/list entry chosen by the host. */
export interface ObservedToolSchema { readonly name: string; readonly inputSchema: unknown }
/** Whitelisted projections; missing or wrongly typed fields are omitted. */
export interface SanitizedTask { id: string; projectId?: string; title?: string; status?: string; dueDate?: string; priority?: number }
export interface SanitizedProject { id: string; name: string }
export interface SanitizedTaskList { readonly tasks: SanitizedTask[] }
export interface SanitizedProjectList { readonly projects: SanitizedProject[] }
export type SanitizedDidaResult = SanitizedTask | SanitizedTaskList | SanitizedProjectList;
export type AdapterErrorCode = "unknown_method" | "invalid_args" | "caller_failed" | "invalid_result" | "aborted";

/** Fixed messages: upstream text, stacks, tokens and raw JSON never surface. */
export class AdapterError extends Error {
  readonly code: AdapterErrorCode;
  constructor(code: AdapterErrorCode) { super(`adapter: ${code}`); this.name = "AdapterError"; this.code = code; }
}
