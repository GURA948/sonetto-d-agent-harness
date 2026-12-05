/**
 * P0-05a preview trust material: the trusted host turns one declarative fixture
 * (explicit definitions/descriptors) plus one host-written control file into the
 * rc.5 runtime trust JSON. Inputs are host-owned arguments only; request bodies and
 * model text are never read here, so a session cannot name its own connection,
 * account or grant revision. Schema digests come from these exact descriptors.
 */
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import {
  deriveServerNamespace, schemaFingerprint,
  type ApprovedCapability, type CapabilityDefinition, type ConnectionRecord, type ConnectorDefinition,
} from '../connectors/catalog.js';

export interface FixtureCapability { capabilityId: string; method: string; description: string; parameters: Record<string, unknown> }
export interface FixtureDefinition { kind: string; vendor?: string; capabilities: FixtureCapability[] }
export interface FixtureConnection { connectionId: string; kind: string; subjectRef: string; accountKey: string; capabilities?: string[] }
export interface FixtureSpec { definitions: FixtureDefinition[]; connections: FixtureConnection[] }
export interface PreviewControl { sessions: Record<string, { connectionId?: string | null }>; disabledConnections: string[] }
export interface PreviewServer { connectionId: string; url: string; token?: string }
export interface TrustDescriptor { description: string; parameters: Record<string, unknown> }
export interface TrustServer { connectionId: string; url: string; headers: Record<string, string>; startupTimeoutMs: number; toolCallTimeoutMs: number }
export interface PreviewTrust {
  ttlMs: number; defaultConnectionId: null; sessions: Record<string, { connectionId?: string | null }>;
  connections: ConnectionRecord[]; definitions: ConnectorDefinition[];
  descriptors: Record<string, TrustDescriptor>; servers: TrustServer[];
}

export class PreviewTrustError extends Error {
  constructor(readonly code: string, message: string) { super(message); this.name = 'PreviewTrustError'; }
}
const KIND = /^[a-z0-9][a-z0-9-]{0,23}$/, CAPABILITY = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const METHOD = /^[A-Za-z0-9_-]{1,64}$/, CONNECTION = /^[A-Za-z0-9_-]{1,64}$/, MAX_CAPABILITIES = 16;
const isRecord = (value: unknown): value is Record<string, unknown> => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};
const fail = (code: string, message: string): never => { throw new PreviewTrustError(code, message); };

/** One declarative fixture connector; every approved method is read-only. */
function definitionOf(spec: FixtureDefinition): ConnectorDefinition {
  const capabilities: CapabilityDefinition[] = spec.capabilities.map((cap) => ({
    capabilityId: cap.capabilityId, method: cap.method, access: 'read' as const, schemaDigest: schemaFingerprint(cap.parameters),
    scope: `${spec.kind}.read`, accountTypes: [spec.kind], idempotent: true, sensitiveFields: [], maturity: 'supported' as const,
  }));
  return Object.freeze({
    kind: spec.kind, vendor: spec.vendor ?? `fixture:${spec.kind}`, adapterVersion: 'p0-05a.preview',
    sourceKind: 'streamable-http' as const, docsUrl: `fixture://${spec.kind}/docs`, termsUrl: `fixture://${spec.kind}/terms`,
    authKind: 'fixture', scope: `${spec.kind}.read`, status: 'supported' as const, capabilities: Object.freeze(capabilities),
  });
}

