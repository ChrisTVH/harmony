import assert from "node:assert/strict";
import type {
  AgentToolResult,
  ExtensionAPI,
  ExtensionContext,
  ExtensionToolContext,
  ModelSelectEvent,
  SessionShutdownEvent,
  SessionTreeEvent,
  ToolDefinition,
  ToolLoadout,
  ToolLoadoutChanges,
} from "@earendil-works/pi-coding-agent";
import type { Static, TSchema } from "typebox";
import { terminalDelivery } from "../../src/terminal/delivery.ts";
import { Value } from "typebox/value";

export function toolContext(
  base: ExtensionContext,
  overrides: Partial<ExtensionContext> = {},
): ExtensionToolContext {
  return {
    ...base,
    ...overrides,
    tools: [],
    async executeTool() {
      throw new Error("Unexpected nested call in direct tool fixture.");
    },
  };
}

export interface FixtureTool {
  execute(
    id: string,
    params: unknown,
    signal: AbortSignal | undefined,
    update: ((value: AgentToolResult<unknown>) => void) | undefined,
    context: ExtensionToolContext,
  ): Promise<AgentToolResult<unknown>>;
  prepareLoadout?: (loadout: ToolLoadout) => ToolLoadoutChanges | undefined;
}

export function captureTool<S extends TSchema, D, R>(
  tool: ToolDefinition<S, D, R>,
): FixtureTool {
  return {
    async execute(id, params, signal, update, context) {
      if (!Value.Check(tool.parameters, params))
        throw new Error("Invalid fixture tool parameters.");
      return tool.execute(id, params, signal, update, context);
    },
    prepareLoadout: tool.prepareLoadout,
  };
}

export function registeredTool(
  tools: ReadonlyMap<string, FixtureTool>,
  name: string,
): FixtureTool {
  const tool = tools.get(name);
  assert.ok(tool, `Tool not registered: ${name}`);
  return tool;
}

export function fixtureModel(
  id: string,
  input: ("text" | "image")[],
): NonNullable<ExtensionContext["model"]> {
  return {
    id,
    name: id,
    input,
    provider: "fixture",
    api: "openai-completions",
    baseUrl: "http://127.0.0.1:1",
    reasoning: false,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 8192,
    maxTokens: 1024,
  };
}

export function checked<T extends TSchema>(
  schema: T,
  value: unknown,
): Static<T> {
  assert.ok(Value.Check(schema, value), "Fixture received invalid data.");
  return value;
}

export const emptyLoadout: ToolLoadout = {
  declared: [],
  callable: [],
  registered: [],
  getExposure() {
    return "direct";
  },
  getNamespace() {
    return undefined;
  },
  getPromptGuidelines() {
    return [];
  },
};

interface TerminalEvents {
  api: ExtensionAPI;
  tree(ctx: ExtensionContext): Promise<void>;
  shutdown(ctx: ExtensionContext): Promise<void>;
  changeModel(ctx: ExtensionContext): Promise<void>;
}

export function terminalEvents(pi: ExtensionAPI): TerminalEvents {
  const hooks = new Map<string, unknown>();
  return {
    api: {
      ...pi,
      on(event, handler) {
        if (
          event !== "session_tree" &&
          event !== "session_shutdown" &&
          event !== "model_select"
        )
          return () => {};
        hooks.set(event, handler);
        return () => {
          hooks.delete(event);
        };
      },
    },
    async tree(ctx) {
      const handler = hooks.get("session_tree");
      assert.ok(typeof handler === "function");
      const event: SessionTreeEvent = {
        type: "session_tree",
        newLeafId: ctx.sessionManager.getLeafId(),
        oldLeafId: null,
      };
      await Reflect.apply(handler, undefined, [event, ctx]);
    },
    async changeModel(ctx) {
      const handler = hooks.get("model_select");
      assert.ok(typeof handler === "function" && ctx.model);
      const event: ModelSelectEvent = {
        type: "model_select",
        model: ctx.model,
        previousModel: undefined,
        source: "set",
      };
      await Reflect.apply(handler, undefined, [event, ctx]);
    },
    async shutdown(ctx) {
      const handler = hooks.get("session_shutdown");
      if (typeof handler !== "function") return;
      const event: SessionShutdownEvent = {
        type: "session_shutdown",
        reason: "quit",
      };
      await Reflect.apply(handler, undefined, [event, ctx]);
    },
  };
}

export async function terminalFixtureCall(
  tools: ReadonlyMap<string, FixtureTool>,
  name: string,
  id: string,
  args: unknown,
  ctx: ExtensionToolContext,
): Promise<AgentToolResult<unknown>> {
  const result = await registeredTool(tools, name).execute(
    id,
    args,
    undefined,
    undefined,
    ctx,
  );
  assert.deepEqual(Object.keys(Object(result.details)), [
    "harmony_terminal_delivery",
  ]);
  assert.equal(
    result.content[0]?.type === "text" && result.content[0].text,
    "[Harmony: terminal output was not retained for replay.]",
  );
  const message = {
    role: "toolResult",
    toolName: name,
    toolCallId: id,
    ...result,
  };
  const projected = terminalDelivery.project([message], ctx)?.[0]?.content[0];
  assert.ok(projected?.type === "text");
  assert.equal(terminalDelivery.project([message], ctx), undefined);
  const details: unknown = JSON.parse(projected.text);
  return { ...result, details };
}
