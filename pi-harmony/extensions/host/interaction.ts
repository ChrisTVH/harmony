import { QUESTION_TOOL } from "../../src/questions/contract.ts";
import {
  PROJECT_TOOLS,
  projectKnowledgeEnabled,
} from "../../src/knowledge/contract.ts";
import { allowsMediatedPatch } from "../../src/codemode/effects/patch/mediated-patch.ts";
import { allowsMediatedWeb } from "../../src/codemode/effects/web/mediated-web.ts";
import { isScriptChild } from "../../src/codemode/authority.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { JOB_TOOL } from "../../src/codemode/jobs/jobs.ts";
import { CODE_TOOL, requiresScriptParent } from "../../src/codemode/policy.ts";
import {
  EXTERNAL_PATCH_TOOL,
  EXTERNAL_TERMINAL_TOOL,
} from "../../src/permissions/external-effects.ts";
import { checkPolicy } from "../../src/permissions/policy.ts";
import { registerPrimaryProfile } from "../../src/permissions/primary.ts";
import { permissionCommands } from "../../src/permissions/operator.ts";
import { hasPolicyEnforcement } from "../../src/permissions/schema.ts";
import {
  request,
  requestSecretAuthority,
} from "../../src/transport/request.ts";
import {
  TERMINAL_STATUS_TOOL,
  type WorkspaceQueryGroup,
} from "../../src/interaction/workspace-query-group.ts";
import { cancelInteraction } from "../../src/interaction/lifecycle.ts";

import {
  registerHarmonyCommands,
  type CommandRoute,
} from "../../src/commands/router.ts";

import {
  ORCHESTRATION_TOOL,
  SOLITARY_CALL_REQUIRED,
} from "../../src/agents/coordination/contract.ts";

import {
  isScratchPatchCall,
  isScratchReadCall,
} from "../../src/scratch/route.ts";
import { SCRATCH_TOOL } from "../../src/scratch/errors.ts";
import {
  SECRET_TOOL,
  SECRET_SOLITARY_CALL_REQUIRED,
} from "../../src/secret/contract.ts";

const guarded = new Set([
  SCRATCH_TOOL,
  SECRET_TOOL,
  ORCHESTRATION_TOOL,
  EXTERNAL_PATCH_TOOL,
  EXTERNAL_TERMINAL_TOOL,
  CODE_TOOL,
  JOB_TOOL,
  "harmony_delegate",
  QUESTION_TOOL,
  "harmony_skill",
  "harmony_read_external",
  "harmony_apply_patch",
  "harmony_exec_command",
  "harmony_write_stdin",
  TERMINAL_STATUS_TOOL,
  "harmony_websearch",
  "harmony_webfetch",
  "harmony_view",
]);

const requiresSolitaryCall = (name: string) =>
  guarded.has(name) ||
  (projectKnowledgeEnabled() && PROJECT_TOOLS.some((tool) => tool === name)) ||
  ((name === "harmony_read" || name === "harmony_ls") &&
    process.env.HARMONY_PERMISSION_RULES !== undefined);

/** Pi prepares a batch before executing it. Guarded calls must be solitary,
 * so an unrelated sibling cannot cause an effect before or after a denial. */