/** Validate a fixture file; capability sets and descriptors are explicit data. */
export function parseFixture(value: unknown): FixtureSpec {
  if (!isRecord(value) || !Array.isArray(value.definitions) || !Array.isArray(value.connections)) {
    return fail('preview_fixture_invalid', '夹具需要 definitions 与 connections 数组。');
  }
  const definitions: FixtureDefinition[] = [], kinds = new Set<string>();
  if (value.definitions.length > 4) fail('preview_fixture_invalid', '夹具 definition 最多 4 个。'); if (value.connections.length > 8) fail('preview_fixture_invalid', '夹具连接最多 8 个。');
  for (const raw of value.definitions) {
    if (!isRecord(raw) || typeof raw.kind !== 'string' || !KIND.test(raw.kind)) fail('preview_fixture_invalid', '夹具 definition.kind 无效。');
    if (kinds.has(raw.kind)) fail('preview_fixture_invalid', `重复的 definition.kind：${raw.kind}`);
    kinds.add(raw.kind);
    if (!Array.isArray(raw.capabilities) || raw.capabilities.length === 0 || raw.capabilities.length > MAX_CAPABILITIES) {
      fail('preview_fixture_invalid', `definition ${raw.kind} 需要 1–${MAX_CAPABILITIES} 个 capability。`);
    }
    const capabilities: FixtureCapability[] = [], ids = new Set<string>(), methods = new Set<string>();
    for (const item of raw.capabilities) {
      if (!isRecord(item) || typeof item.capabilityId !== 'string' || !CAPABILITY.test(item.capabilityId)) fail('preview_fixture_invalid', `definition ${raw.kind} 的 capabilityId 无效。`);
      if (typeof item.method !== 'string' || !METHOD.test(item.method)) fail('preview_fixture_invalid', `definition ${raw.kind} 的 method 无效。`);
      if (typeof item.description !== 'string' || item.description.length === 0 || item.description.length > 512) fail('preview_fixture_invalid', `definition ${raw.kind}/${item.capabilityId} 需要固定自有描述。`);
      if (!isRecord(item.parameters)) fail('preview_fixture_invalid', `definition ${raw.kind}/${item.capabilityId} 需要 JSON 参数。`);
      if (ids.has(item.capabilityId) || methods.has(item.method)) fail('preview_fixture_invalid', `definition ${raw.kind} 内 capabilityId/method 重复。`);
      ids.add(item.capabilityId); methods.add(item.method);
      capabilities.push({ capabilityId: item.capabilityId, method: item.method, description: item.description, parameters: item.parameters });
    }
    definitions.push({ kind: raw.kind, ...(typeof raw.vendor === 'string' ? { vendor: raw.vendor } : {}), capabilities });
  }
  const connections: FixtureConnection[] = [], connectionIds = new Set<string>();
  for (const raw of value.connections) {
    if (!isRecord(raw) || typeof raw.connectionId !== 'string' || !CONNECTION.test(raw.connectionId)) fail('preview_fixture_invalid', '夹具 connection.connectionId 无效。');
    if (typeof raw.kind !== 'string' || !kinds.has(raw.kind)) fail('preview_fixture_invalid', `连接 ${raw.connectionId} 的 kind 必须引用已声明 definition。`);
    if (typeof raw.subjectRef !== 'string' || raw.subjectRef.length === 0 || raw.subjectRef.length > 128) fail('preview_fixture_invalid', `连接 ${raw.connectionId} 需要固定 subjectRef。`);
    if (typeof raw.accountKey !== 'string' || raw.accountKey.length === 0 || raw.accountKey.length > 128) fail('preview_fixture_invalid', `连接 ${raw.connectionId} 需要固定 accountKey。`);
    if (connectionIds.has(raw.connectionId)) fail('preview_fixture_invalid', `重复连接：${raw.connectionId}`);
    connectionIds.add(raw.connectionId);
    const requested = raw.capabilities;
    if (requested !== undefined && (!Array.isArray(requested) || requested.some((id) => typeof id !== 'string'))) fail('preview_fixture_invalid', `连接 ${raw.connectionId} 的 capabilities 必须是 id 数组。`);
    connections.push({
      connectionId: raw.connectionId, kind: raw.kind, subjectRef: raw.subjectRef, accountKey: raw.accountKey,
      ...(requested === undefined ? {} : { capabilities: requested as string[] }),
    });
  }
  return { definitions, connections };
}

export function loadFixture(path: string): FixtureSpec {
  let value: unknown;
  try { value = JSON.parse(readFileSync(path, 'utf8')); }
  catch (error) { throw new PreviewTrustError('preview_fixture_unreadable', `夹具不可读：${path}（${String(error)}）`); }
  return parseFixture(value);
}

/** Host-written control state; missing means "no binding, nothing disabled". */
export function readControl(path: string): PreviewControl {
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(path, 'utf8')); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { sessions: {}, disabledConnections: [] };
    throw new PreviewTrustError('preview_control_invalid', `控制文件不可读：${path}`);
  }
  if (!isRecord(raw)) return fail('preview_control_invalid', '控制文件必须是对象。');
  const sessions: PreviewControl['sessions'] = {};
  if (raw.sessions !== undefined) {
    if (!isRecord(raw.sessions)) return fail('preview_control_invalid', 'sessions 必须是对象。');
    for (const [sessionId, value] of Object.entries(raw.sessions)) {
      if (sessionId.length === 0 || sessionId.length > 200) fail('preview_control_invalid', 'sessionId 无效。');
      const entry = isRecord(value) ? value : fail('preview_control_invalid', `sessions.${sessionId} 必须是对象。`);
      const connectionId = entry.connectionId;
      if (connectionId !== undefined && connectionId !== null && (typeof connectionId !== 'string' || !CONNECTION.test(connectionId))) fail('preview_control_invalid', `sessions.${sessionId}.connectionId 无效。`);
      sessions[sessionId] = connectionId === undefined ? {} : { connectionId: connectionId as string | null };
    }
  }
  const disabled: string[] = [];
  if (raw.disabledConnections !== undefined) {
    if (!Array.isArray(raw.disabledConnections) || raw.disabledConnections.some((id) => typeof id !== 'string' || !CONNECTION.test(id))) fail('preview_control_invalid', 'disabledConnections 必须是连接 id 数组。');
    for (const id of raw.disabledConnections as string[]) if (!disabled.includes(id)) disabled.push(id);
  }
  return { sessions, disabledConnections: disabled };
}

