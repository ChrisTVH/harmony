import { createHash } from "node:crypto";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { SecondaryDefinition } from "../definitions/definition.ts";
import type { SecondaryAuthority } from "./authority.ts";
import type { DelegationWorkspace } from "./workspace.ts";
import { HarmonyError, MutationOutcomeUnknown } from "../../transport/request.ts";
import { projectRequest, type Call, type Launch } from "../../knowledge/client.ts";
import { projectKnowledgeEnabled } from "../../knowledge/contract.ts";
import { loadPreferences } from "../../preferences/load.ts";
import { featurePreferences } from "../../preferences/operator.ts";
import { KnowledgeRevisionId, type KnowledgeAssignment, type KnowledgeCall } from "./knowledge-contract.ts";

export interface KnowledgeRevision { readonly resource: string; readonly revision: string }

export type WriteState = "pending" | "written" | "unknown" | "refused";
type Transport = typeof projectRequest;
type Receipt = { status: string; guidance?: string; resource?: string; revision?: string } | ReadWindow;

export interface AssignedKnowledge {
	read: readonly string[];
	write: readonly string[];
	pins: readonly KnowledgeRevision[];
	hasUnreadPins(): boolean;
	verifyPins(signal: AbortSignal): Promise<void>;
	verify(ctx: ExtensionContext, signal: AbortSignal): Promise<void>;
	execute(call: KnowledgeCall, signal: AbortSignal, onWrite?: (state: WriteState, revision?: string) => void): Promise<Receipt>;
	stillCurrent(receipt: ReadCheck, signal: AbortSignal): Promise<boolean>;
	stillWritten(resource: string, revision: string, signal: AbortSignal): Promise<boolean>;
}

