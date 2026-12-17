import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { reviewChoice } from "../../interaction/review.ts";
import { quotedField } from "../../interaction/quote.ts";
import { HarmonyError, request } from "../../transport/request.ts";
import { exactSecondaryPath } from "./artifact.ts";
import { authorizeSecondaryInputs, type ScopedSecondaryAuthority } from "./authority.ts";
import type { DelegationWorkspace } from "./workspace.ts";

const Frame = Type.Object({
	path: Type.String(),
	text: Type.String(),
	identity: Type.Tuple([Type.String({ pattern: "^[0-9]+$" }), Type.String({ pattern: "^[0-9]+$" })]),
}, { additionalProperties: false });

const unavailable = (error: unknown): object | undefined => {
	if (!(error instanceof HarmonyError)) return;
	switch (error.code) {
		case "file_not_found":
		case "read_failed": return { status: "file_unavailable" };
		case "limit_exceeded": return { status: "file_too_large" };
		case "not_regular_file":
		case "unsupported_type": return { status: "unsupported_file_type" };
	}
};

export function reviewedLiveRead(ctx: ExtensionContext, scope: {
	agent: string; recipient: string; paths: readonly string[]; policy: ScopedSecondaryAuthority; workspace: DelegationWorkspace;
}, verify: () => Promise<void>, disclosed: Set<string>, declined: Set<string>, readBackend = request) {
	const paths = new Set(scope.paths);
	return async (path: string, signal: AbortSignal): Promise<object> => {
		if (!exactSecondaryPath(path) || !paths.has(path)) return { status: "not_permitted" };
		if (declined.has(path)) return { status: "not_approved" };
		const check = async () => {
			signal.throwIfAborted();
			await verify();
			await authorizeSecondaryInputs(scope.policy, scope.workspace, [path], signal);
			await verify();
			signal.throwIfAborted();
		};
		const read = async () => {
			const result = await readBackend("read.delegated", ctx.cwd, signal, {
				params: { path, agent: scope.agent, bind_identity: true, secondary: scope.policy.limits },
			});
			if (!Value.Check(Frame, result) || result.path !== path || Buffer.byteLength(result.text) > 4096) {
				throw new Error("The live read did not match its scope.");
			}
			return result;
		};
		await check();
		let candidate: Awaited<ReturnType<typeof read>>;
		try { candidate = await read(); }
		catch (error) {
			await check();
			const receipt = unavailable(error);
			if (receipt) return receipt;
			throw error;
		}
		await check();
		const accepted = await reviewChoice(ctx, "Share this project file with the secondary?", [
			"Recipient: " + quotedField(scope.recipient),
			"Project: " + quotedField(scope.workspace.root),
			"Path: " + quotedField(path),
			"Exact text (JSON-escaped): " + quotedField(candidate.text),
		].join("\n"), "Share this exact text", signal, check);
		await check();
		if (accepted !== "once") {
			declined.add(path);
			return { status: "not_approved" };
		}
		let actual: Awaited<ReturnType<typeof read>>;
		try { actual = await read(); }
		catch (error) {
			await check();
			if (unavailable(error)) return { status: "file_changed" };
			throw error;
		}
		await check();
		if (candidate.text !== actual.text || candidate.identity.some((id, index) => id !== actual.identity[index])) {
			return { status: "file_changed" };
		}
		disclosed.add(path);
		return { kind: "untrusted_file_data", path, text: actual.text };
	};
}