/** Build trust from explicit definitions, explicit approvals and the host control file. */
export function trustFromFixture(input: {
  fixture: FixtureSpec; control: PreviewControl; servers: readonly PreviewServer[]; ttlMs: number;
}): PreviewTrust {
  const { fixture, control } = input;
  const definitions: ConnectorDefinition[] = [];
  const byKind = new Map<string, ConnectorDefinition>();
  const descriptors: Record<string, TrustDescriptor> = {};
  for (const spec of fixture.definitions) {
    const definition = definitionOf(spec);
    definitions.push(definition); byKind.set(spec.kind, definition);
    for (const capability of spec.capabilities) descriptors[`${spec.kind}/${capability.capabilityId}`] = { description: capability.description, parameters: capability.parameters };
  }
  const serverFor = new Map<string, PreviewServer>();
  for (const server of input.servers) {
    if (!fixture.connections.some((item) => item.connectionId === server.connectionId)) fail('preview_fixture_invalid', `server 指向未声明的连接：${server.connectionId}`);
    if (serverFor.has(server.connectionId)) fail('preview_fixture_invalid', `连接 ${server.connectionId} 有多个 server。`);
    let url: URL;
    try { url = new URL(server.url); } catch { return fail('preview_mcp_url_invalid', `连接 ${server.connectionId} 的 MCP URL 无效。`); }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') fail('preview_mcp_url_invalid', 'MCP URL 必须是 http(s)。');
    if (url.username || url.password) fail('preview_mcp_url_invalid', 'MCP URL 不得内嵌凭据。');
    serverFor.set(server.connectionId, server);
  }
  const namespaces = new Set<string>();
  const connections: ConnectionRecord[] = fixture.connections.map((connection) => {
    const definition = byKind.get(connection.kind)!, requested = connection.capabilities;
    if (requested !== undefined) for (const id of requested) {
      if (!definition.capabilities.some((capability) => capability.capabilityId === id)) fail('preview_fixture_invalid', `连接 ${connection.connectionId} 申请了未声明能力：${id}`);
    }
    const approvedCapabilities: ApprovedCapability[] = definition.capabilities
      .filter((capability) => requested === undefined || requested.includes(capability.capabilityId))
      .map((capability) => ({ capabilityId: capability.capabilityId, schemaDigest: capability.schemaDigest, grantRevision: 0 }));
    if (approvedCapabilities.length === 0) fail('preview_fixture_invalid', `连接 ${connection.connectionId} 没有获批能力。`);
    if (!serverFor.has(connection.connectionId)) fail('preview_fixture_server_missing', `连接 ${connection.connectionId} 缺少环回 MCP server。`);
    const namespace = deriveServerNamespace(definition.kind, connection.subjectRef, connection.accountKey);
    if (namespaces.has(namespace)) fail('preview_fixture_invalid', '连接命名空间重复。');
    namespaces.add(namespace);
    const disabled = control.disabledConnections.includes(connection.connectionId);
    return {
      connectionId: connection.connectionId, kind: definition.kind, displayAccount: `fixture-${connection.connectionId}`,
      subjectRef: connection.subjectRef, credentialRef: null, grantRevision: 0, enabled: !disabled, approvedCapabilities,
      providerConfigRef: null, serverNamespace: namespace, toolsGeneration: 0, state: disabled ? ('revoked' as const) : ('ready' as const),
    };
  });
  const servers: TrustServer[] = input.servers.map((server) => ({
    connectionId: server.connectionId, url: server.url, headers: server.token ? { Authorization: server.token } : {},
    startupTimeoutMs: 8_000, toolCallTimeoutMs: 5_000,
  }));
  return { ttlMs: input.ttlMs, defaultConnectionId: null, sessions: control.sessions, connections, definitions, descriptors, servers };
}

/** Atomic trust write: the child runtime never observes a partial file. */
export function writeTrustAtomic(path: string, trust: PreviewTrust): void {
  writeFileSync(`${path}.tmp`, JSON.stringify(trust), { mode: 0o600 });
  renameSync(`${path}.tmp`, path);
}

/** Default entry: zero connectors, zero MCP servers, no external URL needed. A connector
 * preview must pass HUB_PREVIEW_FIXTURE explicitly; a fixture with connections and no
 * HUB_PREVIEW_MCP_URL still fails closed instead of silently hiding its connectors. */
export const DEFAULT_FIXTURE: FixtureSpec = { definitions: [], connections: [] };
