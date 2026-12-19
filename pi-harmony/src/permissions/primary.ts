import {
  PROJECT_PLAN_TOOL,
  projectKnowledgeEnabled,
} from "../knowledge/contract.ts";
import { QUESTION_ACTION } from "../questions/contract.ts";
import { notifyOperator } from "../tui/host/operator.ts";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { mediatedSecondaryEnabled } from "../codemode/effects/secondary/mediated-secondary.ts";
import { mediatedPatchEnabled } from "../codemode/effects/patch/mediated-patch.ts";
import { mediatedTerminalEnabled } from "../codemode/effects/terminal/mediated-terminal.ts";
import { mediatedWebEnabled } from "../codemode/effects/web/mediated-web.ts";
import { JOB_TOOL } from "../codemode/jobs/jobs.ts";
import {
  CODE_TOOL,
  SCRIPT_LIST,
  SCRIPT_READ,
  codeModeEnabled,
} from "../codemode/policy.ts";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import {
  launchProfile,
  primaryScope,
  primaryScopeNotice,
} from "./primary-context.ts";
import {
  EXTERNAL_PATCH_TOOL,
  EXTERNAL_TERMINAL_TOOL,
} from "./external-effects.ts";
import { request } from "../transport/request.ts";

import {
  projectKnowledgeTools,
  sharedAgentTools,
} from "../agents/tool-catalogue.ts";
import { SECRET_TOOL } from "../secret/contract.ts";
import { ORCHESTRATION_TOOL } from "../agents/coordination/contract.ts";

const Action = Type.Union([
  Type.Literal("skill"),
  Type.Literal("external_directory"),
  Type.Literal("mcp.call"),
  Type.Literal("mcp.resource.read"),
  Type.Literal("mcp.resource.list"),
  Type.Literal("delegate"),
  Type.Literal("delegate.propose"),
  Type.Literal("delegate.review"),
  Type.Literal("delegate.check"),
  Type.Literal("status"),
  Type.Literal("patch.syntax"),
  Type.Literal("code.execute"),
  Type.Literal("plan.read"),
  Type.Literal("plan.write"),
  Type.Literal("knowledge.read"),
  Type.Literal("knowledge.write"),
  Type.Literal("knowledge.approve"),
  Type.Literal("knowledge.cleanup"),
  Type.Literal(QUESTION_ACTION),
  Type.Literal("secret.probe"),
  Type.Literal("secret.sudo"),
  Type.Literal("secret.api"),
  Type.Literal("secret.ssh"),
  Type.Literal("secret.ssh.command"),
  Type.Literal("read"),
  Type.Literal("view"),
  Type.Literal("discover"),
  Type.Literal("patch.apply"),
  Type.Literal("terminal.exec"),
  Type.Literal("terminal.observe"),
  Type.Literal("terminal.input"),
  Type.Literal("terminal.cancel"),
  Type.Literal("web.fetch"),
  Type.Literal("web.search"),
]);
type Action = Static<typeof Action>;
const Catalogue = Type.Object(
  {
    profile: Type.Union([
      Type.Null(),
      Type.String({ pattern: "^[a-z0-9_-]{1,48}$" }),
    ]),
    actions: Type.Array(Action, {
      maxItems: Action.anyOf.length,
      uniqueItems: true,
    }),
  },
  { additionalProperties: false },
);

type Catalogue = Static<typeof Catalogue>;
interface ToolRequirement {
  all: readonly Action[];
  any?: readonly Action[];
  isolation?: true;
}

const tools = new Map<string, ToolRequirement>([
  ...sharedAgentTools.map((entry): [string, ToolRequirement] => [
    entry.name,
    {
      all: entry.actions,
      ...("isolation" in entry && { isolation: entry.isolation }),
    },
  ]),
  ...projectKnowledgeTools.primary.map((entry): [string, ToolRequirement] => [
    entry.name,
    { all: entry.actions },
  ]),
  ["harmony_delegate", { all: ["delegate"] }],
  [ORCHESTRATION_TOOL, { all: ["delegate"] }],
  ["harmony_read_external", { all: ["external_directory", "read"] }],
  [EXTERNAL_PATCH_TOOL, { all: ["external_directory", "read", "patch.apply"] }],
  [
    EXTERNAL_TERMINAL_TOOL,
    { all: ["external_directory", "read", "terminal.exec"] },
  ],
  ["harmony_status", { all: ["status"] }],
  [SCRIPT_READ, { all: ["read"] }],
  ["harmony_view", { all: ["read", "view"] }],
  [SCRIPT_LIST, { all: ["read", "discover"] }],
  [
    "harmony_terminal_status",
    { all: ["terminal.exec", "terminal.observe"], isolation: true },
  ],
  [
    "harmony_write_stdin",
    {
      all: ["terminal.exec"],
      any: ["terminal.observe", "terminal.input", "terminal.cancel"],
      isolation: true,
    },
  ],
  [
    SECRET_TOOL,
    {
      all: [],
      any: ["secret.probe", "secret.ssh", "secret.api", "secret.sudo"],
    },
  ],
]);

