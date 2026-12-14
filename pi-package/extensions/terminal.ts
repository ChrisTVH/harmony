import type { AgentToolResult, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { Type } from "typebox";

import { request } from "../src/transport/request.ts";
import { reviewPages } from "../src/interaction/review.ts";
import { TerminalClient } from "../src/terminal/client.ts";

import { parseTerminalFiles, parseTerminalResult, parseTerminalReview, supportsTerminalReview, type TerminalResult } from "../src/terminal/schema.ts";
import { quotedField as quoted } from "../src/interaction/quote.ts";

function asToolResult(result: TerminalResult): AgentToolResult<TerminalResult> {
	const text = JSON.stringify(result).replace(/[\u007f-\u009f\p{Cf}\p{Zl}\p{Zp}]/gu, char =>
		char.split("").map(unit => "\\u" + unit.charCodeAt(0).toString(16).padStart(4, "0")).join(""));
	return { content: [{ type: "text", text }], details: result };
}

function bytes(value: string, limit: number, field: string): void {
	if (Buffer.byteLength(value, "utf8") > limit) throw new Error(`${field} exceeds ${limit} UTF-8 bytes.`);
}

async function ask(ctx: ExtensionContext, title: string, message: string, scope: NonNullable<Parameters<typeof reviewPages>[5]>, signal?: AbortSignal): Promise<void> {
	if (!ctx.hasUI) throw new Error("Terminal action requires operator approval in an interactive Pi session.");
	if (!await reviewPages(ctx, title, message, "Allow exactly this action", signal, scope)) throw new Error("Terminal action declined.");
}

function contained(root: string, cwd: string): boolean {
	const path = relative(root, cwd);
	return !isAbsolute(path) && path !== ".." && !path.startsWith(".." + sep);
}

const wait = Type.Optional(Type.Integer({ minimum: 0, maximum: 1000, description: "Milliseconds to collect output before returning (default: 100)." }));

export default function (pi: ExtensionAPI): void {
	const configured = process.env.HARMONY_TERMINAL_ROOT;
	const mode = process.env.HARMONY_TERMINAL_MODE;
	if (process.platform !== "linux" || !configured || !isAbsolute(configured)) return;
	const files = mode === "isolated" ? parseTerminalFiles(process.env.HARMONY_TERMINAL_FILES) : undefined;
	if (mode !== undefined ? files === undefined : process.env.HARMONY_TERMINAL_TRUSTED !== "1") return;
	let root: string;
	try {
		root = realpathSync(configured);
		if (root === "/" || !statSync(root).isDirectory()) return;
	} catch {
		return;
	}

	let client: TerminalClient | undefined;
	let compatible = false;
	let epoch = 0;
	const retire = async (shutdown: boolean): Promise<void> => {
		epoch++;
		compatible = false;
		const current = client;
		if (current && !await current.retire() && shutdown) current.releaseRetired();
	};
	pi.on("session_shutdown", () => retire(true));
	pi.on("session_tree", () => retire(false));

	pi.registerTool({
		name: "harmony_exec_command",
		label: "Harmony Terminal",
		executionMode: "sequential",
		description: (files === undefined ?
			"Run a command in the trusted local project after operator approval." :
			"Run a command in an isolated Linux shell with a read-only snapshot of selected files, private temporary storage and no host network.") +
			" Use harmony_write_stdin with the returned session ID to continue the same process.",
		parameters: Type.Object({
			command: Type.String({ minLength: 1, maxLength: 8192, description: "Command passed to the selected shell." }),
			shell: Type.Optional(Type.Union([Type.Literal("bash"), Type.Literal("sh")], { description: "Interpreter (default bash in Pi)." })),
			workdir: Type.Optional(Type.String({ description: "Working directory relative to Pi's current directory, or an absolute path inside the trusted workspace." })),
			tty: Type.Optional(Type.Boolean({ description: "Allocate a real terminal (PTY) instead of writable pipes." })),
			waitMs: wait,
			timeoutMs: Type.Optional(Type.Integer({ minimum: 1, maximum: 600000, description: "Maximum process lifetime in milliseconds (default: 120000)." })),
		}),
		async execute(_id, params, signal, _onUpdate, ctx) {
			bytes(params.command, 8192, "command");
			if (!ctx.hasUI) throw new Error("Terminal action requires operator approval in an interactive Pi session.");
			const cwd = resolve(ctx.cwd, params.workdir ?? ".");
			if (!contained(root, cwd)) throw new Error("Working directory must be accessible inside the opted-in workspace without symlinks.");
			if (signal?.aborted) throw new DOMException("Terminal command cancelled.", "AbortError");
			const scopeEpoch = epoch;
			if (!compatible) {
				const caps = await request("capabilities", ctx.cwd, signal);
				if (scopeEpoch !== epoch) throw new Error("Terminal workspace view changed.");
				if (!supportsTerminalReview(caps, files !== undefined)) {
					throw new Error("Harmony binary does not support this terminal profile and review protocol. Set HARMONY_BIN to a matching build.");
				}
				compatible = true;
			}
			const shell = params.shell ?? "bash";
			const previous = client;
			if (previous?.isClosed) {
				// Never start another backend while the old supervisor may still be running.
				if (!await previous.retire()) throw new Error("The previous Harmony terminal backend is still shutting down.");
				if (scopeEpoch !== epoch || signal?.aborted) throw new DOMException("Terminal command cancelled.", "AbortError");
				if (client === previous) client = undefined;
			}
			const connection = client ??= new TerminalClient(ctx.cwd, root, files);
			const preview = parseTerminalReview(await connection.request("terminal.prepare", {
				command: params.command, shell, workdir: relative(root, cwd) || ".", tty: params.tty,
				wait_ms: params.waitMs, timeout_ms: params.timeoutMs,
			}, signal), { cwd, command: params.command, shell, tty: params.tty ?? false, timeout_ms: params.timeoutMs ?? 120000, isolatedFiles: files });
			const ticket = { ticket: preview.ticket };
			try {
				await ask(ctx, "Allow this local command?", [
					`Directory: ${quoted(preview.cwd)}`,
					...(preview.isolation ? [
						"Isolation: read-only copies, private /tmp, no host network or home",
						...preview.isolation.files.map(file => `Exposed file: ${quoted(file)}`),
						...(preview.isolation.files.length === 0 ? ["No workspace files exposed"] : []),
					] : ["Trusted mode: command has normal user access."]),
					`Shell: /bin/${preview.shell}`,
					`Mode: ${preview.tty ? "PTY" : "pipes"}`,
					`Timeout: ${preview.timeout_ms} ms`,
					`Command (quoted): ${quoted(preview.command)}`,
				].join("\n"), { action: "terminal.exec", resources: [preview.command] }, signal);
				if (signal?.aborted || scopeEpoch !== epoch) throw new DOMException("Terminal command cancelled.", "AbortError");
				return asToolResult(parseTerminalResult(await connection.request("terminal.exec_prepared", ticket, signal), 0));
			} finally {
				await connection.request("terminal.discard_prepared", ticket).catch(() => {});
			}
		},
	});

	pi.registerTool({
		name: "harmony_write_stdin",
		label: "Harmony Terminal Input",
		executionMode: "sequential",
		description: "Interact with a running Harmony command. Omit chars to poll; send chars (including newline when needed), close pipe input with eof, or stop it with cancel. Poll again if more_output is true. If bytes_accepted is nonzero, do not resend those bytes even while pending.",
		parameters: Type.Object({
			sessionId: Type.String({ minLength: 1, maxLength: 128 }),
			chars: Type.Optional(Type.String({ maxLength: 4096 })),
			action: Type.Optional(Type.Union([Type.Literal("send"), Type.Literal("eof"), Type.Literal("cancel")])),
			waitMs: wait,
		}),
		async execute(_id, params, signal, _onUpdate, ctx) {
			const connection = client;
			const scopeEpoch = epoch;
			if (!connection || connection.isClosed) throw new Error("No active Harmony terminal connection in this Pi branch. Previous session IDs cannot be resumed.");
			const chars = params.chars ?? "";
			bytes(chars, 4096, "chars");
			if (chars && params.action && params.action !== "send") throw new Error("Input cannot be combined with EOF or cancel.");
			if (signal?.aborted) throw new DOMException("Terminal input cancelled.", "AbortError");
			if (chars || params.action === "eof") {
				await ask(ctx, "Allow this terminal input?", `Session: ${quoted(params.sessionId)}\n${chars ? quoted(chars) : "Close stdin (EOF)"}`, { action: "terminal.input", resources: [params.sessionId] }, signal);
			}
			if (scopeEpoch !== epoch || signal?.aborted) throw new DOMException("Terminal input cancelled.", "AbortError");
			return asToolResult(parseTerminalResult(await connection.request("terminal.write_stdin", {
				session_id: params.sessionId, chars, action: params.action, wait_ms: params.waitMs,
			}, signal), Buffer.byteLength(chars, "utf8"), params.sessionId));
		},
	});
}
