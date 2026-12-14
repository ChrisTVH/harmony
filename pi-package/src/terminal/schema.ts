import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

const closed = { additionalProperties: false } as const;
const Count = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const NullableStatus = Type.Union([Type.Integer({ minimum: -2147483648, maximum: 2147483647 }), Type.Null()]);
const Shell = Type.Union([Type.Literal("bash"), Type.Literal("sh")]);
const Review = Type.Object({
	shell: Shell, ticket: Type.String({ pattern: "^[0-9a-f]+-[0-9a-f]+-review-[0-9]+$" }),
	cwd: Type.String(), command: Type.String(), tty: Type.Boolean(),
	timeout_ms: Type.Integer({ minimum: 1, maximum: 600000 }),
	isolation: Type.Optional(Type.Object({
		mode: Type.Literal("bubblewrap-v1"),
		files: Type.Array(Type.String({ minLength: 1, maxLength: 512 }), { maxItems: 16 }),
	}, closed)),
}, closed);
const Capability = Type.Object({
	terminal_review_lifetime: Type.Literal("connection"),
	terminal_isolation: Type.Optional(Type.Literal("bubblewrap-v1")),
});
const Files = Type.Array(Type.String({ minLength: 1, maxLength: 512 }), { maxItems: 16 });
const State = Type.Union([
	Type.Literal("running"), Type.Literal("stopping"), Type.Literal("exited"),
	Type.Literal("cancelled"), Type.Literal("timed_out"),
]);
const InputStatus = Type.Union([
	Type.Literal("none"), Type.Literal("closed"), Type.Literal("would_block"), Type.Literal("queued"),
	Type.Literal("eof_queued"), Type.Literal("sent"),
]);
const Session = { session_id: Type.String({ pattern: "^[0-9a-f]+-[0-9a-f]+-[0-9]+$" }), state: State };
const Redacted = Type.Object({ ...Session, output_redacted: Type.Literal(true) }, closed);
const Snapshot = Type.Object({
	...Session, exit_code: NullableStatus, signal: NullableStatus, output: Type.String(), more_output: Type.Boolean(),
	dropped_bytes: Count, bytes_written: Count, input_status: InputStatus, bytes_accepted: Count,
	pending_input_bytes: Count, discarded_input_bytes: Count,
}, closed);
export type TerminalResult = Static<typeof Redacted> | Static<typeof Snapshot>;
interface ExpectedReview { shell: Static<typeof Shell>; command: string; tty: boolean; timeout_ms: number; cwd: string; isolatedFiles?: string[] }

export function supportsTerminalReview(value: unknown, isolated = false): boolean {
	return Value.Check(Capability, value) && (!isolated || value.terminal_isolation === "bubblewrap-v1");
}

export function parseTerminalFiles(input: string | undefined): string[] | undefined {
	try {
		const value: unknown = JSON.parse(input ?? "[]");
		if (Value.Check(Files, value)) return value;
	} catch {}
	return undefined;
}

export function parseTerminalReview(value: unknown, expected: ExpectedReview): Static<typeof Review> {
	if (!Value.Check(Review, value) ||
		JSON.stringify(value.isolation?.files) !== JSON.stringify(expected.isolatedFiles) || value.cwd !== expected.cwd || value.command !== expected.command ||
		value.shell !== expected.shell || value.tty !== expected.tty || value.timeout_ms !== expected.timeout_ms) {
		throw new Error("Invalid terminal review. No command was started.");
	}
	return value;
}

export function parseTerminalResult(value: unknown, inputBytes: number, session?: string): TerminalResult {
	const matchesSession = (id: string): boolean => session === undefined || session === id;
	if (Value.Check(Redacted, value) && matchesSession(value.session_id)) return value;
	if (Value.Check(Snapshot, value) && matchesSession(value.session_id) &&
		value.bytes_written <= value.bytes_accepted &&
		(value.bytes_accepted === 0 || value.bytes_accepted === inputBytes)) return value;
	throw new Error("Invalid Harmony terminal result. Request outcome is unknown; check the session before retrying.");
}
