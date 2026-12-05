/** Dida365 (TickTick) narrow read-only adapter: injected MCP caller, four approved
 * methods, the adapter's own strict schemas, digest verification, whitelist projection. */
import { schemaFingerprint } from "../catalog.js";
import type { CapabilityDefinition, ConnectorDefinition } from "../catalog.js";
import type {
  McpToolCaller, ObservedToolSchema, SanitizedDidaResult, SanitizedProject, SanitizedProjectList,
  SanitizedTask, SanitizedTaskList,
} from "./types.js";
import { AdapterError } from "./types.js";

export const DIDA365_METHODS = ["search_task", "get_task_by_id", "filter_tasks", "list_projects"] as const;
export type Dida365Method = (typeof DIDA365_METHODS)[number];

interface LeafSchema {
  readonly type: "string" | "integer";
  readonly minLength?: number; readonly maxLength?: number;
  readonly minimum?: number; readonly maximum?: number;
  readonly enum?: readonly string[];
}
interface ObjectSchema {
  readonly type: "object"; readonly additionalProperties: false;
  readonly properties: Readonly<Record<string, LeafSchema>>; readonly required: readonly string[];
}
const text = (maxLength: number): LeafSchema => ({ type: "string", minLength: 1, maxLength });
const limit = (minimum: number, maximum: number): LeafSchema => ({ type: "integer", minimum, maximum });

/** Approved schemas are the adapter's own; digests come from exactly these objects. */
export const DIDA365_APPROVED_SCHEMAS: Readonly<Record<Dida365Method, ObjectSchema>> = {
  search_task: { type: "object", additionalProperties: false, required: ["query"], properties: { query: text(256), limit: limit(1, 50) } },
  get_task_by_id: { type: "object", additionalProperties: false, required: ["taskId"], properties: { taskId: text(128) } },
  filter_tasks: { type: "object", additionalProperties: false, required: ["projectId"],
    properties: { projectId: text(128), limit: limit(1, 50), status: { type: "string", enum: ["open", "completed"] } } },
  list_projects: { type: "object", additionalProperties: false, required: [], properties: {} },
};

const isMethod = (value: string): value is Dida365Method => (DIDA365_METHODS as readonly string[]).includes(value);

export function approvedSchemaDigest(method: string): string {
  if (!isMethod(method)) throw new AdapterError("unknown_method");
  return schemaFingerprint(DIDA365_APPROVED_SCHEMAS[method]);
}

const CAPABILITIES: readonly CapabilityDefinition[] = DIDA365_METHODS.map((method) => ({
  capabilityId: `ticktick.${method}`, method, access: "read", schemaDigest: approvedSchemaDigest(method), scope: "ticktick.read",
  accountTypes: ["ticktick"], idempotent: true, sensitiveFields: [], maturity: "supported",
}));

export const DIDA365_DEFINITION: ConnectorDefinition = Object.freeze({
  kind: "ticktick", vendor: "Dida365 (TickTick)", adapterVersion: "p0-04a.1", sourceKind: "streamable-http",
  docsUrl: "https://developer.dida365.com/docs", termsUrl: "https://www.dida365.com/terms",
  authKind: "oauth", scope: "ticktick.read", status: "supported", capabilities: Object.freeze(CAPABILITIES),
});

export interface Dida365Snapshot {
  readonly methods: readonly { readonly method: Dida365Method; readonly schemaDigest: string }[];
}
export type Dida365Verify = { ok: true; snapshot: Dida365Snapshot } | { ok: false; reason: string };
export interface Dida365Adapter {
  readonly definition: ConnectorDefinition;
  approvedSchemaDigest(method: string): string;
  verifyObserved(tools: readonly ObservedToolSchema[]): Dida365Verify;
  invoke(method: string, args: Record<string, unknown>, signal: AbortSignal): Promise<SanitizedDidaResult>;
}

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

export type Dida365ApiListProjectsIssue =
  "invalid_catalog" | "missing_tool" | "duplicate_tool" | "invalid_input_schema" |
  "required_arguments" | "unsupported_schema_keyword" | "unsupported_property" | "invalid_pagination_schema";

const listProjectsObjectKeywords = new Set([
  "type", "properties", "required", "additionalProperties", "$schema", "$comment", "title", "description", "examples",
]);
const listProjectsDialects = new Set([
  "https://json-schema.org/draft/2020-12/schema", "http://json-schema.org/draft-07/schema#", "https://json-schema.org/draft-07/schema#",
]);

