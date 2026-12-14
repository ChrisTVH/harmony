import { spawn } from "node:child_process";

const MAX_LINE_BYTES = 64 * 1024;
// A fresh process handles one request; the caller's ID is only needed locally.
const WIRE_ID = "harmony-pi";

type RequestOptions = { id?: string; params?: unknown } & (
	| { lifecycle?: "read"; timeoutMs?: number }
	| { lifecycle: "mutation"; timeoutMs?: never }
);

export class HarmonyError extends Error {
	constructor(
		readonly id: string,
		readonly code: string,
		message: string,
		readonly retryAfterSeconds?: number,
		readonly data?: unknown,
	) {
		super(`${code}: ${message}`);
		this.name = "HarmonyError";
	}
}

export function request(operation: string, cwd: string, signal?: AbortSignal, options: RequestOptions = {}): Promise<unknown> {
	return new Promise((resolve, reject) => {
		const id = options.id ?? "harmony-pi";
		if (signal?.aborted) {
			reject(new DOMException("Harmony request cancelled.", "AbortError"));
			return;
		}
		const payload = JSON.stringify({ id: WIRE_ID, version: 1, operation, params: options.params,
			require_policy: process.env.HARMONY_PERMISSION_RULES === undefined ? undefined : true });
		if (Buffer.byteLength(payload, "utf8") > MAX_LINE_BYTES) {
			reject(new HarmonyError(id, "limit_exceeded", "Harmony request exceeds 65536 bytes."));
			return;
		}
		// After spawning, a mutation must not be killed on cancellation,
		// timeout, or overflow. Its caller must get a result or an explicit
		// unknown-outcome diagnostic.
		const mutation = options.lifecycle === "mutation";
		const deadline = mutation ? undefined : AbortSignal.timeout(options.timeoutMs ?? 5000);
		const unknownOutcome = (reason: string) =>
			new Error(`${reason} Patch outcome is unknown; verify the workspace before retrying.`);
		const responseTooLarge = "Harmony response exceeds 65536 bytes.";
		const child = spawn(process.env.HARMONY_BIN || "harmony", [], {
			cwd,
			...(deadline && { signal: signal ? AbortSignal.any([signal, deadline]) : deadline, killSignal: "SIGKILL" as const }),
			stdio: ["pipe", "pipe", "ignore"],
		});
		const chunks: Buffer[] = [];
		let bytes = 0;
		child.stdout.on("data", (chunk: Buffer) => {
			if (bytes > MAX_LINE_BYTES + 1) return;
			bytes += chunk.length;
			if (bytes > MAX_LINE_BYTES + 1) {
				if (!mutation) {
					reject(new Error(responseTooLarge));
					child.kill("SIGKILL");
				}
				return;
			}
			chunks.push(chunk);
		});
		child.once("error", (error) => {
			if (deadline?.aborted) reject(new Error("Harmony request timed out."));
			else if (!mutation && signal?.aborted) reject(new DOMException("Harmony request cancelled.", "AbortError"));
			else reject(error);
		});
		// A child that exits before reading its request may close stdin. `close` reports the result.
		child.stdin.once("error", () => {});
		child.once("close", (code) => {
			if (code !== 0) {
				const reason = `Harmony exited with code ${code}.`;
				reject(mutation ? unknownOutcome(reason) : new Error(reason));
				return;
			}
			if (bytes > MAX_LINE_BYTES + 1) {
				reject(mutation ? unknownOutcome(responseTooLarge) : new Error(responseTooLarge));
				return;
			}
			try {
				const frame = Buffer.concat(chunks);
				const lineBytes = frame[frame.length - 1] === 10 ? frame.subarray(0, -1) : frame;
				if (lineBytes.length > MAX_LINE_BYTES) {
					reject(mutation ? unknownOutcome(responseTooLarge) : new Error(responseTooLarge));
					return;
				}
				const line = new TextDecoder("utf-8", { fatal: true }).decode(lineBytes);
				if (line.includes("\n")) throw new Error("Expected one JSONL response.");
				const response = JSON.parse(line);
				if (response?.id === WIRE_ID && response.status === "ok" && Object.hasOwn(response, "result")) {
					resolve(response.result);
					return;
				}
				const failure = response?.error;
				if (response?.id === WIRE_ID && response.status === "error" &&
					typeof failure?.code === "string" && typeof failure?.message === "string") {
					const retry = failure.data?.retry_after_seconds;
					throw new HarmonyError(id, failure.code, failure.message, Number.isSafeInteger(retry) && retry >= 0 ? retry : undefined, failure.data);
				}
				throw new Error("Invalid Harmony response.");
			} catch (error) {
				reject(error instanceof HarmonyError ? error : mutation ? unknownOutcome("Invalid Harmony response.") : new Error("Invalid Harmony response."));
			}
		});
		child.stdin.end(payload + "\n");
	});
}
