import { appendFileSync, readFileSync, renameSync, writeFileSync } from "node:fs"; import { Context } from "@deepseek-ai/cordis"; import SystemPrompt from "@deepseek-ai/dsh-system-prompt"; import ToolRuntime from "@deepseek-ai/dsh-tools"; import * as NativeToolExecutor from "@deepseek-ai/dsh-tool-executor-native"; import McpServerManager from "@deepseek-ai/dsh-mcp-manager"; import { ToolCallId } from "@deepseek-ai/dsh-llm"; import type { ToolDefinition, ToolExecution, ToolRunContext } from "@deepseek-ai/dsh-tools"; import type { ContentBlock } from "@deepseek-ai/dsh-llm"; import {
  schemaFingerprint, type ConnectionRecord, type ConnectorDefinition,
  type ObservedTool, type ProjectedTool, type TaskBinding, type ToolSnapshot,
} from "./catalog.js";
import {
  authorizeInvocation, concreteToolName, eligibleCapabilities, establishTaskBinding,
  projectTools,
} from "./policy.js";
interface Descriptor { description: string; parameters: Record<string, unknown> }
interface ServerEntry { connectionId: string; url: string; headers?: Record<string, string>; startupTimeoutMs?: number; toolCallTimeoutMs?: number }
interface TrustedRuntimeConfig {
  ttlMs?: number; defaultConnectionId?: string | null;
  sessions?: Record<string, { connectionId?: string | null }>;
  connections: ConnectionRecord[]; definitions: ConnectorDefinition[];
  descriptors: Record<string, Descriptor>; servers: ServerEntry[];
}
interface Registered {
  capabilityId: string; schemaDigest: string; description: string;
  parameters: Record<string, unknown>; kind: string; method: string;
}
const OUTPUT_SCHEMA = {
  type: "object", properties: { text: { type: "string" } },
  required: ["text"], additionalProperties: false,
} as const;
function readTrust(path: string | undefined): TrustedRuntimeConfig | undefined {
  if (!path) return undefined;
  try {
    const value = JSON.parse(readFileSync(path, "utf8")) as TrustedRuntimeConfig;
    if (typeof value !== "object" || value === null
      || !Array.isArray(value.connections) || !Array.isArray(value.definitions)
      || !Array.isArray(value.servers) || typeof value.descriptors !== "object") return undefined;
    return value;
  } catch { return undefined; }
}
function blocksText(blocks: readonly ContentBlock[]): string {
  return blocks.filter((block) => block.type === "text" && typeof block.text === "string")
    .map((block) => (block as { text: string }).text).join("\n");
}
export const name = "sonetto-hubs-runtime-policy";
export const inject = ["tools"];
export function apply(ctx: any): void {
  const trustPath = process.env.HUB_RUNTIME_TRUST;
  const readyPath = process.env.HUB_RUNTIME_READY;
  const tracePath = process.env.HUB_RUNTIME_TRACE;
  const boot = readTrust(trustPath);
  if (boot === undefined) return;
  const trace = (entry: Record<string, unknown>): void => {
    if (!tracePath) return;
    try { appendFileSync(tracePath, `${JSON.stringify({ at: Date.now(), ...entry })}\n`); } catch { /* diagnostic only */ }
  };
  const backend = new Context();
  const b = backend as any;
  const snapshots = new Map<string, ToolSnapshot>();
  const bindings = new Map<string, TaskBinding>();
  const hosted = new Set(boot.servers.map((server) => server.connectionId));
  let closing = false;
  const registry = new Map<string, Registered>();
  for (const connection of boot.connections) {
    const matches = boot.definitions.filter((item) => item.kind === connection.kind);
    if (matches.length !== 1) continue;
    const definition = matches[0]!;
    for (const capability of eligibleCapabilities(definition)) {
      const descriptor = boot.descriptors[`${definition.kind}/${capability.capabilityId}`];
      if (descriptor === undefined || typeof descriptor.description !== "string") continue;
      let digest: string;
      try { digest = schemaFingerprint(descriptor.parameters); } catch { continue; }
      if (digest !== capability.schemaDigest) continue;
      const toolName = concreteToolName(connection.serverNamespace, capability.method);
      if (registry.has(toolName)) continue;
      registry.set(toolName, {
        capabilityId: capability.capabilityId, schemaDigest: capability.schemaDigest,
        description: descriptor.description, parameters: descriptor.parameters,
        kind: definition.kind, method: capability.method,
      });
    }
  }
  const bindingFor = (trust: TrustedRuntimeConfig, sessionId: string): TaskBinding | undefined => {
    const cached = bindings.get(sessionId);
    if (cached !== undefined) return cached;
    const mapping = trust.sessions?.[sessionId];
    if (mapping === undefined) return undefined;
    const wanted = mapping.connectionId ?? trust.defaultConnectionId;
    if (typeof wanted !== "string" || wanted.length === 0) return undefined;
    const connection = trust.connections.find((item) => item.connectionId === wanted);
    if (connection === undefined) return undefined;
    const ttlMs = trust.ttlMs ?? 3_600_000;
    const result = establishTaskBinding(trust.connections, {
      taskId: sessionId, subjectRef: connection.subjectRef,
      selectedConnectionId: wanted, userDefaultConnectionId: null, now: Date.now(), ttlMs,
    });
    if (!result.ok) { trace({ event: "binding_denied", sessionId, reason: result.reason }); return undefined; }
    bindings.set(sessionId, result.binding);
    trace({ event: "binding", sessionId, connectionId: result.binding.connectionId, revision: result.binding.grantRevision });
    return result.binding;
  };
  const check = (exec: Readonly<ToolExecution>): { ok: true; tool: ProjectedTool } | { ok: false; reason: string } => {
    const registered = registry.get(exec.name);
    if (registered === undefined) return { ok: false, reason: "not_ours" };
    const sessionId = exec.agent?.id;
    if (typeof sessionId !== "string") return { ok: false, reason: "no_session" };
    const trust = readTrust(trustPath);
    if (trust === undefined) return { ok: false, reason: "no_trust" };
    const binding = bindingFor(trust, sessionId);
    if (binding === undefined) return { ok: false, reason: "no_binding" };
    const decision = authorizeInvocation({
      now: Date.now(), binding, connections: trust.connections,
      definitions: trust.definitions, snapshot: snapshots.get(binding.connectionId) ?? null,
    }, {
      taskId: binding.taskId, subjectRef: binding.subjectRef, connectionId: binding.connectionId,
      grantRevision: binding.grantRevision, toolName: exec.name,
      capabilityId: registered.capabilityId, schemaDigest: registered.schemaDigest,
    });
    return decision.ok ? { ok: true, tool: decision.tool } : { ok: false, reason: decision.reason };
  };
  for (const [toolName, registered] of registry) {
    const definition: ToolDefinition = {
      name: toolName,
      description: registered.description,
      parameters: registered.parameters,
      output: {
        schema: OUTPUT_SCHEMA as never,
        render: (_args: unknown, value: unknown) => [{ type: "text", text: String((value as { text: string }).text) }],
      },
      execute: async (args: unknown, exec: ToolRunContext) => {
        const decision = check(exec);
        if (!decision.ok) {
          trace({ event: "dispatch_denied", tool: toolName, session: exec.agent?.id ?? null, reason: decision.reason });
          throw new Error(`runtime policy denied: ${decision.reason}`);
        }
        const target = `mcp__${decision.tool.serverName}__${decision.tool.method}`;
        trace({ event: "dispatch", tool: toolName, target, session: exec.agent?.id ?? null });
        const batch = await b.tools.execute({
          calls: [{ type: "tool-call", id: ToolCallId(`runtime-${String(exec.callId)}`), name: target, arguments: JSON.stringify(args) }],
          signal: exec.signal,
        });
        const outcome = batch.results[0]?.result;
        if (outcome === undefined) throw new Error("runtime backend omitted the result");
        if (outcome.isError) throw new Error(blocksText(outcome.content) || "runtime backend tool failed");
        const value = outcome.value as { content?: unknown } | undefined;
        const raw = Array.isArray(value?.content) ? value.content as ContentBlock[] : outcome.content;
        const texts = raw.filter((block: ContentBlock) => block?.type === "text" && typeof block.text === "string")
          .map((block: ContentBlock) => (block as { text: string }).text.slice(0, 4_000));
        if (texts.length === 0) throw new Error("runtime backend returned no text result");
        const text = texts.join("\n").slice(0, 8_000);
        trace({ event: "result", tool: toolName, chars: text.length });
        return { text };
      },
    };
    ctx.tools.register(definition, {
      when: (context: any) => {
        const sessionId = context?.agent?.id;
        if (typeof sessionId !== "string") return false;
        const trust = readTrust(trustPath);
        if (trust === undefined) return false;
        const binding = bindingFor(trust, sessionId);
        if (binding === undefined) return false;
        const projection = projectTools({
          now: Date.now(), binding, connections: trust.connections,
          definitions: trust.definitions, snapshot: snapshots.get(binding.connectionId) ?? null,
        });
        return projection.blocked === null
          && projection.tools.some((tool) => tool.toolName === toolName && tool.capabilityId === registered.capabilityId);
      },
    });
  }
  ctx.tools.guard((exec: Readonly<ToolExecution>) => {
    if (!registry.has(exec.name)) return undefined;
    const decision = check(exec);
    if (decision.ok) return undefined;
    trace({ event: "guard_deny", tool: exec.name, session: exec.agent?.id ?? null, reason: decision.reason });
    return `runtime policy denied: ${decision.reason}`;
  });
  const capture = (connection: ConnectionRecord, generation: number): void => {
    const schemas = b.tools.schemas() as Array<{ name?: unknown; parameters?: unknown }>;
    const prefix = `mcp__${connection.serverNamespace}__`;
    const tools: ObservedTool[] = [];
    for (const schema of schemas) {
      if (typeof schema?.name !== "string" || !schema.name.startsWith(prefix)) continue;
      const method = schema.name.slice(prefix.length);
      if (!/^[A-Za-z0-9_-]+$/.test(method)) continue;
      let digest: string;
      try { digest = schemaFingerprint(schema.parameters); } catch { continue; }
      tools.push({ serverName: connection.serverNamespace, name: method, schemaDigest: digest });
    }
    snapshots.set(connection.connectionId, {
      connectionId: connection.connectionId, generation, ready: true,
      observedAt: Date.now(), tools,
    });
  };
  const writeReady = (extra: Record<string, unknown> = {}): void => {
    if (!readyPath) return;
    try {
      const body = JSON.stringify({
        at: Date.now(),
        snapshots: [...snapshots.values()].map((item) => ({
          connectionId: item.connectionId, generation: item.generation, tools: item.tools,
        })),
        registered: [...registry.keys()], ...extra,
      });
      writeFileSync(`${readyPath}.tmp`, body);
      renameSync(`${readyPath}.tmp`, readyPath);
    } catch { /* marker is diagnostic only */ }
  };
  const boot0 = async (): Promise<void> => {
    try {
      await b.plugin(SystemPrompt, {}).await();
      await b.plugin(ToolRuntime, {}).await();
      await b.plugin(NativeToolExecutor, {}).await();
      await b.plugin(McpServerManager, { servers: {} }).await();
      for (const server of boot.servers) {
        const connection = boot.connections.find((item) => item.connectionId === server.connectionId);
        if (connection === undefined) continue;
        b.mcpManager.register(connection.serverNamespace, {
          transport: "streamable-http", url: server.url, headers: server.headers ?? {},
          startupTimeoutMs: server.startupTimeoutMs ?? 8_000, toolCallTimeoutMs: server.toolCallTimeoutMs ?? 5_000,
        });
        trace({ event: "register", namespace: connection.serverNamespace });
      }
      const deadline = Date.now() + 12_000;
      while (!closing && Date.now() < deadline) {
        const views = new Map<string, string>((b.mcpManager.list() as any[])
          .map((view) => [String(view.name), String(view.status?.state)]));
        const schemas = b.tools.schemas() as Array<{ name?: unknown }>;
        const all = boot.servers.every((server) => {
          const connection = boot.connections.find((item) => item.connectionId === server.connectionId);
          if (connection === undefined) return true;
          const prefix = `mcp__${connection.serverNamespace}__`;
          return views.get(connection.serverNamespace) === "connected"
            && schemas.some((schema) => typeof schema.name === "string" && schema.name.startsWith(prefix));
        });
        if (all) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      for (const connection of boot.connections) {
        if (hosted.has(connection.connectionId)) capture(connection, 0);
      }
      writeReady({
        views: Object.fromEntries((b.mcpManager.list() as any[]).map((view) => [String(view.name), String(view.status?.state)])),
        schemaNames: (b.tools.schemas() as any[]).map((schema) => String(schema?.name)),
      });
      b.on("tools/change", () => {
        if (closing) return;
        for (const connection of boot.connections) {
          const prior = snapshots.get(connection.connectionId);
          if (prior !== undefined) capture(connection, prior.generation + 1);
        }
        trace({ event: "observe", generations: Object.fromEntries([...snapshots].map(([id, snap]) => [id, snap.generation])) });
      });
    } catch (error) {
      trace({ event: "backend_failed", message: String(error) });
      writeReady({ failed: true });
    }
  };
  void boot0();
  ctx.effect(() => () => {
    closing = true;
    void backend.fiber.dispose();
  });
}