/** Verify only the API pilot's fixed empty invocation. The approved local argument schema stays closed. */
export function apiListProjectsIssue(tools: readonly ObservedToolSchema[]): Dida365ApiListProjectsIssue | undefined {
  if (!Array.isArray(tools) || tools.length > 128) return "invalid_catalog";
  const matches = tools.filter(tool => isPlainObject(tool) && tool.name === "list_projects");
  if (matches.length === 0) return "missing_tool";
  if (matches.length > 1) return "duplicate_tool";
  const schema: unknown = matches[0]?.inputSchema;
  if (!isPlainObject(schema) || schema.type !== "object") return "invalid_input_schema";
  if (Object.keys(schema).some(key => !listProjectsObjectKeywords.has(key))) return "unsupported_schema_keyword";
  if (schema.$schema !== undefined && (typeof schema.$schema !== "string" || !listProjectsDialects.has(schema.$schema)))
    return "unsupported_schema_keyword";
  if (schema.required !== undefined) {
    if (!Array.isArray(schema.required)) return "invalid_input_schema";
    if (schema.required.length) return "required_arguments";
  }
  if (schema.additionalProperties !== undefined && typeof schema.additionalProperties !== "boolean") return "invalid_input_schema";
  if (schema.properties === undefined) return;
  if (!isPlainObject(schema.properties)) return "invalid_input_schema";
  for (const [key, definition] of Object.entries(schema.properties)) {
    if (key !== "offset" && key !== "limit") return "unsupported_property";
    // JSON Schema applies these subschemas only when the named properties are present. We send {}.
    if (!isPlainObject(definition) && typeof definition !== "boolean") return "invalid_pagination_schema";
  }
}

function validLeaf(leaf: LeafSchema, value: unknown): boolean {
  if (leaf.type === "string") {
    if (typeof value !== "string") return false;
    if (leaf.minLength !== undefined && value.length < leaf.minLength) return false;
    if (leaf.maxLength !== undefined && value.length > leaf.maxLength) return false;
    return leaf.enum === undefined || leaf.enum.includes(value);
  }
  if (typeof value !== "number" || !Number.isSafeInteger(value)) return false;
  if (leaf.minimum !== undefined && value < leaf.minimum) return false;
  return leaf.maximum === undefined || value <= leaf.maximum;
}
function validArgs(schema: ObjectSchema, args: unknown): args is Record<string, unknown> {
  if (!isPlainObject(args)) return false;
  const keys = Object.keys(args);
  if (keys.some((key) => !Object.hasOwn(schema.properties, key))) return false;
  if (schema.required.some((key) => !keys.includes(key))) return false;
  return keys.every((key) => {
    const leaf = schema.properties[key];
    return leaf !== undefined && validLeaf(leaf, args[key]);
  });
}

const MAX_FIELD = 512, MAX_ITEMS = 50;
/** Truncate long display strings; identity fields over the cap drop the item
 * (truncating ids could collide two distinct records). */
const identity = (value: unknown): string | null => typeof value === "string" && value.length > 0 && value.length <= MAX_FIELD ? value : null;
function clip(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0) return null;
  return value.length > MAX_FIELD ? value.slice(0, MAX_FIELD) : value;
}

function projectTask(value: unknown): SanitizedTask | null {
  if (!isPlainObject(value)) return null;
  const id = identity(value.id);
  if (id === null) return null;
  const task: SanitizedTask = { id };
  for (const field of ["projectId", "title", "status", "dueDate"] as const) {
    const projected = clip(value[field]);
    if (projected !== null) task[field] = projected;
  }
  const priority = value.priority;
  if (typeof priority === "number" && Number.isSafeInteger(priority) && priority >= 0 && priority <= 5) task.priority = priority;
  return task;
}

function projectProject(value: unknown): SanitizedProject | null {
  if (!isPlainObject(value)) return null;
  const id = identity(value.id), name = clip(value.name);
  return id === null || name === null ? null : { id, name };
}

function taskList(raw: unknown): SanitizedTaskList {
  if (!isPlainObject(raw) || !Array.isArray(raw.tasks)) throw new AdapterError("invalid_result");
  const tasks = raw.tasks.slice(0, MAX_ITEMS).map(projectTask).filter((item): item is SanitizedTask => item !== null);
  return { tasks };
}

