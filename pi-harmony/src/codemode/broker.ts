import type {
  ExtensionAPI,
  ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { isScratchReadCall } from "../scratch/route.ts";
import { scriptTool } from "./policy.ts";

type Outcome = Awaited<ReturnType<ExtensionToolContext["executeTool"]>>;
type Handler = (
  id: string,
  args: unknown,
  signal: AbortSignal,
  ctx: ExtensionToolContext,
) => Promise<Outcome>;
const Arguments = Type.Record(Type.String(), Type.Unknown());

export interface ScriptBroker {
  host: ExtensionAPI;
  has(name: string): boolean;
  execute(
    name: string,
    id: string,
    args: unknown,
    signal: AbortSignal,
    ctx: ExtensionToolContext,
  ): Promise<Outcome>;
}

export function scriptBroker(pi: ExtensionAPI): ScriptBroker {
  const handlers = new Map<string, Handler>();
  const host: ExtensionAPI = {
    ...pi,
    registerTool(tool) {
      pi.registerTool(tool);
      if (!scriptTool(tool.name)) return;
      if (handlers.has(tool.name))
        throw new Error("Duplicate Harmony script operation.");
      // Capture Harmony's definitions, not a tool supplied later by another extension.
      handlers.set(tool.name, async (id, args, signal, ctx) => {
        signal.throwIfAborted();
        if (isScratchReadCall(tool.name, args))
          throw new Error("Private scratch is not available to Code Mode.");
        if (
          !Value.Check(Arguments, args) ||
          !Value.Check(tool.parameters, args)
        ) {
          throw new Error("Invalid Code Mode tool arguments.");
        }
        const toolCall = {
          type: "toolCall" as const,
          id,
          name: tool.name,
          arguments: args,
        };
        try {
          const result = await tool.execute(id, args, signal, undefined, ctx);
          signal.throwIfAborted();
          return { toolCall, result, isError: result.isError === true };
        } catch {
          signal.throwIfAborted();
          return {
            toolCall,
            isError: true,
            result: {
              content: [
                {
                  type: "text",
                  text: "Harmony denied or could not complete this read-only operation.",
                },
              ],
              details: {},
            },
          };
        }
      });
    },
  };
  return {
    host,
    has: (name) => handlers.has(name),
    execute(name, id, args, signal, ctx) {
      const handler = handlers.get(name);
      if (!handler) throw new Error("Unavailable Harmony script operation.");
      return handler(id, args, signal, ctx);
    },
  };
}
