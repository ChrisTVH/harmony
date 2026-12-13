import { spawn } from "node:child_process";

const MAX_RESPONSE_BYTES = 64 * 1024;

interface RequestOptions {
	id?: string;
	params?: unknown;
	timeoutMs?: number;
}

export class HarmonyError extends Error {
	constructor(
		readonly id: string,
		readonly code: string,
		message: string,
		readonly retryAfterSeconds?: number,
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
		const payload = JSON.stringify({ id, version: 1, operation, params: options.params }) + "\n";
		const deadline = AbortSignal.timeout(options.timeoutMs ?? 5000);
		const child = spawn(process.env.HARMONY_BIN || "harmony", [], {
			cwd,
			signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
			killSignal: "SIGKILL",
			stdio: ["pipe", "pipe", "ignore"],
		});
		const chunks: Buffer[] = [];
		let bytes = 0;
		child.stdout.on("data", (chunk: Buffer) => {
			bytes += chunk.length;
			if (bytes > MAX_RESPONSE_BYTES) {
				reject(new Error("Harmony response exceeds 65536 bytes."));
				child.kill("SIGKILL");
				return;
			}
			chunks.push(chunk);
		});
		child.once("error", (error) => {
			if (deadline.aborted) reject(new Error("Harmony request timed out."));
			else if (signal?.aborted) reject(new DOMException("Harmony request cancelled.", "AbortError"));
			else reject(error);
		});
		// A child that exits before reading its request may close stdin. `close` reports the result.
		child.stdin.once("error", () => {});
		child.once("close", (code) => {
			if (code !== 0) {
				reject(new Error(`Harmony exited with code ${code}.`));
				return;
			}
			try {
				const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
				const line = text.endsWith("\n") ? text.slice(0, -1) : text;
				if (line.includes("\n")) throw new Error("Expected one JSONL response.");
				const response = JSON.parse(line);
				if (response?.id === id && response.status === "ok" && Object.hasOwn(response, "result")) {
					resolve(response.result);
					return;
				}
				const failure = response?.error;
				if (response?.id === id && response.status === "error" &&
					typeof failure?.code === "string" && typeof failure?.message === "string") {
					const retry = failure.data?.retry_after_seconds;
					throw new HarmonyError(id, failure.code, failure.message, Number.isSafeInteger(retry) && retry >= 0 ? retry : undefined);
				}
				throw new Error("Invalid Harmony response.");
			} catch (error) {
				reject(error instanceof HarmonyError ? error : new Error("Invalid Harmony response."));
			}
		});
		child.stdin.end(payload);
	});
}
