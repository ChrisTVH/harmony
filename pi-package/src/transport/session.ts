import { spawn, type ChildProcessByStdio } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { HarmonyError } from "./request.ts";

const LIMIT = 64 * 1024;
type Child = ChildProcessByStdio<Writable, Readable, null>;
type Pending = {
	id: string;
	timer: ReturnType<typeof setTimeout>;
	removeAbort?: () => void;
	resolve: (result: unknown) => void;
	reject: (error: unknown) => void;
};

/** One stream for this Pi extension instance. It is never restarted implicitly. */
export class JsonlSessionClient {
	private child?: Child;
	private pending?: Pending;
	private fragments: Buffer[] = [];
	private size = 0;
	private counter = 0;
	private closed = false;
	private tail: Promise<unknown> = Promise.resolve();
	private exit?: Promise<void>;

	constructor(private readonly cwd: string, private readonly envOverrides: NodeJS.ProcessEnv = {}, private readonly label = "Harmony", private readonly abortInFlight = false, private readonly timeoutMs = 5000) {}

	request(operation: string, params: unknown, signal?: AbortSignal): Promise<unknown> {
		const result = this.tail.then(() => this.exchange(operation, params, signal));
		this.tail = result.catch(() => {});
		return result;
	}

	private exchange(operation: string, params: unknown, signal?: AbortSignal): Promise<unknown> {
		if (this.closed) throw new Error(`${this.label} connection closed.`);
		if (signal?.aborted) throw new DOMException(`${this.label} request cancelled before sending.`, "AbortError");
		const id = `session-${++this.counter}`;
		const frame = JSON.stringify({ id, version: 1, operation, params,
			require_policy: process.env.HARMONY_PERMISSION_RULES === undefined ? undefined : true });
		if (Buffer.byteLength(frame) > LIMIT) throw new HarmonyError(id, "limit_exceeded", `${this.label} request exceeds 65536 bytes.`);
		const child = this.child ?? this.start();
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => this.fail(`${this.label} response timed out.`), this.timeoutMs);
			const onAbort = this.abortInFlight && signal ? () => {
				this.fail(`${this.label} request cancelled.`);
				child.kill("SIGKILL");
			} : undefined;
			this.pending = { id, timer, resolve, reject, ...(onAbort && { removeAbort: () => signal!.removeEventListener("abort", onAbort) }) };
			if (onAbort) signal!.addEventListener("abort", onAbort, { once: true });
			child.stdin.write(frame + "\n", error => {
				if (error) this.fail("Could not send the JSONL request.");
			});
		});
	}

	private start(): Child {
		const child = spawn(process.env.HARMONY_BIN || "harmony", [], {
			cwd: this.cwd,
			env: { ...process.env, ...this.envOverrides },
			stdio: ["pipe", "pipe", "ignore"],
		});
		this.child = child;
		this.exit = new Promise(resolve => child.once("close", () => {
			this.fail(`${this.label} backend exited.`);
			resolve();
		}));
		child.once("error", () => this.fail("Could not start the Harmony backend."));
		child.stdin.on("error", () => this.fail(`${this.label} input stream closed.`));
		child.stdout.on("data", (chunk: Buffer) => this.receive(chunk));
		return child;
	}

	private receive(chunk: Buffer) {
		if (this.closed) return;
		const lf = chunk.indexOf(10);
		const part = lf === -1 ? chunk : chunk.subarray(0, lf);
		this.size += part.length;
		if (this.size > LIMIT || (lf !== -1 && lf !== chunk.length - 1)) {
			this.fail("Invalid Harmony response frame.");
			return;
		}
		this.fragments.push(part);
		if (lf === -1) return;
		const pending = this.pending;
		try {
			const response = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(this.fragments)));
			if (!pending || response?.id !== pending.id) throw new Error("Unexpected response ID.");
			if (response.status === "ok" && Object.hasOwn(response, "result")) {
				pending.resolve(response.result);
			} else if (response.status === "error" && typeof response.error?.code === "string" && typeof response.error?.message === "string") {
				pending.reject(new HarmonyError(pending.id, response.error.code, response.error.message, undefined, response.error.data));
			} else {
				throw new Error("Unexpected response shape.");
			}
			clearTimeout(pending.timer);
			pending.removeAbort?.();
			this.pending = undefined;
			this.fragments = [];
			this.size = 0;
		} catch {
			this.fail("Invalid Harmony response.");
		}
	}

	private fail(reason: string) {
		this.closed = true;
		if (this.pending) {
			clearTimeout(this.pending.timer);
			this.pending.removeAbort?.();
			this.pending.reject(new Error(`${reason} Request outcome is unknown; check before retrying.`));
			this.pending = undefined;
		}
		this.fragments = [];
		this.size = 0;
		// EOF lets the backend cancel and reap its process groups. Do not kill it.
		this.child?.stdin.end();
	}

	async close(force = false) {
		this.fail(`${this.label} session closed.`);
		if (force) this.child?.kill("SIGKILL");
		await this.exit;
	}
}
