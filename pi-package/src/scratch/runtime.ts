import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { physicalDestination, restrictedDelivery, sameDestination } from "../interaction/delivery.ts";
import { FILE_BYTES, ScratchStore } from "./store.ts";
import { safeScratchDiagnostic, sanitizeScratchError, SCRATCH_TOOL, ScratchError } from "./errors.ts";

const MAX_AREAS = 8;
const Path = Type.String({ minLength: 1, maxLength: 240 });
const closed = { additionalProperties: false };
const Parameters = Type.Object({
	action: Type.Union([Type.Literal("list"), Type.Literal("read"), Type.Literal("write"), Type.Literal("remove")]),
	path: Type.Optional(Path), text: Type.Optional(Type.String({ maxLength: FILE_BYTES })),
}, closed);

interface Area { id: string; cwd: string; store: ScratchStore }

export type SelectScratch = (ctx: ExtensionContext, paths: readonly string[]) =>
	Promise<{ items: { path: string; text: string }[]; assertCurrent(): void }>;

export interface ScratchAccess {
	select: SelectScratch;
	reserveOutput(ctx: ExtensionContext, path: string): Promise<{
		assertCurrent(): void;
		save(text: string, assertTerminal: () => void): Promise<void>;
	}>;
}

export function registerScratch(pi: ExtensionAPI, backingRoot?: string): ScratchAccess {
	type Manager = ExtensionContext["sessionManager"];
	const areas = new Map<Manager, Area>();
	const outbound = new WeakMap<Manager, (ctx: ExtensionContext) => boolean>();
	const areaFor = async (ctx: ExtensionContext): Promise<Area> => {
		const owner = ctx.sessionManager;
		const id = owner.getSessionId();
		const existing = areas.get(owner);
		if (existing && existing.id === id && existing.cwd === ctx.cwd) return existing;
		if (!existing && areas.size >= MAX_AREAS) throw new ScratchError("slots");
		const area = { id, cwd: ctx.cwd, store: new ScratchStore(backingRoot) };
		areas.set(owner, area);
		await existing?.store.close();
		return area;
	};
	const delivery = restrictedDelivery("harmonyScratch", "[Harmony: scratch tool output not retained.]",
		message => message.role === "toolResult" && message.toolName === SCRATCH_TOOL, message => !safeScratchDiagnostic(message));
	pi.on("tool_result", event => sanitizeScratchError(event));
	const clear = async (ctx: ExtensionContext): Promise<void> => {
		const area = areas.get(ctx.sessionManager);
		areas.delete(ctx.sessionManager);
		delivery.clear(ctx);
		await area?.store.close();
	};
	pi.on("session_start", (_event, ctx) => clear(ctx));
	pi.on("session_shutdown", (_event, ctx) => clear(ctx));
	pi.on("session_tree", (_event, ctx) => clear(ctx));
	pi.on("model_select", (_event, ctx) => clear(ctx));
	pi.on("agent_end", (_event, ctx) => { delivery.clear(ctx); });
	pi.on("cache_warming_decision", (_event, ctx) => {
		if (delivery.used(ctx) || ctx.sessionManager.getEntries().some(
			entry => entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === SCRATCH_TOOL,
		)) return { action: "stop" as const };
	});
	pi.on("before_provider_request", (_event, ctx) => {
		const check = outbound.get(ctx.sessionManager);
		if (!check || check(ctx)) return;
		try { ctx.abort(); } catch { /* Reject the payload even if the session is closing. */ }
		return {};
	});
	pi.on("context", async ({ messages }, ctx) => {
		outbound.delete(ctx.sessionManager);
		const projected = await delivery.projectChecked(messages, ctx);
		if (projected) return { messages: projected };
	});

	pi.registerTool({
		name: SCRATCH_TOOL,
		label: "Temporary files",
		exposure: "direct",
		executionMode: "sequential",
		description: "Write, read, list or remove small temporary text files under the virtual /tmp/harmony/ path. " +
			"No approval is needed. The virtual paths are private to the active Pi session and are not mounted into Terminal. " +
			"Remove unused files when the temporary filesystem runs low on space. Never include secrets: Pi may retain tool arguments in the conversation.",
		parameters: Parameters,
		async execute(callId, params, signal, _update, ctx) {
			signal?.throwIfAborted();
			ctx.signal?.throwIfAborted();
			if (!Value.Check(Parameters, params) || (params.action === "list") !== (params.path === undefined) ||
				(params.action === "write") !== (params.text !== undefined)) throw new ScratchError("invalid");
			const recipient = physicalDestination(ctx.model);
			if (!recipient) throw new ScratchError("destination");
			const owner = ctx.sessionManager;
			const id = owner.getSessionId();
			const area = await areaFor(ctx);
			const { store, cwd } = area;
			const allowed = (current: ExtensionContext): boolean => current.sessionManager === owner &&
				owner.getSessionId() === id && current.cwd === cwd && areas.get(owner) === area &&
				!signal?.aborted && !current.signal?.aborted && sameDestination(current.model, recipient);
			const assertCurrent = (): void => {
				if (!allowed(ctx)) throw new ScratchError("scope");
			};
			assertCurrent();
			const { action, path, text } = params;
			let result;
			if (action === "list") result = { items: await store.list(), ...await store.capacity() };
			else if (path !== undefined && action === "read") result = { kind: "untrusted_scratch_text", path, text: await store.read(path) };
			else if (path !== undefined && action === "write" && text !== undefined) {
				await store.write(path, text, assertCurrent);
				result = { written: path, ...await store.capacity() };
			} else if (path !== undefined && action === "remove") result = { removed: await store.remove(path, assertCurrent), ...await store.capacity() };
			else throw new ScratchError("invalid");

			assertCurrent();
			return delivery.stageChecked(ctx, SCRATCH_TOOL, callId, recipient, [{ type: "text", text: JSON.stringify(result) }],
				async () => assertCurrent(), undefined, () => {
					const fence = delivery.fence(ctx);
					outbound.set(owner, destination => fence() && allowed(destination));
				});
		},
	});

	function bound(ctx: ExtensionContext, area: Area, destination: NonNullable<ReturnType<typeof physicalDestination>>) {
		const owner = ctx.sessionManager;
		return () => {
			if (owner.getSessionId() !== area.id || ctx.cwd !== area.cwd || areas.get(owner) !== area ||
				ctx.signal?.aborted || !sameDestination(ctx.model, destination)) {
				throw new Error("The scratch area for this Terminal request changed.");
			}
		};
	}

	return {
		async select(ctx, paths) {
			const area = areas.get(ctx.sessionManager);
			const destination = physicalDestination(ctx.model);
			if (!area || !destination) throw new Error("No current scratch area for this Terminal request.");
			const current = bound(ctx, area, destination);
			current();
			const captured = await area.store.snapshot(paths);
			current();
			return { items: captured.items, assertCurrent: () => {
				current();
				captured.assertCurrent();
			} };
		},
		async reserveOutput(ctx, path) {
			const destination = physicalDestination(ctx.model);
			if (!destination) throw new ScratchError("destination");
			const area = await areaFor(ctx);
			const current = bound(ctx, area, destination);
			const assertCurrent = () => {
				current();
				area.store.assertAvailable(path);
			};
			assertCurrent();
			// Check the backing store before running the command, not only after capture.
			await area.store.capacity();
			assertCurrent();
			return {
				assertCurrent,
				save: (text, assertTerminal) => area.store.write(path, text, () => {
					assertTerminal();
					assertCurrent();
				}),
			};
		},
	};
}
