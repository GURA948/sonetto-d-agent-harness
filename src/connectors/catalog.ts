/**
 * P0-03a connector catalog surface (H, synthetic only): static definitions,
 * account-scoped naming and normalized fingerprints. No MCP/HTTP, credentials,
 * persistence or model-supplied trust; maturity and runtime state are separate.
 */
import { createHash } from "node:crypto";

export type CatalogMaturity = "candidate" | "supported" | "experimental" | "disabled";
export type CapabilityAccess = "read" | "write" | "external";
export type TransportKind = "stdio" | "streamable-http" | "rest" | "imap" | "cli";
export type ConnectionState = "auth_required" | "pending" | "connecting" | "ready"
  | "degraded" | "reconnecting" | "revoked" | "cleanup_blocked";

export interface CapabilityDefinition {
  capabilityId: string; method: string; access: CapabilityAccess; schemaDigest: string;
  scope: string; accountTypes: readonly string[]; idempotent: boolean;
  sensitiveFields: readonly string[]; maturity: CatalogMaturity;
}

export interface ConnectorDefinition {
  kind: string; vendor: string; adapterVersion: string; sourceKind: TransportKind;
  docsUrl: string; termsUrl: string; authKind: string; scope: string;
  status: CatalogMaturity; capabilities: readonly CapabilityDefinition[];
}

/** Explicit per-connection approval; digest and generation freeze at approval. */
export interface ApprovedCapability {
  capabilityId: string; schemaDigest: string; grantRevision: number;
}

/** Trusted host view of one account of one application. */
export interface ConnectionRecord {
  connectionId: string; kind: string; displayAccount: string; subjectRef: string;
  credentialRef: string | null; grantRevision: number; enabled: boolean;
  approvedCapabilities: readonly ApprovedCapability[]; providerConfigRef: string | null;
  serverNamespace: string; toolsGeneration: number; state: ConnectionState;
}

/** Frozen per-task binding; approvals are snapshotted at establishment.
 * Same-revision additions cannot expand it, removals apply immediately, and
 * the user default is consumed only at establishment. */
export interface TaskBinding {
  readonly taskId: string; readonly subjectRef: string; readonly connectionId: string;
  readonly grantRevision: number; readonly deadline: number; // epoch ms
  readonly approvedCapabilities: readonly ApprovedCapability[];
}

export interface ObservedTool {
  serverName: string; // actual hosting namespace
  name: string; // exact server-local name; descriptions/annotations grant nothing
  schemaDigest: string; // derived by the trusted host, never self-reported
}

export interface ToolSnapshot {
  connectionId: string; generation: number; ready: boolean;
  observedAt: number; tools: readonly ObservedTool[];
}

/** Model-facing `mcp__<namespace>__<method>` subset; logical identity remains
 * (connectionId, upstream method). Long/non-clean methods are not expanded;
 * extension uses D's publicToolName mapping in the wiring leg. */
export interface ProjectedTool {
  readonly toolName: string; readonly capabilityId: string; readonly serverName: string;
  readonly method: string; readonly schemaDigest: string; readonly grantRevision: number;
}

/** Trusted-host namespace matching DSH /^[A-Za-z0-9_-]{1,32}$/; kind is clipped
 * so `hub-<kind>-<12-hex account digest>` never exceeds 32 chars. */
export function deriveServerNamespace(kind: string, subjectRef: string, accountKey: string): string {
  const safeKind = kind.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 15) || "app";
  const digest = createHash("sha256").update(`${kind}\0${subjectRef}\0${accountKey}`).digest("hex").slice(0, 12);
  return `hub-${safeKind}-${digest}`;
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const fields = Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`);
  return `{${fields.join(",")}}`;
}

/** Explicit normalized fingerprint: sorted keys, no whitespace, sha256. */
export const SCHEMA_DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;

function isJsonValue(value: unknown, seen: WeakSet<object>): boolean {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value !== "object") return false;
  if (seen.has(value)) return false;
  seen.add(value);
  let valid: boolean;
  if (Array.isArray(value)) {
    valid = value.length === Object.keys(value).length && value.every((item) => isJsonValue(item, seen));
  } else {
    const proto = Object.getPrototypeOf(value);
    valid = (proto === Object.prototype || proto === null)
      && Object.getOwnPropertySymbols(value).length === 0
      && Object.keys(value).length === Reflect.ownKeys(value).length
      && Object.values(value).every((item) => isJsonValue(item, seen));
  }
  seen.delete(value);
  return valid;
}

/** Fingerprint a verified JSON value; non-JSON inputs throw instead of colliding.
 * Serializability only, not JSON Schema semantics. */
export function schemaFingerprint(schema: unknown): string {
  if (!isJsonValue(schema, new WeakSet())) throw new TypeError("schema must be a JSON value");
  return `sha256:${createHash("sha256").update(canonicalJson(schema)).digest("hex")}`;
}
