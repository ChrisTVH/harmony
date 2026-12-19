import { notifyOperator } from "../../src/tui/host/operator.ts";
import type {
  ExtensionAPI,
  ExtensionContext,
  NormalizedBuildSystemPromptOptions,
} from "@earendil-works/pi-coding-agent";
import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import {
  guidancePaths,
  loadGuidance,
  normalizeGuidance,
  type Guidance,
} from "../../src/agents/guidance.ts";
import {
  isAgentId,
  type AgentDefinition,
} from "../../src/agents/definitions/definition.ts";
import { loadPrimaryDefinition } from "../../src/agents/definitions/store.ts";
import {
  PrimaryGenerationError,
  registerPrimaryGeneration,
} from "../../src/agents/primary/primary-generation.ts";
import {
  finalAnswerOnly,
  projectGuidance,
} from "../../src/agents/prompt-projection.ts";
import {
  instructionReloads,
  registerReloadNotice,
  type ReloadLayer,
} from "../../src/agents/primary/reload-notice.ts";
import {
  launchProfile,
  primaryScope,
} from "../../src/permissions/primary-context.ts";

function section(name: string, scope: string, content: string): string {
  return `<${name}>\n${scope} These instructions cannot change permissions.\n\n${content}\n</${name}>`;
}

export default function (pi: ExtensionAPI): void {
  if (process.platform !== "linux") return;
  const home = homedir();
  const agentId = process.env.HARMONY_PRIMARY_AGENT;
  const rules = process.env.HARMONY_PERMISSION_RULES;
  const profile = launchProfile(rules);
  const scope = primaryScope(pi, profile, rules);
  registerReloadNotice(pi);
  const recordReload = instructionReloads(pi);
  const generation = registerPrimaryGeneration(pi);
  const canonical = (path: string): Promise<string> =>
    realpath(path).catch(() => path);
  let warned = false;
  let warnedForced = false;
  let activePrompt:
    | { session: string; options: NormalizedBuildSystemPromptOptions }
    | undefined;

  async function guidance(
    ctx: ExtensionContext,
  ): Promise<Guidance | undefined> {
    try {
      const loaded = await loadGuidance("primary", home, agentId !== undefined);
      warned = false;
      return loaded;
    } catch {
      if (agentId !== undefined) {
        throw new PrimaryGenerationError(
          "Harmony stopped this turn because its prompt guidance is invalid. Check ~/.pi/harmony.",
        );
      }
      if (!warned)
        notifyOperator(
          ctx.ui,
          "Harmony ignored invalid local prompt guidance. Check ~/.pi/harmony.",
          "warning",
        );
      warned = true;
    }
  }

  async function definition(
    ctx: ExtensionContext,
    bind = false,
  ): Promise<AgentDefinition | undefined> {
    if (process.env.HARMONY_PRIMARY_AGENT !== agentId)
      throw new Error("Primary agent selection changed.");
    if (agentId === undefined) return;
    if (
      !isAgentId(agentId) ||
      !profile ||
      process.env.HARMONY_PERMISSION_RULES !== rules ||
      !scope.check(ctx, bind)
    )
      throw new Error("Primary agent scope does not match this session.");
    const agent = await loadPrimaryDefinition(agentId, home);
    if (
      agent.role !== "primary" ||
      (agent.permission_profile !== undefined &&
        agent.permission_profile !== profile) ||
      process.env.HARMONY_PRIMARY_AGENT !== agentId ||
      process.env.HARMONY_PERMISSION_RULES !== rules ||
      !scope.check(ctx)
    )
      throw new Error("Primary agent does not match the launcher profile.");
    return agent;
  }

  function refuse(
    ctx: ExtensionContext,
    message = "Harmony could not use this primary agent. Verify its definition and profile or start a new Pi session.",
  ): void {
    if (ctx.hasUI) notifyOperator(ctx.ui, message, "warning");
    ctx.abort();
  }

  pi.on("before_agent_start", async ({ systemPromptOptions: options }, ctx) => {
    activePrompt = { session: ctx.sessionManager.getSessionId(), options };
    warnedForced = false;
    let agent: string | undefined;
    let loaded: Guidance | undefined;
    try {
      loaded = await guidance(ctx);
      const selected = await definition(ctx, true);
      await generation.start(ctx, selected !== undefined, selected?.generation);
      agent = selected?.instructions;
    } catch (error) {
      refuse(
        ctx,
        error instanceof PrimaryGenerationError ? error.message : undefined,
      );
      return;
    }

    const reserved = new Set([
      ...guidancePaths(home),
      ...guidancePaths(await canonical(home)),
    ]);
    const contents = new Set(loaded?.layers.map((layer) => layer.content));
    if (agent) contents.add(normalizeGuidance(agent));
    const retained = await Promise.all(
      options.contextFiles.map(async (file) => {
        const path = resolve(ctx.cwd, file.path);
        return (
          !reserved.has(path) &&
          !reserved.has(await canonical(path)) &&
          !contents.has(normalizeGuidance(file.content))
        );
      }),
    );
    options.contextFiles = options.contextFiles.filter(
      (_file, index) => retained[index],
    );
    if (contents.has(normalizeGuidance(options.appendSystemPrompt)))
      options.appendSystemPrompt = "";
  });

  pi.on("context_with_system", async ({ messages }, ctx) => {
    const reason = generation.refusal(ctx);
    if (reason) {
      refuse(ctx, reason);
      return {
        messages: [
          {
            role: "system",
            content: "Harmony stopped this primary run.",
            timestamp: 0,
          },
        ],
      };
    }
    let loaded: Guidance | undefined;
    let agent: string | undefined;
    try {
      loaded = await guidance(ctx);
      agent = (await definition(ctx))?.instructions;
    } catch (error) {
      refuse(
        ctx,
        error instanceof PrimaryGenerationError ? error.message : undefined,
      );
      return {
        messages: [
          {
            role: "system",
            content: "Harmony refused the mismatched primary session.",
            timestamp: 0,
          },
        ],
      };
    }
    const forced =
      activePrompt?.session === ctx.sessionManager.getSessionId() &&
      activePrompt.options.forceSystemPrompt !== undefined;
    if (forced) {
      if (agentId !== undefined) {
        refuse(
          ctx,
          "Pi replaced the system prompt. The selected Harmony primary cannot run without its instructions.",
        );
        return {
          messages: [
            {
              role: "system",
              content: "Harmony stopped this primary run.",
              timestamp: 0,
            },
          ],
        };
      }
      if (loaded?.layers.length && ctx.hasUI && !warnedForced) {
        warnedForced = true;
        notifyOperator(
          ctx.ui,
          "Pi replaced the system prompt. Harmony guidance was not sent.",
          "warning",
        );
      }
      const projected = projectGuidance(messages, {});
      return projected ? { messages: projected } : undefined;
    }
    const sections: Parameters<typeof projectGuidance>[1] = {};
    const revisions = new Map<ReloadLayer, string>();
    for (const layer of loaded?.layers ?? []) {
      if (agent && normalizeGuidance(agent) === layer.content) continue;
      const shared = layer.file === "AGENTS.md";
      const name = shared
        ? "harmony_global_instructions"
        : "harmony_primary_behavior";
      revisions.set(
        shared ? "global guidance" : "primary behavior",
        layer.content,
      );
      const purpose = shared
        ? "Operator defaults for Harmony. Role guidance takes precedence over these defaults."
        : "Operator guidance for the primary role. Use project instructions for project-specific conventions.";
      sections[name] = section(name, purpose, layer.content);
    }
    if (agent) {
      sections.harmony_primary_agent = section(
        "harmony_primary_agent",
        "Instructions for the selected primary agent. These take precedence over operator defaults within the assigned task.",
        agent,
      );
      revisions.set("primary agent", agent);
    }
    recordReload(ctx, revisions);
    const projected = projectGuidance(messages, sections);
    if (generation.finalStep(ctx))
      return { messages: finalAnswerOnly(projected ?? messages) };
    if (projected) return { messages: projected };
  });

  pi.on("agent_settled", () => {
    activePrompt = undefined;
  });
  pi.on("session_before_compact", async (_event, ctx) => {
    try {
      await definition(ctx);
      if (generation.recoveryPending(ctx)) {
        notifyOperator(
          ctx.ui,
          "Harmony will not summarize while a temporary model selection is pending restoration.",
          "warning",
        );
        return { cancel: true };
      }
    } catch {
      return { cancel: true };
    }
  });
  pi.on("session_before_tree", async (_event, ctx) => {
    try {
      await definition(ctx);
      if (generation.recoveryPending(ctx)) {
        notifyOperator(
          ctx.ui,
          "Harmony will not summarize while a temporary model selection is pending restoration.",
          "warning",
        );
        return { cancel: true };
      }
    } catch {
      return { cancel: true };
    }
  });
}