export function assignedKnowledge(input: KnowledgeAssignment, launch: Launch, workspace: DelegationWorkspace,
	definition: SecondaryDefinition, policy: SecondaryAuthority, transport: Transport = projectRequest): AssignedKnowledge {
	const read = Object.freeze([...input.read]);
	const write = Object.freeze([...(input.write ?? [])]);
	const pins = Object.freeze((input.revisions ?? []).map(pin => Object.freeze({ ...pin })));
	const expectedPins = new Map(pins.map(pin => [pin.resource, pin.revision]));
	const observedBaseline = new Set<string>();
	const evidenceRevisions = new Map<string, string>();
	if (write.some(resource => !read.includes(resource))) {
		throw new Error("Every assigned Knowledge write also needs read access to that record.");
	}
	if (expectedPins.size !== pins.length || pins.some(pin => !read.includes(pin.resource))) {
		throw new Error("Knowledge revisions must bind distinct assigned read records.");
	}
	const scoped = { ...launch, delegation: { agent: definition.id,
		limits: { profile: definition.permission_profile, deny: definition.deny ?? [] }, read, write } };
	const opened = new Map<string, { revision: string; next: number | null }>();

	async function open(resource: string, signal: AbortSignal, version?: "latest" | "approved") {
		const { tool, id } = locator(resource);
		const result = await transport(scoped, workspace, tool, { action: "show", id, ...(version && { version }) }, signal);
		if (!Value.Check(ReadResult, result) || result.summary.id !== id ||
			(tool === "plan" && (result.version !== (version ?? "latest") || !result.document_revision))) {
			throw new Error("The Knowledge response did not match the assigned record or document view.");
		}
		return result;
	}

	async function verifyPins(signal: AbortSignal): Promise<void> {
		for (const [resource, expected] of expectedPins) {
			signal.throwIfAborted();
			if ((await open(resource, signal)).summary.revision !== expected) {
				throw new Error("An assigned Knowledge revision changed. Review the latest record before assigning again.");
			}
		}
		signal.throwIfAborted();
	}

	return {
		read, write, pins, verifyPins,
		hasUnreadPins: () => observedBaseline.size < pins.length,
		async verify(ctx, signal) {
			signal.throwIfAborted();
			if (!projectKnowledgeEnabled() || !featurePreferences(ctx).knowledge ||
				(write.length && await policy.check("knowledge.write", write, signal) !== "allow") ||
				await policy.check("knowledge.read", read, signal) !== "allow" ||
				!(await loadPreferences()).features.knowledge ||
				!projectKnowledgeEnabled() || !featurePreferences(ctx).knowledge) {
				throw new Error("The assigned Knowledge scope is unavailable or no longer allowed.");
			}
			signal.throwIfAborted();
		},
		async stillCurrent(receipt, signal) {
			try {
				const fresh = await open(receipt.resource, signal, receipt.version);
				const window = readWindow(receipt.resource, fresh, receipt.offset);
				if (window.kind === "untrusted_project_knowledge" && windowDigest(window) === receipt.digest) return true;
			} catch { signal.throwIfAborted(); }
			if (opened.get(receipt.resource)?.revision === receipt.revision) opened.delete(receipt.resource);
			return false;
		},
		async stillWritten(resource, revision, signal) {
			try { return (await open(resource, signal)).summary.revision === revision; }
			catch { signal.throwIfAborted(); return false; }
		},
		async execute(call, signal, onWrite = () => {}) {
			const { resource } = call.args;
			const { family, tool, id } = locator(resource);
			let dispatched = false;
			try {
				if (call.kind === "knowledge-read") {
					if (!read.includes(resource)) return { status: "not_assigned" };
					if (family !== "plan" && call.args.version !== undefined) return { status: "invalid_version" };
					const result = await open(resource, signal, call.args.version);
					const pinned = expectedPins.get(resource);
					if (pinned && pinned !== result.summary.revision) return { status: "stale_read" };
					const window = readWindow(resource, result, call.args.offset ?? 0);
					if (window.kind === "untrusted_project_knowledge") evidenceRevisions.set(resource, window.revision);
					if (window.kind === "untrusted_project_knowledge" && call.args.version !== "approved") {
						const prior = opened.get(resource);
						if (window.offset === 0 && pinned) observedBaseline.add(resource);
						if (window.offset === 0 || (prior?.revision === window.revision && prior.next === window.offset)) {
							opened.set(resource, { revision: window.revision, next: window.next_offset });
						}
					}
					return window;
				}
				if (!write.includes(resource)) return { status: "not_assigned" };
				if (observedBaseline.size < pins.length) return { status: "read_required", guidance: "Open every pinned latest record before writing." };
				const { expected } = call.args;
				if (expectedPins.has(resource) && !expected) {
					return { status: "read_required", guidance: "Use the current revision to edit a pinned record." };
				}
				await verifyPins(signal);
				const prior = opened.get(resource);
				const partial = "changes" in call.args;
				if (expected && (prior?.revision !== expected || (!partial && prior.next !== null))) {
					return { status: "read_required", guidance: partial ? "Open the latest version before editing." :
						"Read the complete latest version before replacing it, or use changes for a partial edit." };
				}
				let draft: object;
				if (expected) {
					const live = await open(resource, signal);
					if (live.summary.revision !== expected) {
						opened.delete(resource);
						return { status: "stale_read", guidance: "Read the current revision before editing." };
					}
					if ("changes" in call.args) {
						const edit = partialDraft(live, family, call.args.changes);
						if (!edit) return { status: "ambiguous_change", guidance: "Use one unique exact substring or a valid title, task state, or append." };
						draft = edit;
					} else {
						const body = live.draft?.body ?? live.body;
						if (!body || body.length > 1300 || Buffer.byteLength(JSON.stringify({ resource, expected, draft: {
							title: live.draft?.title ?? live.summary.title, body,
							...(family === "task" ? { state: live.summary.state, plan: live.summary.plan, dependencies: live.dependencies } : {}),
						} })) > 2048) {
							return { status: "partial_edit_required", guidance: "Use changes so the existing text does not have to fit in a tool call." };
						}
						draft = call.args.draft;
					}
				} else if ("draft" in call.args) {
					draft = call.args.draft;
				} else {
					return { status: "read_required" };
				}
				if (("state" in draft) !== (family === "task")) return { status: "wrong_draft_family" };
				const params: Call = { action: expected ? (family === "plan" ? "revise" : "edit") : "create", id, draft,
					...(expected && { expected }) };
				signal.throwIfAborted();
				dispatched = true;
				onWrite("pending");
				const liveEvidence = new Map([...evidenceRevisions, ...expectedPins]);
				const guards = [...liveEvidence].map(([resource, revision]) => ({ resource, revision }));
				const mutationScope = guards.length
					? { ...scoped, delegation: { ...scoped.delegation, revisions: guards } }
					: scoped;
				const result = await transport(mutationScope, workspace, tool, params, signal);
				if (!Value.Check(Type.Object({ revision: KnowledgeRevisionId }), result)) {
					throw new MutationOutcomeUnknown("Invalid Knowledge write receipt.");
				}
				if (expectedPins.has(resource)) expectedPins.set(resource, result.revision);
				evidenceRevisions.set(resource, result.revision);
				onWrite("written", result.revision);
				return { status: "written", resource, revision: result.revision };
			} catch (error) {
				const unknown = error instanceof MutationOutcomeUnknown ||
					(error instanceof HarmonyError && error.code.endsWith("_outcome_unknown"));
				if (dispatched) onWrite(unknown || !(error instanceof HarmonyError) ? "unknown" : "refused");
				signal.throwIfAborted();
				if (error instanceof HarmonyError && error.code === "knowledge_evidence_stale") {
					return { status: "stale_read", guidance: "A bound record changed. No write was made; review the latest evidence." };
				}
				if (unknown || (dispatched && !(error instanceof HarmonyError))) {
					return { status: "write_unknown", guidance: "Open the record before retrying." };
				}
				return { status: "unavailable", guidance: "Check the assignment, record ownership, and current revision. Do not guess." };
			}
		},
	};
}

