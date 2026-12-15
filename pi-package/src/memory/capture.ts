import { createHash } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { reviewChoice } from "../interaction/review.ts";
import { type CapturedPreference, type MemoryClient, type ReviewedPreference, type Slot, slot, supported } from "./client.ts";

export const MAX_MEMORY_DRAFT_BYTES = 16_384;
// Match complete first-person statements after an explicit remember request.
const Natural: ReadonlyMap<string, CapturedPreference> = new Map([
	["i prefer brief responses", { slot: "detail", value: "brief" }],
	["i prefer balanced responses", { slot: "detail", value: "balanced" }],
	["i prefer detailed responses", { slot: "detail", value: "detailed" }],
	["i prefer responses in spanish", { slot: "language", value: "es" }],
	["i prefer responses in english", { slot: "language", value: "en" }],
	["prefiero respuestas breves", { slot: "detail", value: "brief" }],
	["prefiero respuestas equilibradas", { slot: "detail", value: "balanced" }],
	["prefiero respuestas detalladas", { slot: "detail", value: "detailed" }],
	["prefiero respuestas en español", { slot: "language", value: "es" }],
	["prefiero respuestas en inglés", { slot: "language", value: "en" }],
	["i prefer targeted tests", { slot: "test-scope", value: "targeted-tests" }],
	["i prefer the full test suite", { slot: "test-scope", value: "full-suite" }],
	["prefiero pruebas dirigidas", { slot: "test-scope", value: "targeted-tests" }],
	["prefiero la suite completa de pruebas", { slot: "test-scope", value: "full-suite" }],
	["i prefer blocking findings first", { slot: "review-order", value: "blocking-first" }],
	["i prefer file-by-file reviews", { slot: "review-order", value: "file-by-file" }],
	["prefiero ver primero los hallazgos bloqueantes", { slot: "review-order", value: "blocking-first" }],
	["prefiero revisiones archivo por archivo", { slot: "review-order", value: "file-by-file" }],
	["i prefer local documentation first", { slot: "reference-order", value: "local-first" }],
	["i prefer official documentation first", { slot: "reference-order", value: "official-first" }],
	["prefiero consultar primero la documentación local", { slot: "reference-order", value: "local-first" }],
	["prefiero consultar primero la documentación oficial", { slot: "reference-order", value: "official-first" }],
]);

interface Extraction { preferences: CapturedPreference[]; omitted: boolean }

export function extractMemoryRequest(text: string): Extraction {
	return extract(text, false);
}

export function extractMemoryDraft(text: string): Extraction {
	return extract(text, true);
}

function extract(text: string, draft: boolean): Extraction {
	const candidates = new Map<Slot, string | null>();
	let omitted = false;
	if (Buffer.byteLength(text) > MAX_MEMORY_DRAFT_BYTES) return { preferences: [], omitted };
	let fence: { marker: string; length: number } | undefined;
	for (const line of text.split(/\r?\n/u)) {
		const delimiter = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line);
		if (delimiter?.[1]) {
			const marker = delimiter[1][0] ?? "";
			const length = delimiter[1].length;
			if (!fence) fence = { marker, length };
			else if (fence.marker === marker && length >= fence.length && !delimiter[2]?.trim()) fence = undefined;
			continue;
		}
		if (fence || !line.trim() || /^[ \t>]/u.test(line)) continue;
		if (!draft && !/^(?:recuerda|remember)(?:[: ]|$)/iu.test(line)) continue;
		let candidate: CapturedPreference | undefined;
		if (line.length <= 120 && !/[\x00-\x1f\x7f]/u.test(line)) {
			const normalized = line.trimEnd().normalize("NFC").toLowerCase();
			const pattern = /^(?:recuerda|remember): +([a-z-]+) *= *([a-z-]+)[.]?$/u.exec(normalized);
			const key = pattern?.[1];
			const value = pattern?.[2];
			if (key && value && slot(key) && supported(key, value)) candidate = { slot: key, value };
			else {
				const statement = /^(?:recuerda(?: que |: +)|remember(?: that |: +))(.+?)\.?$/u.exec(normalized)?.[1];
				candidate = statement ? Natural.get(statement) :
					draft ? Natural.get(normalized.replace(/[.]$/u, "")) : undefined;
			}
		}
		if (!candidate) { omitted = true; continue; }
		const previous = candidates.get(candidate.slot);
		if (previous !== undefined && previous !== candidate.value) {
			candidates.set(candidate.slot, null);
			omitted = true;
		} else candidates.set(candidate.slot, candidate.value);
	}
	return { preferences: [...candidates].flatMap(([slot, value]) => value === null ? [] : [{ slot, value }]), omitted };
}