export function parsePrimaryCatalogue(value: unknown): Catalogue {
  if (!Value.Check(Catalogue, value))
    throw new Error("Invalid Harmony primary tool catalogue.");
  return value;
}

export function primaryToolAllowed(
  catalogue: Catalogue,
  tool: string,
  isolated: boolean,
): boolean {
  if (tool === CODE_TOOL || tool === JOB_TOOL)
    return (
      codeModeEnabled() &&
      catalogue.profile !== null &&
      catalogue.actions.some(
        (action) =>
          action === "read" ||
          action === "status" ||
          action === "patch.syntax" ||
          (tool === CODE_TOOL &&
            isolated &&
            mediatedTerminalEnabled() &&
            action === "terminal.exec") ||
          (tool === CODE_TOOL &&
            mediatedSecondaryEnabled() &&
            action === "delegate") ||
          (tool === CODE_TOOL &&
            mediatedPatchEnabled() &&
            action === "patch.apply") ||
          (tool === CODE_TOOL &&
            mediatedWebEnabled() &&
            (action === "web.search" ||
              (action === "web.fetch" &&
                process.env.HARMONY_WEBFETCH_ENABLED === "1"))),
      )
    );
  if (catalogue.profile === null) return true;
  const requirement: ToolRequirement | undefined =
    tool === PROJECT_PLAN_TOOL && !projectKnowledgeEnabled()
      ? { all: ["plan.read"] as const }
      : tools.get(tool);
  return (
    requirement !== undefined &&
    (!requirement.isolation || isolated) &&
    requirement.all.every((action) => catalogue.actions.includes(action)) &&
    (requirement.any === undefined ||
      requirement.any.some((action) => catalogue.actions.includes(action)))
  );
}

const MCP_SCOPE = Type.Object(
  {
    mcp_allowed: Type.Array(Type.String(), {
      maxItems: 128,
      uniqueItems: true,
    }),
  },
  { additionalProperties: false },
);
const mcpResources = new Set([
  "list_mcp_resources",
  "list_mcp_resource_templates",
  "read_mcp_resource",
]);
const mcpName = (name: string): boolean =>
  name.startsWith("mcp__") || mcpResources.has(name);
type ToolOrigin = Pick<
  ReturnType<ExtensionAPI["getAllTools"]>[number],
  "name" | "sourceInfo" | "exposure"
>;

/** A name alone is not provenance. Keep Pi's own visibility and server settings. */
export function isDirectNativeMcp(tool: ToolOrigin): boolean {
  return (
    tool.sourceInfo.source === "builtin" &&
    tool.sourceInfo.path === "builtin:mcp" &&
    tool.exposure === "direct" &&
    mcpName(tool.name)
  );
}

interface PrimaryGuard {
  permits(tool: string): boolean;
  isMcp(tool: string): boolean;
}

