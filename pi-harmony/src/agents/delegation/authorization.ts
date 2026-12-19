import type { DelegationWorkspace } from "./workspace.ts";
import { projectResource, type SecondaryAuthority } from "./authority.ts";
import type { Intent } from "./job.ts";

export async function authorizeSecondaryEffect(
  authority: SecondaryAuthority,
  agent: string,
  intent: Intent,
  signal: AbortSignal,
  workspace: DelegationWorkspace,
  targets?: readonly string[],
): Promise<void> {
  if ((await authority.check("delegate", [agent], signal)) === "deny")
    throw new Error("Delegation is denied by policy.");
  if (intent.kind === "propose") {
    const resources = (targets ?? intent.targets).map((path) =>
      projectResource(workspace, path),
    );
    if (
      (await authority.check("delegate.propose", resources, signal)) === "deny"
    ) {
      throw new Error("The delegation policy refuses the proposal targets.");
    }
    if (
      (await authority.check("patch.syntax", ["patch"], signal)) !== "allow"
    ) {
      throw new Error(
        "The delegation policy must allow the proposal syntax check.",
      );
    }
  }
  if (
    intent.kind === "review" &&
    (await authority.check("delegate.review", [agent], signal)) === "deny"
  ) {
    throw new Error("The delegation policy refuses review by this profile.");
  }
}
