import type {
  ExtensionAPI,
  ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import type { Destination } from "../../interaction/delivery.ts";
import { withScriptScope } from "../authority.ts";
import { CODE_TOOL } from "../policy.ts";
import type { ScriptSource } from "../source.ts";
import { runContinuation } from "./continuation.ts";
import {
  authorizeContinuationDiscovery,
  continuationDiscoveryDelivery,
  findWorkspace,
} from "./continuation-discovery-delivery.ts";

export async function runContinuationTool(
  pi: ExtensionAPI,
  ctx: ExtensionToolContext,
  id: string,
  model: Destination | undefined,
  rules: string | undefined,
  source: ScriptSource,
  check: () => void,
  turn: AbortSignal,
  available: (tool: { name: string }) => boolean,
  continuationEnabled: boolean,
): Promise<ReturnType<typeof continuationDiscoveryDelivery.stageChecked>> {
  const checkContinuation = (): void => {
    check();
    if (
      !continuationEnabled ||
      process.env.HARMONY_CODEMODE_CONTINUATION !== "1"
    ) {
      throw new Error("The continuation is disabled.");
    }
  };
  const workspace = findWorkspace(ctx);
  const allowDiscovery = (
    name: "harmony_find" | "harmony_script_list" | "harmony_grep",
  ): void => {
    checkContinuation();
    if (!ctx.tools.some((tool) => tool.name === name && available(tool))) {
      throw new Error("Workspace discovery is no longer permitted.");
    }
  };
  const value = await runContinuation(
    pi,
    ctx,
    rules,
    source,
    checkContinuation,
    turn,
    async (_job, active) => {
      active.throwIfAborted();
      const outcome = await withScriptScope(ctx.sessionManager, id, () =>
        ctx.executeTool("harmony_status", {}, { signal: active }),
      );
      active.throwIfAborted();
      if (outcome.isError)
        throw new Error("Harmony status was denied or did not complete.");
      return outcome.result.content
        .flatMap((part) => (part.type === "text" ? [part.text] : []))
        .join("\n");
    },
    undefined,
    {
      allowed: (name) =>
        ctx.tools.some((tool) => tool.name === name && available(tool)),
      ...(workspace
        ? {
            find: {
              workspace,
              async dispatch(call, active) {
                const outcome = await withScriptScope(
                  ctx.sessionManager,
                  id,
                  () =>
                    ctx.executeTool(call.name, call.args, { signal: active }),
                );
                if (outcome.isError)
                  throw new Error("Pi denied the detached workspace search.");
              },
              authorize: (evidence, active) =>
                authorizeContinuationDiscovery(
                  ctx,
                  id,
                  workspace,
                  evidence,
                  active,
                  allowDiscovery,
                ),
            },
          }
        : {}),
      async syntax(patchText, active) {
        const outcome = await withScriptScope(ctx.sessionManager, id, () =>
          ctx.executeTool(
            "harmony_check_patch_syntax",
            { patchText },
            { signal: active },
          ),
        );
        if (outcome.isError)
          throw new Error("Pi denied the detached syntax operation.");
      },
    },
  );
  checkContinuation();
  turn.throwIfAborted();
  if (
    !Array.isArray(value) &&
    value.state === "completed" &&
    value.discoveryEvidence
  ) {
    if (!model || !workspace)
      throw new Error("The discovery recipient is unavailable.");
    const { discoveryEvidence, ...result } = value;
    return continuationDiscoveryDelivery.stageChecked(
      ctx,
      CODE_TOOL,
      id,
      model,
      [{ type: "text", text: JSON.stringify(result) }],
      () => {
        checkContinuation();
        return authorizeContinuationDiscovery(
          ctx,
          id,
          workspace,
          discoveryEvidence,
          ctx.signal,
          allowDiscovery,
        );
      },
    );
  }
  return {
    content: [{ type: "text", text: JSON.stringify(value) }],
    details: {},
  };
}
