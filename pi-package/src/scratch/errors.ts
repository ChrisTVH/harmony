import type { Transcript } from "../interaction/delivery.ts";

export const SCRATCH_TOOL = "harmony_scratch";
const messages = {
	path: "Use an exact file path below /tmp/harmony/.",
	unsupported: "Private scratch is available only on Linux.",
	parent: "Scratch parent is not safely owned.",
	private: "Scratch must be private to the operator.",
	closed: "Scratch area closed.",
	missing: "Scratch file not found.",
	text: "Scratch accepts text without NUL, up to 16 KiB per file.",
	count: "Scratch has too many open files. Remove unused files.",
	conflict: "A scratch file conflicts with this directory path.",
	full: "Not enough space on the scratch filesystem. Remove unused files; the previous file was preserved.",
	invalid: "Invalid scratch arguments.",
	destination: "A verified model destination is required.",
	slots: "Scratch has no free live session slots.",
	scope: "Scratch scope changed.",
	failed: "Scratch operation failed. Check the temporary directory and retry only if needed.",
} as const;

export class ScratchError extends Error {
	constructor(code: keyof typeof messages) { super(messages[code]); }
}

const safe = new Set<string>(Object.values(messages));
type ErrorContent = Pick<Transcript, "isError" | "content">;
function diagnostic(message: ErrorContent): string | undefined {
	if (message.isError !== true || !Array.isArray(message.content) || message.content.length !== 1) return;
	const part: unknown = message.content[0];
	if (part && typeof part === "object" && "type" in part && part.type === "text" &&
		"text" in part && typeof part.text === "string" && safe.has(part.text)) return part.text;
}

export function safeScratchDiagnostic(message: Transcript): boolean {
	const details = message.details;
	return diagnostic(message) !== undefined && details !== null && typeof details === "object" &&
		!Array.isArray(details) && Object.keys(details).length === 0;
}

export function sanitizeScratchError(message: ErrorContent & Pick<Transcript, "toolName">) {
	if (message.toolName !== SCRATCH_TOOL || message.isError !== true) return;
	return { content: [{ type: "text" as const, text: diagnostic(message) ?? messages.failed }], details: {} };
}