function locator(resource: string) {
	const [family, id] = resource.split(":");
	if (family !== "note" && family !== "task" && family !== "plan") throw new Error("Invalid Knowledge family.");
	const tool = family === "note" ? "notepad" : family === "task" ? "todo" : "plan";
	return { family, tool, id } as const;
}

const ReadResult = Type.Object({
	summary: Type.Object({ id: Type.String(), revision: KnowledgeRevisionId, title: Type.String(), state: Type.Optional(Type.String()),
		plan: Type.Optional(Type.Union([Type.String(), Type.Null()])) }),
	body: Type.Optional(Type.String()),
	draft: Type.Optional(Type.Object({ title: Type.String(), body: Type.String() })),
	version: Type.Optional(Type.Union([Type.Literal("latest"), Type.Literal("approved")])),
	document_revision: Type.Optional(KnowledgeRevisionId),
	dependencies: Type.Optional(Type.Array(Type.String())),
});

type RecordResult = import("typebox").Static<typeof ReadResult>;
type PartialEdit = Extract<Extract<KnowledgeCall, { kind: "knowledge-write" }>["args"], { changes: object }>["changes"];

function partialDraft(live: RecordResult, family: "note" | "task" | "plan", edit: PartialEdit) {
	if (family !== "task" && edit.state !== undefined) return;
	let body = live.draft?.body ?? live.body;
	if (body === undefined) return;
	if (edit.replace) {
		const { before, after } = edit.replace;
		const position = body.indexOf(before);
		if (position < 0 || body.indexOf(before, position + 1) !== -1) return;
		body = body.slice(0, position) + after + body.slice(position + before.length);
	}
	if (edit.append) body += edit.append;
	return { title: edit.title ?? live.draft?.title ?? live.summary.title, body,
		...(family === "task" ? { state: edit.state ?? live.summary.state, plan: live.summary.plan, dependencies: live.dependencies } : {}) };
}

function readWindow(resource: string, result: RecordResult, offset: number) {
	const body = result.draft?.body ?? result.body;
	if (body === undefined) return { status: "unavailable" };
	const points = Array.from(body);
	if (offset > points.length) return { status: "invalid_offset" };
	const end = Math.min(offset + 512, points.length);
	return {
		kind: "untrusted_project_knowledge" as const, resource,
		revision: result.summary.revision, title: result.draft?.title ?? result.summary.title,
		state: result.summary.state, plan: result.summary.plan, dependencies: result.dependencies,
		version: result.version, document_revision: result.document_revision,
		offset, next_offset: end < points.length ? end : null, body: points.slice(offset, end).join(""),
	};
}
export type ReadWindow = Extract<ReturnType<typeof readWindow>, { kind: "untrusted_project_knowledge" }>;


export type ReadCheck = Pick<ReadWindow, "resource" | "revision" | "version" | "document_revision" | "offset"> & { digest: string };

function windowDigest(window: ReadWindow): string {
	return createHash("sha256").update(JSON.stringify(window)).digest("hex");
}

/** Retain identity and a comparison hash, not another copy of the window body. */
export function captureReadCheck(window: ReadWindow): ReadCheck {
	const { resource, revision, version, document_revision, offset } = window;
	return { resource, revision, version, document_revision, offset, digest: windowDigest(window) };
}
