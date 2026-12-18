import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { matchesKey, truncateToWidth } from "@earendil-works/pi-tui";
import type { ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { CommandRoute } from "../commands/router.ts";
import { archiveReviewedSession, deleteReviewedSession, findRemovableSession, listRemovableSessions, SESSION_ID_INPUT, SessionAuxiliaryCleanupError, sessionRemovalEligible, suggestSessionIds, type RemovableSession } from "./session-delete.ts";
import { withExclusiveRetention, SessionWritersBusy } from "./retention/lock.ts";
import { createRestoreSuggestions, findRestoreCandidateById, restoreSession } from "./retention/restore.ts";
import { sessionMetrics } from "./metrics.ts";
import { createChildBrowser } from "./children/browser.ts";
import { confirmYesNo } from "../tui/components/confirm-yes-no.ts";
import { sessionAutocomplete } from "../tui/editor/session-autocomplete.ts";
import { addAutocomplete, notifyOperator, selectOption } from "../tui/host/operator.ts";

const MANAGE = "/harmony sessions manage";
const MUTATIONS = { delete: "delete", archive: "archive", restore: "restore-id" } as const;
type SessionMutation = keyof typeof MUTATIONS;
const CANCEL = "Cancel";
const OLDER = "Older sessions…";

function safeLabel(value: string): string {
	return truncateToWidth(value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").trim(), 64);
}

export function createSessionDashboard(home = homedir()) {
	const root = join(home, ".pi", "harmony", "sessions");
	let generation = 0;
	let running = false;
	const browse = createChildBrowser(home);
	const children = async (ctx: ExtensionCommandContext, fromManage = false) => {
		if (running && !fromManage) return;
		const token = generation;
		return browse(ctx, () => generation === token);
	};

	function onSessionStart(ctx: ExtensionContext): void {
		++generation;
		if (ctx.mode !== "tui") return;
		const archived = createRestoreSuggestions(home);
		const suggest = async (prefix: string, restore: boolean): Promise<string[]> => {
			const token = generation;
			const owner = ctx.sessionManager;
			const file = owner.getSessionFile();
			if (running || !ctx.isIdle() || !file || owner.getSessionDir() !== root || dirname(file) !== root) return [];
			const active = { id: owner.getSessionId(), filename: basename(file) };
			const cwd = owner.getCwd();
			const ids = await (restore ? archived(cwd, prefix, active) : suggestSessionIds(home, cwd, prefix, active));
			return token === generation && ctx.sessionManager === owner && owner.getSessionFile() === file &&
				owner.getSessionId() === active.id && owner.getCwd() === cwd && ctx.isIdle() && !running ? ids : [];
		};
		addAutocomplete(ctx.ui, base => sessionAutocomplete(base, prefix => suggest(prefix, false),
			() => ctx.sessionManager.getSessionId(), prefix => suggest(prefix, true)));
		// Pi resolves its exact /session command before dispatching extension
		// commands. Rewrite only interactive submission of these exact aliases.
		ctx.ui.onTerminalInput(data => {
			if (!matchesKey(data, "enter") || running || !ctx.isIdle()) return;
			const input = ctx.ui.getEditorText();
			if (/[\r\n]/u.test(input)) return;
			const [command, action, id, ...extra] = input.trim().split(/\s+/u);
			if (command !== "/session" || extra.length) return;
			if (!action && !/[ \t]$/u.test(input)) ctx.ui.setEditorText(MANAGE);
			else if (action === "stats" && !id) ctx.ui.setEditorText("/session");
			else if (action === "children" && !id) ctx.ui.setEditorText("/harmony sessions children");
			else if ((action === "delete" || action === "archive" || action === "restore") && id && SESSION_ID_INPUT.test(id)) {
				ctx.ui.setEditorText("/harmony sessions " + MUTATIONS[action] + " " + id);
			}
		});
	}

	function onInput(text: string, source: string, ctx: ExtensionContext) {
		if (ctx.mode !== "tui" || source === "extension" || !/^\s*\/session(?:[ \t]|$)/u.test(text)) return;
		notifyOperator(ctx.ui, "Usage: /session, /session stats, /session children, or /session {delete|archive|restore} <ID>.", "info");
		return { action: "handled" as const };
	}

	async function run(ctx: ExtensionCommandContext, requestedId?: string, mutation: SessionMutation = "delete"): Promise<void> {
		if (ctx.mode !== "tui" || running || !ctx.isIdle()) return;
		running = true;
		const owner = ctx.sessionManager;
		const id = owner.getSessionId();
		const file = owner.getSessionFile();
		const cwd = owner.getCwd();
		const token = generation;
		const current = () => token === generation && ctx.isIdle() &&
			owner.getSessionId() === id && owner.getSessionFile() === file && !ctx.signal?.aborted;
		try {
			const manage = !!file && owner.getSessionDir() === root && dirname(file) === root;
			const name = owner.getSessionName();
			if (requestedId === undefined) {
				const stats = sessionMetrics(owner);
				const context = ctx.getContextUsage();
				const summary = [
					"Session · Current" + (name ? " · " + safeLabel(name) : ""),
					`Messages: ${stats.messages} · User: ${stats.user} · Assistant: ${stats.assistant}`,
					`Tools: ${stats.toolCalls} calls / ${stats.toolResults} results`,
					`Tokens: ${stats.input.toLocaleString()} input / ${stats.output.toLocaleString()} output`,
					`Cache: ${stats.cached.toLocaleString()} read / ${stats.written.toLocaleString()} written`,
					`Estimated cost: $${stats.cost.toFixed(3)}`,
					...(context ? [`Context: ${context.percent === null ? "unknown" : context.percent.toFixed(1) + "%"} / ${context.contextWindow.toLocaleString()}`] : []),
					...(!manage ? ["Deletion requires a saved session in Harmony’s default directory."] : []),
				].join("\n");
				const action = await selectOption(ctx.ui, summary, [
					"Close", ...(file ? ["Child sessions…"] : []), ...(manage ? ["Delete a session…"] : []),
				]);
				if (!current()) return;
				if (action === "Child sessions…") { await children(ctx, true); return; }
				if (action !== "Delete a session…") return;
			}
			if (!file || !manage) {
				if (requestedId !== undefined) notifyOperator(ctx.ui, "Session changes require a saved session in Harmony’s default directory.", "warning");
				return;
			}

			const active = { id, filename: basename(file) };
			if (mutation === "restore" && requestedId) {
				const archive = await withExclusiveRetention(home, () => findRestoreCandidateById(home, requestedId));
				if (!current()) return;
				if (!archive) {
					notifyOperator(ctx.ui, "No unique Harmony archive has that ID.", "warning");
					return;
				}
				if (!await confirmYesNo(ctx.ui, "Restore this session?", [
					{ label: "ID", value: requestedId },
					{ label: "", value: "Restore into this project. Existing sessions are not replaced." },
				], ctx.signal) || !current()) return;
				const result = await withExclusiveRetention(home, () => restoreSession(home, archive, active, current, cwd));
				if (!current()) return;
				const message = {
					restored: "Session restored. Open it from Pi’s session picker.",
					conflict: "Restore refused: a conflicting session or archive exists.",
					changed: "Restore stopped because the archive or current session changed.",
					invalid: "Restore refused: the archive is invalid, too large, or belongs to another project.",
					"restore-unconfirmed": "Restore could not be verified. The archive was kept.",
					"archive-unconfirmed": "Session restored, but archive removal could not be confirmed.",
				}[result];
				notifyOperator(ctx.ui, message, result === "restored" ? "info" : "warning");
				return;
			}
			let cursor: string | undefined;
			let reviewed: RemovableSession | undefined;
			if (requestedId !== undefined) {
				reviewed = await withExclusiveRetention(home, () => findRemovableSession(home, cwd, requestedId));
				if (!reviewed && current()) notifyOperator(ctx.ui, "No removable unarchived session has that ID in this project.", "warning");
			}
			while (requestedId === undefined) {
				const page = await withExclusiveRetention(home, () => listRemovableSessions(home, cwd, active, cursor));
				if (!current()) return;
				if (!page.entries.length) {
					notifyOperator(ctx.ui, "No removable sessions were found in this project.", "info");
					return;
				}
				const options = page.entries.map((entry, index) => {
					const timestamp = new Date(entry.modified).toISOString().slice(0, 16).replace("T", " ");
					const activeLabel = entry.name === active.filename ? "Current · " : "";
					return `${index + 1}. ${activeLabel}${safeLabel(entry.title ?? (entry.name === active.filename ? name : undefined) ?? entry.id.slice(-12))} · ${timestamp} UTC`;
				});
				const item = await selectOption(ctx.ui, "Delete a saved session in this project", [CANCEL, ...options, ...(page.next ? [OLDER] : [])]);
				if (!item || item === CANCEL || !current()) return;
				if (item === OLDER && page.next) { cursor = page.next; continue; }
				reviewed = page.entries[options.indexOf(item)];
				break;
			}
			if (!reviewed || !current()) return;
			const selected = reviewed;
			const deletingCurrent = selected.name === active.filename && selected.id === id;
			if (!await withExclusiveRetention(home, () => sessionRemovalEligible(home, cwd, selected))) {
				notifyOperator(ctx.ui, "Session kept. It may be linked, in use, or changed since it was listed.", "warning");
				return;
			}
			if (!current()) return;
			const archiving = mutation === "archive";
			const confirmed = await confirmYesNo(ctx.ui, archiving ? "Archive this session?" : "Permanently delete this session?", [
				{ label: "Session", value: selected.title ?? selected.id },
				{ label: "ID", value: selected.id },
				{ label: "Kind", value: deletingCurrent ? "Current session" : "Saved session" },
				{ label: "", value: [
					deletingCurrent ? "A fresh session opens first." : "",
					archiving ? "The transcript moves to a verified gzip archive." : "Only this transcript will be permanently deleted.",
				].filter(Boolean).join(" ") },
			], ctx.signal);
			if (!confirmed || !current()) return;

			const remove = async (target: ExtensionContext, stillCurrent: () => boolean): Promise<void> => {
				try {
					const activePath = target.sessionManager.getSessionFile();
					const nextId = target.sessionManager.getSessionId();
					if (!activePath || target.sessionManager.getSessionDir() !== root || dirname(activePath) !== root ||
						target.sessionManager.getCwd() !== cwd || !stillCurrent() ||
						activePath === join(root, selected.name) || nextId === selected.id) {
						notifyOperator(target.ui, "Session kept: the active session could not be verified.", "warning");
						return;
					}
					const removed = await withExclusiveRetention(home, () =>
						(archiving ? archiveReviewedSession : deleteReviewedSession)(home, cwd, selected,
							{ id: nextId, filename: basename(activePath) }, stillCurrent));
					notifyOperator(target.ui, removed
						? (deletingCurrent ? "New session started. " : "") + (archiving ? "Session archived." : "Session deleted.")
						: "Session kept because it changed or is protected.", removed ? "info" : "warning");
				} catch (error) {
					if (error instanceof SessionAuxiliaryCleanupError) {
						notifyOperator(target.ui, "Session deleted, but its Code Mode state could not be removed.", "warning");
					} else reportFailure(target, error);
				}
			};
			if (!deletingCurrent) {
				await remove(ctx, current);
				return;
			}
			const result = await ctx.newSession({ withSession: async replacement => {
				const replacementOwner = replacement.sessionManager;
				const replacementId = replacementOwner.getSessionId();
				const replacementFile = replacementOwner.getSessionFile();
				const replacementToken = generation;
				await remove(replacement, () => generation === replacementToken && replacement.isIdle() &&
					replacementOwner.getSessionId() === replacementId && replacementOwner.getSessionFile() === replacementFile &&
					!replacement.signal?.aborted);
			} });
			if (result.cancelled && current()) notifyOperator(ctx.ui, "New session cancelled. The current transcript was kept.", "info");
		} catch (error) {
			if (current()) reportFailure(ctx, error);
		} finally { running = false; }
	}

	function reportFailure(ctx: ExtensionContext, error: unknown): void {
		notifyOperator(ctx.ui, error instanceof SessionWritersBusy
			? "Close other Harmony Pi windows before changing a session."
			: "The session change could not be verified. Check the session list before trying again.", "warning");
	}

	const routes: CommandRoute[] = [
		{ group: "sessions", action: "manage", description: "View current metrics and manage saved sessions.", run },
		{ group: "sessions", action: "children", description: "Browse verified child session history without running a model.", run: ctx => children(ctx) },
		...([
			["delete", "Review deletion of an unarchived session by ID."],
			["archive", "Archive a saved session by ID."],
			["restore", "Restore an archived session by ID."],
		] as const).map(([mutation, description]): CommandRoute => ({
			group: "sessions", action: MUTATIONS[mutation], description,
			argument: { usage: "<ID>", required: true, valid: value => SESSION_ID_INPUT.test(value) },
			run: (ctx, id) => run(ctx, id, mutation),
		})),
	];
	return { routes, onSessionStart, onInput, onSessionShutdown: () => { ++generation; } };
}