function oneTask(raw: unknown): SanitizedTask {
  if (!isPlainObject(raw) || !Object.hasOwn(raw, "task")) throw new AdapterError("invalid_result");
  const task = projectTask(raw.task);
  if (task === null) throw new AdapterError("invalid_result");
  return task;
}

function projectList(raw: unknown): SanitizedProjectList {
  if (!isPlainObject(raw) || !Array.isArray(raw.projects)) throw new AdapterError("invalid_result");
  const projects = raw.projects.slice(0, MAX_ITEMS).map(projectProject)
    .filter((item): item is SanitizedProject => item !== null);
  return { projects };
}

export type Dida365ApiProjectResultIssue =
  "unrecognized_envelope" | "project_list_too_large" | "expected_project_absent" |
  "expected_project_ambiguous" | "expected_project_invalid";

/** The API pilot accepts a bounded MCP list envelope and emits only the approved projection. */
export function projectDida365ApiProjects(raw: unknown, expectedName?: string):
  SanitizedProjectList | { issue: Dida365ApiProjectResultIssue } {
  const maxEnvelopes = 2;
  for (let depth = 0; depth < maxEnvelopes && isPlainObject(raw) && Object.keys(raw).length === 1; depth++) {
    if (Object.hasOwn(raw, "result")) raw = raw.result;
    else if (Object.hasOwn(raw, "results")) raw = raw.results;
    else break;
  }
  const entries = Array.isArray(raw) ? raw : isPlainObject(raw) && Object.hasOwn(raw, "projects") ? raw.projects : undefined;
  if (!Array.isArray(entries)) return { issue: "unrecognized_envelope" };
  if (expectedName === undefined) return projectList({ projects: entries });
  // Check the whole bounded response for uniqueness before dropping unrelated projects.
  if (entries.length > 1000) return { issue: "project_list_too_large" };
  const matches = entries.filter(entry => isPlainObject(entry) && entry.name === expectedName);
  if (matches.length === 0) return { issue: "expected_project_absent" };
  if (matches.length > 1) return { issue: "expected_project_ambiguous" };
  const project = projectProject(matches[0]);
  return project ? { projects: [project] } : { issue: "expected_project_invalid" };
}

export function createDida365Adapter(caller: McpToolCaller): Dida365Adapter {
  if (typeof caller !== "function") throw new TypeError("caller must be a function");

  function verifyObserved(tools: readonly ObservedToolSchema[]): Dida365Verify {
    if (!Array.isArray(tools)) return { ok: false, reason: "invalid_tools" };
    if (tools.length === 0) return { ok: false, reason: "empty_tools" };
    const methods: { method: Dida365Method; schemaDigest: string }[] = [];
    for (const method of DIDA365_METHODS) {
      const matches = tools.filter((tool) => isPlainObject(tool) && tool.name === method);
      if (matches.length === 0) return { ok: false, reason: `missing_tool:${method}` };
      if (matches.length > 1) return { ok: false, reason: `duplicate_tool:${method}` };
      const approved = approvedSchemaDigest(method);
      let digest: string;
      try { digest = schemaFingerprint(matches[0]?.inputSchema); }
      catch { return { ok: false, reason: `schema_mismatch:${method}` }; }
      if (digest !== approved) return { ok: false, reason: `schema_mismatch:${method}` };
      methods.push({ method, schemaDigest: approved });
    }
    // Extra upstream tools are not projected; this adapter never names them.
    return { ok: true, snapshot: { methods } };
  }

  async function invoke(method: string, args: Record<string, unknown>, signal: AbortSignal): Promise<SanitizedDidaResult> {
    if (!isMethod(method)) throw new AdapterError("unknown_method");
    if (!validArgs(DIDA365_APPROVED_SCHEMAS[method], args)) throw new AdapterError("invalid_args");
    if (signal.aborted) throw new AdapterError("aborted");
    let raw: unknown;
    try { raw = await caller(method, args, signal); }
    catch { throw new AdapterError(signal.aborted ? "aborted" : "caller_failed"); }
    if (method === "search_task" || method === "filter_tasks") return taskList(raw);
    if (method === "get_task_by_id") return oneTask(raw);
    return projectList(raw);
  }

  return { definition: DIDA365_DEFINITION, approvedSchemaDigest, verifyObserved, invoke };
}
