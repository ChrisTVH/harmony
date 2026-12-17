import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Value } from "typebox/value";
import { codeModeEnabled } from "../../codemode/policy.ts";
import { executeScript } from "../../codemode/runtime.ts";
import { quotedField } from "../../interaction/quote.ts";
import { reviewChoice } from "../../interaction/review.ts";
import { SecondaryReadParameters } from "../tool-catalogue.ts";
import { SECONDARY_CODE_BYTES } from "./code-contract.ts";
import type { ReviewRead } from "./job.ts";

const MAX_READS = 2;
const EXECUTION_MS = 5000;
const OUTPUT_BYTES = 2048;
const approvedRead = {
	name: "harmony_read", description: "Read only the exact file text previously approved in this child assignment.",
	parameters: SecondaryReadParameters,
};
interface ApprovedReads {
	paths: readonly string[];
	get(path: string, signal: AbortSignal): Promise<string>;
}

export function scopedSecondaryCode() {
	let reviewed = false;
	let ran = false;
	return {
		hasRun: () => ran,
		async run(ctx: ExtensionContext, recipient: string, code: string, signal: AbortSignal,
			check: (signal: AbortSignal) => Promise<void>, pause: ReviewRead, reads?: ApprovedReads): Promise<object> {
			if (reviewed) return { status: "code_already_requested" };
			if (!code.trim() || Buffer.byteLength(code) > SECONDARY_CODE_BYTES ||
				/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\p{Cf}\p{Zl}\p{Zp}]/u.test(code) ||
				/^[ \t]*\/\/[ \t]*@options[ \t]*:/mu.test(code)) return { status: "code_invalid_source" };
			const current = async (active: AbortSignal) => {
				active.throwIfAborted();
				if (!codeModeEnabled()) throw new Error("Secondary Code Mode is disabled.");
				await check(active);
				if (!codeModeEnabled()) throw new Error("Secondary Code Mode is disabled.");
				active.throwIfAborted();
			};
			await current(signal);
			if (reviewed) return { status: "code_already_requested" };
			reviewed = true;
			const accepted = await pause(operator => reviewChoice(ctx, "Run this secondary Code Mode script?", [
				"Secondary and recipient: " + quotedField(recipient),
				"Exact JavaScript (JSON-escaped): " + quotedField(code),
				"Only these previously reviewed files are readable:",
				...(reads?.paths.length ? reads.paths.map(path => quotedField(path)) : ["None."]),
				"No live file access, network, shell, delegation, background state or continuation.",
			].join("\n"), "Run this exact script", operator, current));
			await current(signal);
			if (accepted !== "once") return { status: "code_not_approved" };

			const stop = new AbortController();
			const active = AbortSignal.any([signal, stop.signal]);
			const permitted = new Set(reads?.paths);
			let calls = 0;
			ran = true;
			const result = await executeScript({
				source: { code, timeoutMs: EXECUTION_MS, outputBytes: OUTPUT_BYTES, waitMs: EXECUTION_MS, background: false },
				tools: permitted.size ? [approvedRead] : [], signal: active,
				beforeExecute: current,
				async call(name, args, callbackSignal) {
					if (++calls > MAX_READS || name !== approvedRead.name || !reads ||
						!Value.Check(SecondaryReadParameters, args) || !permitted.has(args.path)) {
						throw new Error("This snapshot is not available to the script.");
					}
					const nested = AbortSignal.any([active, callbackSignal]);
					try {
						await current(nested);
						const text = await reads.get(args.path, nested);
						await current(nested);
						return { isError: false, result: { content: [{ type: "text", text }], details: {} } };
					} catch (error) {
						// A script must not catch a scope revocation and print a
						// result from its already loaded data.
						stop.abort(error);
						throw error;
					}
				},
			});
			await current(active);
			return { kind: "untrusted_code_result", ok: result.isError !== true,
				text: result.content.flatMap(part => part.type === "text" ? [part.text] : []).join("\n") };
		},
	};
}
