import { createHash } from "node:crypto";
import { relative } from "node:path";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { checkPolicy } from "../permissions/policy.ts";
import { request } from "../transport/request.ts";
import type { EvidenceFile } from "./artifact.ts";
import type { DelegationWorkspace } from "./workspace.ts";

const JSON_CHECK = "json.syntax";
const Result = Type.Union([
	Type.Object({ status: Type.Literal("valid") }, { additionalProperties: false }),
	Type.Object({ status: Type.Literal("invalid") }, { additionalProperties: false }),
	Type.Object({
		status: Type.Literal("unavailable"),
		reason: Type.Union([Type.Literal("byte_limit"), Type.Literal("depth_limit")]),
	}, { additionalProperties: false }),
]);

interface CheckReceipt {
	check: typeof JSON_CHECK;
	version: 1;
	index: number;
	input_digest: string;
	result: Static<typeof Result>;
	candidate_id?: string;
}

export type JsonCheckRunner = (index: number, file: EvidenceFile, signal: AbortSignal) => Promise<CheckReceipt>;

export async function authorizeJsonChecks(ctx: Pick<ExtensionContext, "cwd">, workspace: DelegationWorkspace,
	paths: readonly string[], signal: AbortSignal): Promise<void> {
	if (!paths.length) return;
	const prefix = relative(workspace.root, workspace.cwd);
	const resources = paths.map(path => JSON_CHECK + ":" + (prefix ? prefix + "/" + path : path));
	if (await checkPolicy(ctx, "delegate.check", resources, signal) === "deny") {
		throw new Error("The primary policy refuses a JSON check on this evidence.");
	}
}

export async function checkJsonSnapshot(ctx: Pick<ExtensionContext, "cwd">, index: number, file: EvidenceFile,
	signal: AbortSignal, candidateId?: string): Promise<CheckReceipt> {
	const value = await request("checks.json_syntax", ctx.cwd, signal, { params: { text: file.text } });
	if (!Value.Check(Result, value)) throw new Error("Harmony returned an invalid JSON check receipt.");
	return {
		check: JSON_CHECK,
		version: 1,
		index,
		input_digest: createHash("sha256").update(file.text).digest("hex"),
		result: value,
		...(candidateId ? { candidate_id: candidateId } : {}),
	};
}