export function registerPrimaryProfile(pi: ExtensionAPI): PrimaryGuard {
  const rules = process.env.HARMONY_PERMISSION_RULES;
  const binary = process.env.HARMONY_BIN;
  const mode = process.env.HARMONY_TERMINAL_MODE;
  const mcpOnly = process.env.HARMONY_MCP_ONLY;
  const mcpDefault = process.env.HARMONY_MCP_DEFAULT;
  const fullToolset = process.env.HARMONY_FULL_TOOLSET ?? "1";
  const profile = launchProfile(rules);
  const agent = process.env.HARMONY_PRIMARY_AGENT;
  const root = process.env.HARMONY_READ_ROOT;
  const scope = primaryScope(pi, profile, rules);
  let catalogue: Catalogue | undefined;
  let contextAllowed = false;
  let refreshEpoch = 0;
  const sameLaunch = (): boolean =>
    process.env.HARMONY_PERMISSION_RULES === rules &&
    process.env.HARMONY_BIN === binary &&
    process.env.HARMONY_TERMINAL_MODE === mode &&
    process.env.HARMONY_PRIMARY_AGENT === agent &&
    process.env.HARMONY_MCP_ONLY === mcpOnly &&
    process.env.HARMONY_MCP_DEFAULT === mcpDefault &&
    (process.env.HARMONY_FULL_TOOLSET ?? "1") === fullToolset;
  const isMcp = (tool: string, registered?: readonly ToolOrigin[]): boolean =>
    mcpName(tool) &&
    (registered ?? pi.getAllTools()).some(
      (entry) => entry.name === tool && isDirectNativeMcp(entry),
    );
  const permits = (
    tool: string,
    registered?: readonly ToolOrigin[],
  ): boolean => {
    if (!sameLaunch() || !contextAllowed) return false;
    if (isMcp(tool, registered)) {
      return rules === undefined
        ? mcpOnly !== "1"
        : catalogue?.actions.includes("mcp.call") === true;
    }
    if (mcpOnly === "1") return false;
    // Memory owns an independent operator grant and only accepts a direct
    // primary call. Listing it under the built-in loadout never shares data.
    if (
      tool === "harmony_memory" &&
      mcpDefault === "1" &&
      fullToolset === "1"
    ) {
      return catalogue !== undefined;
    }
    return (
      rules === undefined ||
      (catalogue !== undefined &&
        primaryToolAllowed(catalogue, tool, mode === "isolated"))
    );
  };

  async function refresh(
    ctx: ExtensionContext,
    running = false,
  ): Promise<void> {
    const epoch = ++refreshEpoch;
    catalogue = undefined;
    contextAllowed = sameLaunch() && scope.check(ctx, true);
    if (rules === undefined && contextAllowed) return;
    if (contextAllowed) {
      try {
        const value = parsePrimaryCatalogue(
          await request("permissions.primary", ctx.cwd, ctx.signal),
        );
        if (epoch !== refreshEpoch) return;
        if (value.profile === profile) catalogue = value;
      } catch {
        /* An invalid policy or incompatible backend never enables a tool. */
      }
    }
    if (epoch !== refreshEpoch) return;
    // A failed probe blocks the run, not Pi's saved tool selection.
    if (!contextAllowed || !catalogue) {
      if (ctx.hasUI)
        notifyOperator(
          ctx.ui,
          contextAllowed
            ? "Harmony could not verify the primary profile. No tools were enabled."
            : primaryScopeNotice(ctx.cwd, root),
          "warning",
        );
      if (running) ctx.abort();
      return;
    }
    const registered = pi.getAllTools();
    const current = pi.getActiveTools();
    const allowed = current.filter((tool) => permits(tool, registered));
    if (allowed.length !== current.length) pi.setActiveTools(allowed);
  }
  const scoped = (ctx: ExtensionContext): boolean =>
    sameLaunch() && scope.check(ctx);
  pi.on("session_start", (_event, ctx) => refresh(ctx));
  pi.on("session_tree", (_event, ctx) => refresh(ctx));
  pi.on("before_agent_start", (_event, ctx) => refresh(ctx, true));
  pi.on("context", (_event, ctx) => {
    if (!scoped(ctx)) {
      ctx.abort();
      return { messages: [] };
    }
  });
  // Native MCP can finish connecting during its own before-agent-start
  // handler, after Harmony's tool refresh. Filter the actual declarations
  // when projecting a provider request, without changing Pi's loadout.
  pi.on("context_with_system", async ({ messages }, ctx) => {
    if (rules === undefined) return;
    const declared = new Set(
      messages.flatMap((message) =>
        message.role === "system"
          ? [...(message.toolsAdded ?? []), ...(message.toolsRemoved ?? [])]
              .map((tool) => tool.name)
              .filter(mcpName)
          : [],
      ),
    );
    if (!declared.size) return;
    let allowed = new Set<string>();
    try {
      const names =
        sameLaunch() &&
        contextAllowed &&
        catalogue?.actions.includes("mcp.call")
          ? pi
              .getAllTools()
              .filter(
                (tool) => declared.has(tool.name) && isDirectNativeMcp(tool),
              )
              .map((tool) => tool.name)
          : [];
      const approved = new Set<string>();
      for (let index = 0; index < names.length; index += 128) {
        const batch = names.slice(index, index + 128);
        const result = await request(
          "permissions.primary",
          ctx.cwd,
          ctx.signal,
          { params: { mcp_tools: batch } },
        );
        if (
          !Value.Check(MCP_SCOPE, result) ||
          result.mcp_allowed.some((name) => !batch.includes(name))
        ) {
          throw new Error("Invalid MCP declaration scope.");
        }
        for (const name of result.mcp_allowed) approved.add(name);
      }
      if (contextAllowed && scoped(ctx) && !ctx.signal?.aborted)
        allowed = approved;
    } catch {
      /* Do not advertise MCP when its exact policy cannot be verified. */
    }
    const keep = (name: string) => !mcpName(name) || allowed.has(name);
    return {
      messages: messages.map((message) =>
        message.role !== "system"
          ? message
          : {
              ...message,
              toolsAdded: message.toolsAdded?.filter((tool) => keep(tool.name)),
              toolsRemoved: message.toolsRemoved?.filter((tool) =>
                keep(tool.name),
              ),
            },
      ),
    };
  });
  pi.on("cache_warming_decision", (_event, ctx) => {
    if (!scoped(ctx)) return { action: "stop" };
  });
  pi.on("session_before_compact", (_event, ctx) => {
    if (!scoped(ctx)) return { cancel: true };
  });
  pi.on("session_before_tree", (_event, ctx) => {
    if (!scoped(ctx)) return { cancel: true };
  });
  return { permits, isMcp };
}
