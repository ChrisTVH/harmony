import { createHash } from "node:crypto";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { AgentDenials } from "../definitions/permission-fields.ts";
import { projectResource } from "../delegation/authority.ts";
import {
  sameWorkspace,
  delegationWorkspace,
  type DelegationWorkspace,
} from "../delegation/workspace.ts";
import { parsePolicyDecision } from "../../permissions/schema.ts";
import type { Effect } from "../../permissions/policy.ts";
import { request } from "../../transport/request.ts";

const Id = Type.String({ pattern: "^[0-9]{1,20}$" });
const Snapshot = Type.Object(
  {
    path: Type.String(),
    text: Type.String(),
    identity: Type.Tuple([Id, Id]),
  },
  { additionalProperties: false },
);

export function revision(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

const ProfileExists = Type.Object(
  { exists: Type.Literal(true) },
  { additionalProperties: false },
);

export interface ProjectAuthority {
  profileExists(profile: string, signal: AbortSignal): Promise<boolean>;
  verify(signal: AbortSignal): Promise<boolean>;
  effect(
    action:
      | "delegate"
      | "read"
      | "patch.syntax"
      | "knowledge.read"
      | "knowledge.write",
    resource: string | readonly string[],
    signal: AbortSignal,
    childProfile?: string,
    deny?: AgentDenials,
  ): Promise<Effect>;
  read(
    resource: string,
    child: string,
    signal: AbortSignal,
  ): Promise<{ resource: string; revision: string; text: string }>;
}

export function projectAuthority(
  workspace: DelegationWorkspace,
): ProjectAuthority {
  return {
    async profileExists(profile, signal) {
      const answer = await request(
        "permissions.profile_exists",
        workspace.cwd,
        signal,
        { params: { profile } },
      );
      return Value.Check(ProfileExists, answer);
    },
    async verify(signal) {
      return sameWorkspace(
        workspace,
        await delegationWorkspace(workspace.cwd, signal),
      );
    },
    async effect(action, resource, signal, childProfile, deny = []) {
      const paths = (typeof resource === "string" ? [resource] : resource).map(
        (item) => (action === "read" ? projectResource(workspace, item) : item),
      );
      if (!paths.length) return "deny";
      const answer = parsePolicyDecision(
        await request("permissions.check", workspace.cwd, signal, {
          params: {
            action,
            resources: paths,
            primary_child: {
              deny,
              ...(childProfile === undefined ? {} : { profile: childProfile }),
            },
          },
        }),
      );
      return answer.effect === "ask" && answer.standing
        ? "deny"
        : answer.effect;
    },
    async read(resource, child, signal) {
      const data = await request("read.delegated", workspace.cwd, signal, {
        params: { path: resource, agent: child, bind_identity: true },
      });
      if (
        !Value.Check(Snapshot, data) ||
        data.path !== resource ||
        Buffer.byteLength(data.text) > 4096
      ) {
        throw new Error("Rust did not bind the requested primary snapshot.");
      }
      return { resource, text: data.text, revision: revision(data) };
    },
  };
}
