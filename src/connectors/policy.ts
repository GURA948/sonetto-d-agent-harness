/**
 * P0-03a projection and pre-execution re-check. Every trust fact comes from host
 * arguments; the model intent only names an already-projected tool. No MCP/HTTP,
 * persistence or second authority; MCP resources/instructions are out of scope.
 * Production storage must advance grantRevision/toolsGeneration transactionally
 * with adapterVersion and the approval/tool tables; this module only checks facts.
 */
import type {
  ApprovedCapability, CapabilityDefinition, ConnectionRecord,
  ConnectorDefinition, ProjectedTool, TaskBinding, ToolSnapshot,
} from "./catalog.js";

const SERVER_NAMESPACE = /^[A-Za-z0-9-]{1,32}$/; // stricter than DSH: no `_`-delimiter ambiguity
const MODEL_TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/;
const UPSTREAM_METHOD = /^[A-Za-z0-9_-]+$/;
const SHA256_DIGEST = /^sha256:[0-9a-f]{64}$/; // keep in sync with catalog.schemaFingerprint
const isFiniteTime = (value: number): boolean => Number.isSafeInteger(value) && value >= 0;

export type ProjectionBlock = "duplicate_connection" | "missing_connection" | "owner_mismatch"
  | "stale_grant" | "invalid_time" | "deadline_expired" | "invalid_binding"
  | "invalid_namespace" | "duplicate_namespace" | "duplicate_capability"
  | "missing_definition" | "duplicate_definition" | "definition_unavailable"
  | "disabled_connection" | "connection_not_ready" | "missing_snapshot"
  | "snapshot_not_ready" | "stale_snapshot";

export interface ProjectionInput {
  now: number; binding: TaskBinding; connections: readonly ConnectionRecord[];
  definitions: readonly ConnectorDefinition[]; snapshot: ToolSnapshot | null;
}

export interface ProjectionResult { tools: readonly ProjectedTool[]; blocked: ProjectionBlock | null }

export type InvocationReason = ProjectionBlock | "foreign_task" | "foreign_subject"
  | "foreign_connection" | "intent_grant_mismatch" | "not_projected" | "intent_digest_mismatch";

export interface InvocationIntent {
  taskId: string; subjectRef: string; connectionId: string; grantRevision: number;
  toolName: string; capabilityId: string; schemaDigest: string; // echo only, never trusted
}

export type InvocationDecision =
  | { ok: true; tool: ProjectedTool }
  | { ok: false; reason: InvocationReason };

/** Wildcards and bracket globs are not concrete names. */
export function hasWildcard(value: string): boolean {
  return /[*?[\]]/.test(value);
}

/** Static safe subset: read-only, available maturity, concrete ids/methods.
 * `experimental` is only for synthetic explicit-approval validation, not a
 * daily default. */
export function eligibleCapabilities(definition: ConnectorDefinition): readonly CapabilityDefinition[] {
  if (definition.status === "candidate" || definition.status === "disabled") return [];
  return definition.capabilities.filter((cap) => cap.access === "read"
    && cap.maturity !== "candidate" && cap.maturity !== "disabled"
    && !hasWildcard(cap.capabilityId) && !hasWildcard(cap.method));
}

/** Clean `mcp__<namespace>__<method>` subset; no hash fallback in this leg. */
export function concreteToolName(serverNamespace: string, method: string): string {
  return `mcp__${serverNamespace}__${method}`;
}

const blocked = (reason: ProjectionBlock): ProjectionResult => ({ tools: [], blocked: reason });

/** Same rules for the model list and for the pre-execution check. */
export function projectTools(input: ProjectionInput): ProjectionResult {
  const { binding, connections, definitions, snapshot, now } = input;
  const matches = connections.filter((item) => item.connectionId === binding.connectionId);
  const connection = matches[0];
  if (matches.length !== 1 || connection === undefined) {
    return blocked(matches.length > 1 ? "duplicate_connection" : "missing_connection");
  }
  if (connection.subjectRef !== binding.subjectRef) return blocked("owner_mismatch");
  if (connection.grantRevision !== binding.grantRevision) return blocked("stale_grant");
  if (!Array.isArray(binding.approvedCapabilities)) return blocked("invalid_binding");
  if (!isFiniteTime(now) || !isFiniteTime(binding.deadline)) return blocked("invalid_time");
  if (now >= binding.deadline) return blocked("deadline_expired");
  const namespace = connection.serverNamespace;
  if (!SERVER_NAMESPACE.test(namespace)) return blocked("invalid_namespace");
  // Full connection registry, not a filtered subset: one namespace, one owner.
  if (connections.filter((item) => item.serverNamespace === namespace).length !== 1) {
    return blocked("duplicate_namespace");
  }
  const sameKind = definitions.filter((item) => item.kind === connection.kind);
  const definition = sameKind[0];
  if (sameKind.length !== 1 || definition === undefined) {
    return blocked(sameKind.length > 1 ? "duplicate_definition" : "missing_definition");
  }
  if (definition.status === "candidate" || definition.status === "disabled") {
    return blocked("definition_unavailable");
  }
  if (!connection.enabled) return blocked("disabled_connection");
  if (connection.state !== "ready") return blocked("connection_not_ready");
  if (snapshot === null || snapshot.connectionId !== connection.connectionId) return blocked("missing_snapshot");
  if (!snapshot.ready) return blocked("snapshot_not_ready");
  if (snapshot.generation !== connection.toolsGeneration) return blocked("stale_snapshot");

  const capabilities = eligibleCapabilities(definition);
  const ids = new Set<string>(); const methods = new Set<string>();
  for (const capability of capabilities) {
    if (ids.has(capability.capabilityId) || methods.has(capability.method)) return blocked("duplicate_capability");
    ids.add(capability.capabilityId); methods.add(capability.method);
  }
  // Binding freezes the approval set; current approvals are intersected so
  // same-revision additions cannot expand it and removals take effect at once.
  const tools: ProjectedTool[] = [];
  for (const capability of capabilities) {
    if (!SHA256_DIGEST.test(capability.schemaDigest) || !UPSTREAM_METHOD.test(capability.method)) continue;
    const frozen = binding.approvedCapabilities.filter(
      (item) => item.capabilityId === capability.capabilityId && item.grantRevision === binding.grantRevision);
    const current = connection.approvedCapabilities.filter(
      (item) => item.capabilityId === capability.capabilityId && item.grantRevision === binding.grantRevision);
    const frozenApproval = frozen[0]; const approval = current[0];
    if (frozen.length !== 1 || current.length !== 1 || frozenApproval === undefined || approval === undefined
      || frozenApproval.schemaDigest !== capability.schemaDigest
      || approval.schemaDigest !== capability.schemaDigest) continue;
    const observed = snapshot.tools.filter(
      (item) => item.serverName === namespace && item.name === capability.method);
    const tool = observed[0];
    if (observed.length !== 1 || tool === undefined || !SHA256_DIGEST.test(tool.schemaDigest)
      || tool.schemaDigest !== capability.schemaDigest) continue;
    const toolName = concreteToolName(namespace, capability.method);
    if (!MODEL_TOOL_NAME.test(toolName)) continue;
    tools.push({
      toolName, capabilityId: capability.capabilityId, serverName: namespace,
      method: capability.method, schemaDigest: capability.schemaDigest, grantRevision: binding.grantRevision,
    });
  }
  return { tools, blocked: null };
}

