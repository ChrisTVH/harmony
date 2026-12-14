import { Type } from "typebox";
import { Value } from "typebox/value";

const Options = Type.Object({
	timeout_ms: Type.Optional(Type.Integer({ minimum: 1, maximum: 300_000 })),
	timeout: Type.Optional(Type.Integer({ minimum: 1, maximum: 120_000 })),
	background: Type.Optional(Type.Boolean()),
	repl: Type.Optional(Type.Union([Type.Boolean(), Type.Literal("lexical")])),
	max_output_tokens: Type.Optional(Type.Integer({ minimum: 1, maximum: 4_000 })),
}, { additionalProperties: false });
const Input = Type.Object({ code: Type.String({ minLength: 1 }) }, { additionalProperties: false });

export interface ScriptSource { code: string; timeoutMs: number; outputBytes: number; waitMs: number; background: boolean; repl?: true | "lexical" }

export function boundedScript(input: unknown): ScriptSource {
	if (!Value.Check(Input, input) || Buffer.byteLength(input.code) > 32_768 || input.code.includes("\0")) {
		throw new Error("Code Mode requires JavaScript source within 32 KiB.");
	}
	let source = input.code;
	let timeout = 180_000;
	let waitMs = 120_000;
	let background = false;
	let repl: false | true | "lexical" = false;
	let output = 2_000;
	const first = /^\/\/ @options:[ \t]*([^\r\n]*)(?:\r?\n|$)/u.exec(source);
	if (first) {
		const options: unknown = JSON.parse(first[1] ?? "");
		if (!Value.Check(Options, options)) throw new Error("Invalid Code Mode budget.");
		timeout = options.timeout_ms ?? timeout;
		output = options.max_output_tokens ?? output;
		waitMs = options.timeout ?? waitMs;
		background = options.background ?? background;
		repl = options.repl ?? false;
		if (repl && (background || options.timeout !== undefined)) throw new Error("REPL data cells run in the foreground only.");
		source = source.slice(first[0].length);
	}
	if (!source.trim()) throw new Error("Code Mode requires a script.");
	return { code: source, timeoutMs: repl ? Math.min(timeout, 10_000) : timeout, outputBytes: output, waitMs, background,
		...(repl ? { repl } : {}) };
}
