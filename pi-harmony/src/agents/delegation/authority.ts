import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { relative } from "node:path";
import type { SecondaryDefinition } from "../definitions/definition.ts";
import type {
  AgentDenials,
  DelegatedAction,
} from "../definitions/permission-fields.ts";
import { loadAgentDefinition } from "../definitions/store.ts";
import type { Effect } from "../../permissions/policy.ts";
import { parsePolicyDecision } from "../../permissions/schema.ts";
import { request } from "../../transport/request.ts";
import type { DelegationWorkspace } from "./workspace.ts";

export interface SecondaryLimits {
  profile?: string;
  deny: AgentDenials;
}

export interface SecondaryAuthority {
  check(
    action: DelegatedAction,
    resources: readonly string[],
    signal: AbortSignal,
  ): Promise<Effect>;
  verify(signal: AbortSignal): Promise<void>;
}

export type ScopedSecondaryAuthority = SecondaryAuthority & {
  limits: SecondaryLimits;
};

export function secondaryAuthority(
  ctx: Pick<ExtensionContext, "cwd">,
  agent: SecondaryDefinition,
  authorizedProfile: string | undefined,
  home: string,
): ScopedSecondaryAuthority {
  if (agent.permission_profile !== authorizedProfile) {
    throw new Error(
      "The secondary permission profile must match its trusted launcher entry.",
    );
  }
  const approved = JSON.stringify(agent);
  const limits = { profile: authorizedProfile, deny: agent.deny ?? [] };
  return {
    limits,
    async check(action, resources, signal) {
      const result = parsePolicyDecision(
        await request("permissions.check", ctx.cwd, signal, {
          params: { action, resources, secondary: limits },
        }),
      );
      if (result.effect === "ask" && result.standing)
        throw new Error("Delegation does not inherit saved approvals.");
      return result.effect;
    },
    async verify(signal) {
      signal.throwIfAborted();
      const latest = await loadAgentDefinition(agent.id, home);
      if (JSON.stringify(latest) !== approved)
        throw new Error("The secondary definition changed. Approve a new job.");
      signal.throwIfAborted();
    },
  };
}

export function projectResource(
  workspace: DelegationWorkspace,
  path: string,
): string {
  const prefix = relative(workspace.root, workspace.cwd);
  return prefix ? prefix + "/" + path : path;
}

export async function authorizeSecondaryInputs(
  authority: SecondaryAuthority,
  workspace: DelegationWorkspace,
  paths: readonly string[],
  signal: AbortSignal,
): Promise<void> {
  if (!paths.length) return;
  const resources = new Set<string>();
  for (const path of paths) {
    const resource = projectResource(workspace, path);
    for (
      let index = resource.indexOf("/");
      index >= 0;
      index = resource.indexOf("/", index + 1)
    ) {
      resources.add(resource.slice(0, index));
    }
    resources.add(resource);
  }
  if ((await authority.check("read", [...resources], signal)) !== "allow") {
    throw new Error(
      "Delegated snapshots require read permission without an inherited approval.",
    );
  }
}
