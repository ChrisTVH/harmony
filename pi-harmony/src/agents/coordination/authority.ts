import type { Effect } from "../../permissions/policy.ts";
import type { ApprovalPreview, PrimaryChildHost } from "./coordinator.ts";

type ReadPolicy = (resource: string, signal: AbortSignal) => Promise<Effect>;

export interface ReadDisclosureAuthority {
  readonly ancestor: ReadPolicy;
  readonly child: ReadPolicy;
  verifyAssignment(
    preview: ApprovalPreview,
    stage: "dispatch" | "delivery",
    signal: AbortSignal,
  ): Promise<boolean>;
  verifySnapshot(
    resource: string,
    revision: string,
    signal: AbortSignal,
  ): Promise<boolean>;
}

export function authorizeReadDisclosure(
  authority: ReadDisclosureAuthority,
): PrimaryChildHost["authorize"] {
  return async (preview, stage, signal) => {
    signal.throwIfAborted();
    if ((await authority.verifyAssignment(preview, stage, signal)) !== true)
      return false;
    const resources = new Set<string>();
    for (const { resource } of preview.assignment.inputs) {
      for (
        let index = resource.indexOf("/");
        index >= 0;
        index = resource.indexOf("/", index + 1)
      ) {
        resources.add(resource.slice(0, index));
      }
      resources.add(resource);
    }
    for (const resource of resources) {
      signal.throwIfAborted();
      if (
        (await authority.ancestor(resource, signal)) !== "allow" ||
        (await authority.child(resource, signal)) !== "allow"
      )
        return false;
    }
    for (const input of preview.assignment.inputs) {
      signal.throwIfAborted();
      if (
        (await authority.verifySnapshot(
          input.resource,
          input.revision,
          signal,
        )) !== true
      )
        return false;
    }
    signal.throwIfAborted();
    return true;
  };
}
