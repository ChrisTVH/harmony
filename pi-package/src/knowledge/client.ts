import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { AgentDenials } from "../agents/definitions/permission-fields.ts";
import type { DelegationWorkspace } from "../agents/delegation/workspace.ts";
import { HarmonyError, MutationOutcomeUnknown } from "../transport/request.ts";

export type Family = "notepad" | "todo" | "plan" | "search";
type PrivateTool = Family | "cleanup" | "evidence";
export interface Call { action: string; [name: string]: unknown }
export interface DelegatedKnowledge {
	agent: string;
	limits: { profile?: string; deny: AgentDenials };
	ancestor?: { profile?: string; deny: AgentDenials };
	branch_role?: "child" | "secondary";
	read: readonly string[];
	write: readonly string[];
	revisions?: readonly { resource: string; revision: string }[];
}
export interface Launch { binary: string; home: string; root: string; rules: string; actor?: string; startupArchive?: boolean; delegation?: DelegatedKnowledge }
const LIMIT = 1_250_000;
const Failure = Type.Object({ code: Type.String(), message: Type.String(), data: Type.Optional(Type.Unknown()) });

function launchEnvironment(launch: Launch, scope: DelegationWorkspace) {
	return {
		HOME: launch.home, PATH: "/usr/bin:/bin",
		HARMONY_READ_ROOT: launch.root, HARMONY_KNOWLEDGE_SCOPE: JSON.stringify(scope),
		HARMONY_PERMISSION_RULES: launch.rules,
		HARMONY_PRIMARY_AGENT: launch.actor,
		HARMONY_KNOWLEDGE_STARTUP_ARCHIVE: launch.startupArchive ? "1" : undefined,
		HARMONY_KNOWLEDGE_DELEGATION: launch.delegation ? JSON.stringify(launch.delegation) : undefined,
	};
}

function decodeReply(line: string): unknown {
	const reply: unknown = JSON.parse(line);
	if (!reply || typeof reply !== "object" || Array.isArray(reply) || Object.keys(reply).length !== 1) {
		throw new Error("Invalid Knowledge reply.");
	}
	if ("ok" in reply && reply.ok && typeof reply.ok === "object" && !Array.isArray(reply.ok)) return reply.ok;
	if ("error" in reply && Value.Check(Failure, reply.error)) {
		throw new HarmonyError("knowledge", reply.error.code, reply.error.message);
	}
	throw new Error("Invalid Knowledge reply.");
}

const StagedMaintenance = Type.Object({
	preview: Type.Unknown(),
	challenge: Type.String({ pattern: "^[a-f0-9]{64}(?![\\s\\S])" }),
}, { additionalProperties: false });

/** Keep one child and its confirmation channel private to the operator UI. */
export async function reviewedMaintenanceRequest(launch: Launch, scope: DelegationWorkspace, params: Call,
	signal: AbortSignal | undefined, confirm: (preview: unknown) => Promise<boolean>): Promise<unknown> {
	signal?.throwIfAborted();
	const request = JSON.stringify(params) + "\n";
	if (Buffer.byteLength(request) > 4096) throw new Error("Knowledge maintenance request is too large.");
	const child = spawn(launch.binary, ["--operator-knowledge-maintenance"], {
		cwd: scope.cwd, env: launchEnvironment(launch, scope), stdio: ["pipe", "pipe", "ignore"],
	});
	child.on("error", () => {});
	child.stdin.on("error", () => {});
	const closed = new Promise<number | null>(resolve => child.once("close", resolve));
	let bytes = 0, sent = false;
	const cancel = () => { if (!sent) child.kill("SIGKILL"); };
	child.stdout.on("data", (chunk: Buffer) => {
		bytes += chunk.length;
		if (bytes > LIMIT) child.kill("SIGKILL");
	});
	const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
	const cursor = lines[Symbol.asyncIterator]();
	const timeout = setTimeout(cancel, 5000);
	signal?.addEventListener("abort", cancel, { once: true });
	try {
		child.stdin.write(request);
		const first = await cursor.next();
		clearTimeout(timeout);
		if (first.done || bytes > LIMIT) throw new Error("Knowledge maintenance could not be prepared.");
		const review = decodeReply(first.value);
		if (!Value.Check(StagedMaintenance, review)) throw new Error("Invalid Knowledge maintenance review.");
		if (!await confirm(review.preview)) return undefined;
		signal?.throwIfAborted();
		sent = true;
		child.stdin.end(JSON.stringify({ confirm: review.challenge }) + "\n");
		const final = await cursor.next();
		if (final.done || await closed !== 0 || bytes > LIMIT) {
			throw new MutationOutcomeUnknown("Check the original project before retrying maintenance.");
		}
		try { return decodeReply(final.value); }
		catch (error) {
			if (error instanceof HarmonyError) throw error;
			throw new MutationOutcomeUnknown("Check the original project before retrying maintenance.");
		}
	} finally {
		clearTimeout(timeout);
		signal?.removeEventListener("abort", cancel);
		child.stdin.end();
		lines.close();
		if (!sent) child.kill("SIGKILL");
	}
}

export function projectRequest(launch: Launch, scope: DelegationWorkspace, tool: PrivateTool,
	params: Call, signal?: AbortSignal, approval?: string): Promise<unknown> {
	signal?.throwIfAborted();
	const mutation = ["create", "edit", "revise", "approve", "apply", "apply_archive_note", "apply_retire", "startup_archive", "restore", "close", "reject", "supersede"].includes(params.action);
	const payload = JSON.stringify({ tool, params });
	if (Buffer.byteLength(payload) > LIMIT) throw new Error("Project Knowledge request exceeds its local size limit.");
	// Pyramidal grants are revocable during their job. If a cancelled child was
	// already committing, the missing receipt is an unknown outcome, never a retry.
	const active = mutation ? (launch.delegation?.branch_role ? signal : undefined) :
		AbortSignal.any([AbortSignal.timeout(5000), ...(signal ? [signal] : [])]);
	return new Promise((resolve, reject) => {
		const child = spawn(launch.binary, ["--operator-knowledge"], {
			cwd: scope.cwd, env: { ...launchEnvironment(launch, scope), HARMONY_KNOWLEDGE_APPROVAL: approval },
			stdio: ["pipe", "pipe", "ignore"],
			...(active && { signal: active, killSignal: "SIGKILL" as const }),
		});
		const chunks: Buffer[] = [];
		let bytes = 0;
		const fail = () => reject(mutation ?
			new MutationOutcomeUnknown("Knowledge write outcome is unknown. Open the record before retrying.") :
			new Error("Project Knowledge could not be read."));
		child.once("error", fail);
		child.stdin.once("error", () => {});
		child.stdout.on("data", (chunk: Buffer) => {
			bytes += chunk.length;
			if (bytes <= LIMIT) chunks.push(chunk);
			else if (!mutation) child.kill("SIGKILL");
		});
		child.once("close", code => {
			if (code !== 0 || bytes > LIMIT) return fail();
			try {
				const reply: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
				if (!reply || typeof reply !== "object" || Array.isArray(reply) || Object.keys(reply).length !== 1) return fail();
				if ("ok" in reply && reply.ok && typeof reply.ok === "object" && !Array.isArray(reply.ok)) return resolve(reply.ok);
				if ("error" in reply && Value.Check(Failure, reply.error)) {
					return reject(new HarmonyError("knowledge", reply.error.code, reply.error.message));
				}
				return fail();
			} catch { return fail(); }
		});
		child.stdin.end(payload);
	});
}
