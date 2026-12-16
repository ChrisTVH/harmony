import { spawn } from "node:child_process";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { AgentDenials } from "../agents/definitions/permission-fields.ts";
import type { DelegationWorkspace } from "../agents/delegation/workspace.ts";
import { HarmonyError, MutationOutcomeUnknown } from "../transport/request.ts";

export type Family = "notepad" | "todo" | "plan" | "search";
type PrivateTool = Family | "cleanup";
export interface Call { action: string; [name: string]: unknown }
export interface DelegatedKnowledge {
	agent: string;
	limits: { profile?: string; deny: AgentDenials };
	read: readonly string[];
	write: readonly string[];
}
export interface Launch { binary: string; home: string; root: string; rules: string; actor?: string; startupArchive?: boolean; delegation?: DelegatedKnowledge }
const LIMIT = 1_250_000;
const Failure = Type.Object({ code: Type.String(), message: Type.String(), data: Type.Optional(Type.Unknown()) });

export function projectRequest(launch: Launch, scope: DelegationWorkspace, tool: PrivateTool,
	params: Call, signal?: AbortSignal, approval?: string): Promise<unknown> {
	signal?.throwIfAborted();
	const mutation = ["create", "edit", "revise", "approve", "apply", "startup_archive", "restore", "close", "reject", "supersede"].includes(params.action);
	const payload = JSON.stringify({ tool, params });
	if (Buffer.byteLength(payload) > LIMIT) throw new Error("Project Knowledge request exceeds its local size limit.");
	const active = mutation ? undefined : AbortSignal.any([AbortSignal.timeout(5000), ...(signal ? [signal] : [])]);
	return new Promise((resolve, reject) => {
		const child = spawn(launch.binary, ["--operator-knowledge"], {
			cwd: scope.cwd, env: {
				HOME: launch.home, PATH: "/usr/bin:/bin",
				HARMONY_READ_ROOT: launch.root, HARMONY_KNOWLEDGE_SCOPE: JSON.stringify(scope),
				HARMONY_PERMISSION_RULES: launch.rules,
				HARMONY_PRIMARY_AGENT: launch.actor,
				HARMONY_KNOWLEDGE_APPROVAL: approval,
				HARMONY_KNOWLEDGE_STARTUP_ARCHIVE: launch.startupArchive ? "1" : undefined,
				HARMONY_KNOWLEDGE_DELEGATION: launch.delegation ? JSON.stringify(launch.delegation) : undefined,
			},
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