export function registerInteraction(
  pi: ExtensionAPI,
  usePolicy?: (permits: (tool: string) => boolean) => void,
  queries?: WorkspaceQueryGroup,
): CommandRoute[] {
  const primary = registerPrimaryProfile(pi);
  usePolicy?.(primary.permits);
  let mixed = new Set<string>();
  let mixedSecret = false;
  let checkedBinary: string | undefined;
  pi.on("turn_start", () => {
    mixed = new Set();
    mixedSecret = false;
    queries?.clear();
  });
  pi.on("message_end", ({ message }) => {
    if (message.role !== "assistant") return;
    const tools = message.content.filter((part) => part.type === "toolCall");
    const localQueriesOnly = queries?.capture(tools) === true;
    mixedSecret =
      tools.length > 1 && tools.some((tool) => tool.name === SECRET_TOOL);
    mixed = new Set(
      !localQueriesOnly &&
        tools.length > 1 &&
        tools.some(
          (tool) =>
            requiresSolitaryCall(tool.name) ||
            isScratchReadCall(tool.name, tool.arguments) ||
            isScratchPatchCall(tool.name, tool.arguments),
        )
        ? tools.map((tool) => tool.id)
        : [],
    );
  });
  pi.on("tool_call", async (event, ctx) => {
    if (
      requiresScriptParent(event.toolName) &&
      !isScriptChild(ctx.sessionManager, event.parentToolCallId)
    ) {
      return {
        block: true,
        reason:
          "This operation is private to Harmony's read-only script broker.",
      };
    }
    if (!primary.permits(event.toolName)) {
      return {
        block: true,
        reason: "This tool is outside the active Harmony primary profile.",
      };
    }
    if (
      mixed.has(event.toolCallId) ||
      (event.parentToolCallId &&
        (isScratchReadCall(event.toolName, event.input) ||
          isScratchPatchCall(event.toolName, event.input))) ||
      (event.parentToolCallId &&
        requiresSolitaryCall(event.toolName) &&
        !allowsMediatedWeb(
          ctx.sessionManager,
          event.parentToolCallId,
          event.toolName,
        ) &&
        !allowsMediatedPatch(
          ctx.sessionManager,
          event.parentToolCallId,
          event.toolName,
        ))
    ) {
      return {
        block: true,
        reason:
          event.toolName === SECRET_TOOL ||
          (mixed.has(event.toolCallId) && mixedSecret)
            ? SECRET_SOLITARY_CALL_REQUIRED
            : SOLITARY_CALL_REQUIRED,
      };
    }
    if (
      primary.isMcp(event.toolName) &&
      process.env.HARMONY_PERMISSION_RULES !== undefined
    ) {
      try {
        if (
          !event.parentToolCallId &&
          (await checkPolicy(ctx, "mcp.call", [event.toolName], ctx.signal)) ===
            "allow" &&
          primary.permits(event.toolName)
        )
          return;
      } catch {
        /* An incompatible or unverifiable policy does not grant MCP access. */
      }
      return {
        block: true,
        reason:
          "This MCP call is outside the directly allowed tools of the active Harmony profile.",
      };
    }
    if (
      process.env.HARMONY_PERMISSION_RULES !== undefined &&
      event.toolName.startsWith("harmony_")
    ) {
      const binary = process.env.HARMONY_BIN || "harmony";
      const secret = event.toolName === SECRET_TOOL;
      if (secret || checkedBinary !== binary) {
        try {
          const caps = secret
            ? await requestSecretAuthority("capabilities", ctx.cwd, ctx.signal)
            : await request("capabilities", ctx.cwd, ctx.signal);
          if (!hasPolicyEnforcement(caps)) {
            return {
              block: true,
              terminate: true,
              reason:
                "Harmony binary cannot enforce the configured policy. Set HARMONY_BIN to a matching build.",
            };
          }
          if (!secret) checkedBinary = binary;
        } catch {
          return {
            block: true,
            terminate: true,
            reason:
              "Could not verify Harmony backend policy support; no tool was executed.",
          };
        }
      }
    }
  });
  pi.on("session_shutdown", (_event, ctx) => {
    cancelInteraction(ctx);
    mixed.clear();
    queries?.clear();
    checkedBinary = undefined;
  });
  pi.on("model_select", (_event, ctx) => {
    cancelInteraction(ctx);
  });
  pi.on("session_tree", (_event, ctx) => {
    cancelInteraction(ctx);
    mixed.clear();
    queries?.clear();
  });
  return permissionCommands();
}

export default function (pi: ExtensionAPI): void {
  registerHarmonyCommands(pi, registerInteraction(pi));
}