interface Prepared extends Extraction { hash: string; session: string; cwd: string }
interface Active extends Extraction { session: string; cwd: string; completed: boolean }
const stamp = (text: string) => createHash("sha256").update(text).digest("hex");

export function registerMemoryCapture(
	pi: ExtensionAPI,
	client: MemoryClient,
	eligible: (ctx: ExtensionContext, bind?: boolean) => boolean,
	failure: (ctx: ExtensionContext, error: unknown) => void,
): void {
	const prepared = new WeakMap<object, Prepared>();
	const active = new WeakMap<object, Active>();
	function clear(ctx: ExtensionContext) { prepared.delete(ctx.sessionManager); active.delete(ctx.sessionManager); }
	pi.on("session_start", (_event, ctx) => clear(ctx));
	pi.on("session_tree", (_event, ctx) => clear(ctx));
	pi.on("session_shutdown", (_event, ctx) => clear(ctx));
	pi.on("model_select", (_event, ctx) => clear(ctx));

	pi.on("input", (event, ctx) => {
		prepared.delete(ctx.sessionManager);
		// No source derived from tools, extensions, assistants, prompt imports, or another turn.
		if ((event.source !== "interactive" && event.source !== "rpc") || !ctx.hasUI ||
			event.streamingBehavior !== undefined || event.images?.length) return;
		const source = extractMemoryRequest(event.text);
		if (!source.preferences.length && !source.omitted) return;
		prepared.set(ctx.sessionManager, { ...source, session: ctx.sessionManager.getSessionId(), cwd: ctx.cwd, hash: stamp(event.text) });
	});
	pi.on("before_agent_start", (event, ctx) => {
		const pending = prepared.get(ctx.sessionManager);
		clear(ctx);
		if (!pending || event.messageType !== "user" || !eligible(ctx, true) || event.images?.length ||
			event.systemPromptOptions.forceSystemPrompt !== undefined ||
			pending.session !== ctx.sessionManager.getSessionId() || pending.cwd !== ctx.cwd ||
			Buffer.byteLength(event.prompt) > MAX_MEMORY_DRAFT_BYTES || stamp(event.prompt) !== pending.hash) return;
		active.set(ctx.sessionManager, { preferences: pending.preferences, omitted: pending.omitted,
			session: pending.session, cwd: pending.cwd, completed: false });
	});
	pi.on("agent_before_settle", ({ outcome }, ctx) => {
		const pending = active.get(ctx.sessionManager);
		if (pending) pending.completed = outcome === "completed";
	});
	pi.on("agent_settled", async ({ aborted }, ctx) => {
		const pending = active.get(ctx.sessionManager);
		clear(ctx);
		const manager = ctx.sessionManager;
		const leaf = manager.getLeafId();
		const current = () => pending && eligible(ctx) && ctx.sessionManager === manager &&
			pending.session === manager.getSessionId() && pending.cwd === ctx.cwd && leaf === manager.getLeafId();
		if (aborted || !pending?.completed || !current()) return;
		try { await reviewCapture(ctx, client, pending, () => Boolean(current()), "conversation"); }
		catch (error) { if (current()) failure(ctx, error); }
	});
}


export async function reviewCapture(ctx: ExtensionContext, client: MemoryClient,
	extraction: Extraction, current: () => boolean, source: "conversation" | "draft"): Promise<void> {
	if (!current()) return;
	if (extraction.omitted) ctx.ui.notify("Memory saves only supported, unambiguous preferences, not sensitive details or requests to hide risks.", "info");
	const proposed: ReviewedPreference[] = [];
	const lines: string[] = [];
	for (const preference of extraction.preferences) {
		const previous = await client.inspect(preference.slot, ctx.signal);
		if (!current()) return;
		if (previous?.value === preference.value) continue;
		proposed.push({ ...preference, expected: previous?.revision ?? null });
		lines.push(`[stated] ${preference.slot} = ${preference.value}`,
			`Previous: ${previous?.value ?? "(none)"}`);
	}
	if (!current()) return;
	if (!proposed.length) {
		if (source === "draft") ctx.ui.notify("No new supported preferences in this draft.", "info");
		return;
	}
	const local = source === "draft";
	const accepted = await reviewChoice(ctx, local ? "Save your stated preferences from this draft?" : "Remember these stated preferences?",
		[...lines, local ? "Confirm these are your own preferences. The draft itself is discarded." :
			"Only these values are saved locally in Memory."].join("\n"),
		local ? "Save my stated preferences" : "Save stated preferences", ctx.signal);
	if (accepted !== "once" || !current()) return;
	const saved = await client.capture(proposed, ctx.signal, source);
	if (current()) ctx.ui.notify(`Memory saved ${saved} stated ${saved === 1 ? "preference" : "preferences"}.`, "info");
}
