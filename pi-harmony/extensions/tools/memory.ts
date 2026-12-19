import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { CommandRoute } from "../../src/commands/router.ts";
import { registerMemoryCapture } from "../../src/memory/capture.ts";
import { createMemoryRuntime } from "../../src/memory/runtime.ts";
import { observePreferences } from "../../src/preferences/operator.ts";

export function registerMemory(pi: ExtensionAPI): CommandRoute[] {
  const memory = createMemoryRuntime(pi);
  if (!memory) return [];
  observePreferences(pi, memory.preferencesChanged);
  pi.on("session_start", (_event, ctx) => memory.resetSession(ctx));
  pi.on("session_tree", (_event, ctx) => memory.interruptSession(ctx));
  pi.on("model_select", (_event, ctx) => memory.interruptSession(ctx));
  pi.on("session_shutdown", (_event, ctx) => memory.resetSession(ctx));
  pi.on("input", memory.onInput);
  pi.on("before_agent_start", memory.beforeAgentStart);
  pi.on("agent_end", memory.onAgentEnd);
  pi.on("tool_call", memory.onToolCall);
  pi.on("cache_warming_decision", memory.onCacheWarming);
  pi.on("before_provider_request", memory.beforeProviderRequest);
  pi.on("context_with_system", memory.projectContext);
  pi.registerTool(memory.tool);
  const { client, eligible, failure } = memory.capture;
  registerMemoryCapture(pi, client, eligible, failure);
  return memory.routes;
}
