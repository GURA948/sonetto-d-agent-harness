import { appendFileSync, existsSync } from "node:fs"; import { join } from "node:path"; import { setTimeout as delay } from "node:timers/promises"; import { LlmAdapter, ToolCallId } from "@deepseek-ai/dsh-llm";
const tracePath = process.env.HUB_MODEL_TRACE;
const controlDir = process.env.HUB_RUNTIME_CONTROL;
const PROVIDER = "deepseek-official";
const MODEL = "deepseek-v4-pro";
let calls = 0;
function record(entry) {
  if (!tracePath) return;
  appendFileSync(tracePath, `${JSON.stringify({ at: Date.now(), call: calls, ...entry })}\n`);
}
function lastUserText(messages) {
  return (messages ?? []).filter((message) => message.role === "user")
    .flatMap((message) => (message.content ?? [])
      .filter((block) => block.type === "text").map((block) => block.text)).join("\n");
}
class OfflineAdapter extends LlmAdapter {
  listModels() {
    return Promise.resolve([{ provider: PROVIDER, id: MODEL, name: "P0 runtime fixture model" }]);
  }
  async *stream(options) {
    calls += 1;
    const messages = options.messages ?? [];
    const lastUser = messages.findLastIndex((message) => message.role === "user");
    const current = lastUser < 0 ? [] : messages.slice(lastUser + 1);
    const tools = (options.tools ?? []).map((tool) => ({
      name: tool.name, description: tool.description, parameters: tool.parameters,
    }));
    const hasToolResult = current.some((message) => message.role === "tool");
    const toolResults = current.filter((message) => message.role === "tool")
      .flatMap((message) => (message.content ?? []).filter((block) => block.type === "text")
        .map((block) => block.text));
    const prompt = lastUserText(messages);
    const targetMatches = [...prompt.matchAll(/\[\[runtime-call:([A-Za-z0-9_-]+)\]\]/g)];
    const target = targetMatches.at(-1)?.[1];
    record({
      purpose: options.purpose ?? null, hasToolResult, tools, messages,
      messageJson: JSON.stringify(messages), toolResults, target: target ?? null,
    });
    if (hasToolResult) {
      yield { type: "block-start", index: 0, blockType: "text" };
      yield { type: "text-delta", index: 0, text: "p0-runtime-done" };
      yield { type: "block-end", index: 0, block: { type: "text", text: "p0-runtime-done" } };
      yield { type: "finish", reason: { kind: "stop" } };
      return;
    }
    if (target !== undefined) {
      if (prompt.includes("[[runtime-hold]]")) {
        record({ hold: "declared", target, offered: tools.map((tool) => tool.name) });
        const release = join(controlDir ?? ".", "release");
        const deadline = Date.now() + 12_000;
        while (!existsSync(release) && Date.now() < deadline) await delay(50);
        if (!existsSync(release)) throw new Error("runtime hold timeout: release marker missing");
        record({ hold: "released", target });
      }
      const argMatches = [...prompt.matchAll(/\[\[runtime-args:(\{.*?\})\]\]/gs)];
      const args = argMatches.at(-1)?.[1] ?? "{}";
      const id = ToolCallId(`runtime-model-${calls}`);
      yield { type: "block-start", index: 0, blockType: "tool-call" };
      yield { type: "tool-call-delta", index: 0, id, name: target, argumentsDelta: args };
      yield { type: "block-end", index: 0, block: { type: "tool-call", id, name: target, arguments: args } };
      yield { type: "finish", reason: { kind: "tool-calls" } };
      return;
    }
    yield { type: "block-start", index: 0, blockType: "text" };
    yield { type: "text-delta", index: 0, text: "p0-runtime-plain" };
    yield { type: "block-end", index: 0, block: { type: "text", text: "p0-runtime-plain" } };
    yield { type: "finish", reason: { kind: "stop" } };
  }
}
export const name = "hubs-runtime-model";
export const inject = ["llm"];
export function apply(ctx) {
  ctx.llm.registerAdapter([PROVIDER], new OfflineAdapter());
}