/** Re-runs the full projection; stale/foreign/unready intents cannot pass. */
export function authorizeInvocation(input: ProjectionInput, intent: InvocationIntent): InvocationDecision {
  const { binding } = input;
  if (intent.taskId !== binding.taskId) return { ok: false, reason: "foreign_task" };
  if (intent.subjectRef !== binding.subjectRef) return { ok: false, reason: "foreign_subject" };
  if (intent.connectionId !== binding.connectionId) return { ok: false, reason: "foreign_connection" };
  if (intent.grantRevision !== binding.grantRevision) return { ok: false, reason: "intent_grant_mismatch" };
  if (!SHA256_DIGEST.test(intent.schemaDigest)) return { ok: false, reason: "intent_digest_mismatch" };
  const projection = projectTools(input);
  if (projection.blocked !== null) return { ok: false, reason: projection.blocked };
  const tool = projection.tools.find(
    (item) => item.toolName === intent.toolName && item.capabilityId === intent.capabilityId);
  if (tool === undefined) return { ok: false, reason: "not_projected" };
  if (tool.schemaDigest !== intent.schemaDigest) return { ok: false, reason: "intent_digest_mismatch" };
  return { ok: true, tool };
}

export interface BindingRequest {
  taskId: string; subjectRef: string; selectedConnectionId: string | null;
  userDefaultConnectionId: string | null; now: number; ttlMs: number;
}

export type BindingReason = "invalid_ttl" | "invalid_time" | "no_connection_selected"
  | "binding_connection_missing" | "binding_owner_mismatch" | "binding_connection_inactive";

export type BindingResult =
  | { ok: true; binding: TaskBinding }
  | { ok: false; reason: BindingReason };

export function establishTaskBinding(connections: readonly ConnectionRecord[], request: BindingRequest): BindingResult {
  if (!isFiniteTime(request.now)) return { ok: false, reason: "invalid_time" };
  if (!Number.isSafeInteger(request.ttlMs) || request.ttlMs <= 0 || !isFiniteTime(request.now + request.ttlMs)) {
    return { ok: false, reason: "invalid_ttl" };
  }
  const chosen = request.selectedConnectionId ?? request.userDefaultConnectionId;
  if (chosen === null || chosen.length === 0) return { ok: false, reason: "no_connection_selected" };
  const matches = connections.filter((item) => item.connectionId === chosen);
  const connection = matches[0];
  if (matches.length !== 1 || connection === undefined) return { ok: false, reason: "binding_connection_missing" };
  if (connection.subjectRef !== request.subjectRef) return { ok: false, reason: "binding_owner_mismatch" };
  if (!connection.enabled || connection.state === "revoked" || connection.state === "cleanup_blocked") {
    return { ok: false, reason: "binding_connection_inactive" };
  }
  // Freeze cap+digest approvals at binding time; proper re-authorization must
  // increment grantRevision and establish a new binding.
  const approvedCapabilities: readonly ApprovedCapability[] = connection.approvedCapabilities
    .filter((item) => item.grantRevision === connection.grantRevision)
    .map((item) => ({ capabilityId: item.capabilityId, schemaDigest: item.schemaDigest, grantRevision: item.grantRevision }))
    .sort((left, right) => left.capabilityId.localeCompare(right.capabilityId)
      || left.schemaDigest.localeCompare(right.schemaDigest));
  return { ok: true, binding: {
    taskId: request.taskId, subjectRef: request.subjectRef, connectionId: connection.connectionId,
    grantRevision: connection.grantRevision, deadline: request.now + request.ttlMs, approvedCapabilities,
  } };
}
