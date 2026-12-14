import { relative } from "node:path";
import type { DelegationWorkspace } from "./workspace.ts";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { checkPolicy } from "../permissions/policy.ts";
import type { Intent } from "./job.ts";

export async function authorizeSecondaryEffect(ctx: Pick<ExtensionContext, "cwd">, agent: string, intent: Intent,
	signal: AbortSignal, workspace: DelegationWorkspace, targets?: readonly string[]): Promise<void> {
	if (await checkPolicy(ctx, "delegate", [agent], signal) === "deny") throw new Error("Delegation is denied by policy.");
	if (intent.kind === "propose") {
		const prefix = relative(workspace.root, workspace.cwd);
		const resources = (targets ?? intent.targets).map(path => prefix ? prefix + "/" + path : path);
		if (await checkPolicy(ctx, "delegate.propose", resources, signal) === "deny") {
			throw new Error("The primary policy refuses the proposal targets.");
		}
		if (await checkPolicy(ctx, "patch.syntax", ["patch"], signal) !== "allow") {
			throw new Error("The primary policy must allow the proposal syntax check.");
		}
	}
	if (intent.kind === "review" && await checkPolicy(ctx, "delegate.review", [agent], signal) === "deny") {
		throw new Error("The primary policy refuses review by this profile.");
	}
}
