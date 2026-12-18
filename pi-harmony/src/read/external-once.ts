import { homedir } from "node:os";
import { basename, dirname, isAbsolute, relative, sep } from "node:path";
import type { AgentToolResult, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { rulesWithoutSavedGrants } from "../codemode/authority.ts";
import { quotedField } from "../interaction/quote.ts";
import { directReview } from "../interaction/review.ts";
import { HarmonyError } from "../transport/frame.ts";
import { JsonlSessionClient } from "../transport/session.ts";
import { readAuthority, readDeliveryFence, readDestination, recipientLabel, sameDestination, transientExternalRead } from "./delivery.ts";

import { EXTERNAL_DECLINED, EXTERNAL_NOT_AVAILABLE, EXTERNAL_UNAVAILABLE, EXTERNAL_TEXT_REQUIRED, EXTERNAL_CHANGED, READ_INTERRUPTED } from "./external-diagnostics.ts";

const reviewExternal = directReview(READ_INTERRUPTED);
const LENGTH = 8192;
const Preview = Type.Object({
	root: Type.String(), path: Type.String(), approval: Type.String({ pattern: "^[0-9a-f]{32}$" }),
});
const Text = Type.Object({ path: Type.String(), text: Type.String({ maxLength: LENGTH }) }, { additionalProperties: false });
const limitMessage = "External read can only review one plain UTF-8 file up to 8192 bytes.";

function externalFailure(error: unknown): Error {
	if (error instanceof HarmonyError) {
		if (error.code === "external_text_required") return new Error(EXTERNAL_TEXT_REQUIRED);
		if (error.code === "external_changed") return new Error(EXTERNAL_CHANGED);
	}
	return new Error(EXTERNAL_UNAVAILABLE);
}

function within(root: string, path: string): boolean {
	const local = relative(root, path);
	return local !== ".." && !local.startsWith(".." + sep) && !isAbsolute(local);
}

export function externalOnceTarget(path: string, home: string, project: string, configured?: string) {
	if (!path.startsWith("/") || !isAbsolute(home) || !isAbsolute(project) ||
		Buffer.byteLength(path) > 4096 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(path) ||
		path.slice(1).split("/").some(part => part === "" || part === "." || part === "..") || within(project, path)) return;
	if (configured !== undefined) {
		if (!isAbsolute(configured) || !within(configured, path) || configured === path) return;
		return { root: configured, file: relative(configured, path) };
	}
	const root = dirname(path);
	// Automatic scope is limited to a single non-hidden file in the user's
	// home tree. The backend also rejects sensitive paths, links and mount crossings.
	if (!within(home, path) || root === home || within(root, project) ||
		relative(home, path).split(sep).some(part => part.startsWith("."))) return;
	return { root, file: basename(path) };
}

export async function readExternalOnce(
	ctx: ExtensionContext, id: string, path: string, signal: AbortSignal | undefined,
	primaryCurrent: () => boolean,
): Promise<AgentToolResult<unknown>> {
	// This is not the older directory approval route. Never remember this
	// action, and never expose it to Code Mode, child agents or unattended runs.
	const configured = process.env.HARMONY_EXTERNAL_READ_ROOT;
	const project = process.env.HARMONY_READ_ROOT;
	const profile = process.env.HARMONY_PERMISSION_RULES;
	if (!ctx.hasUI || !primaryCurrent() || !project || !profile || process.env.HARMONY_MCP_ONLY === "1") throw new Error(EXTERNAL_NOT_AVAILABLE);
	const target = externalOnceTarget(path, homedir(), project, configured);
	const model = readDestination(ctx.model);
	if (!target || !model) throw new Error(EXTERNAL_NOT_AVAILABLE);
	const launch = ["HARMONY_MCP_ONLY", "HARMONY_REQUIRE_READ_ROOT", "HARMONY_EXTERNAL_READ_ROOT"].map(
		key => [key, process.env[key]] as const);
	const authority = readAuthority(ctx);
	const fence = readDeliveryFence(ctx);
	const current = (checkLeaf = true) => {
		if (signal?.aborted || ctx.signal?.aborted) throw new Error(READ_INTERRUPTED);
		authority();
		if ((checkLeaf && !fence()) || !primaryCurrent() || !sameDestination(ctx.model, model) ||
			launch.some(([key, value]) => process.env[key] !== value)) throw new Error(EXTERNAL_CHANGED);
	};
	const client = new JsonlSessionClient(ctx.cwd, {
		HARMONY_EXTERNAL_READ_ROOT: target.root,
		HARMONY_EXTERNAL_DIRECTORY_PILOT: "0",
		HARMONY_PERMISSION_RULES: rulesWithoutSavedGrants(profile),
	}, "Harmony exact external read", true);
	try {
		let preview: unknown;
		try { preview = await client.request("external.prepare", { path: target.file }, signal, current); }
		catch (error) { current(); throw externalFailure(error); }
		if (!Value.Check(Preview, preview) || preview.path !== path || preview.root !== target.root) throw new Error(EXTERNAL_UNAVAILABLE);
		current();
		const choice = await reviewExternal(ctx, "Read this file outside the project?", [
			"File: " + quotedField(path),
			"Recipient: " + quotedField(recipientLabel(model)),
			limitMessage,
			"Only this file, once. No folder access or saved approval.",
		].join("\n"), "Read this file once", signal);
		current();
		if (!choice) throw new Error(EXTERNAL_DECLINED);
		let result: unknown;
		try {
			result = await client.request("external.read", { path: target.file, approval: preview.approval }, signal, current);
		} catch (error) {
			current();
			throw externalFailure(error);
		}
		if (!Value.Check(Text, result) || result.path !== path || Buffer.byteLength(result.text) > LENGTH) throw new Error(EXTERNAL_UNAVAILABLE);
		current();
		return transientExternalRead(ctx, id, model, result.text, () => current(false));
	} finally {
		await client.close(true);
	}
}
