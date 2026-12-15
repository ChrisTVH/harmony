import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Editor, getKeybindings, truncateToWidth } from "@earendil-works/pi-tui";
import { interact } from "../interaction/lifecycle.ts";
import { extractMemoryDraft, MAX_MEMORY_DRAFT_BYTES, reviewCapture } from "./capture.ts";
import type { MemoryClient } from "./client.ts";

const TITLE = "Memory draft (local; no model)";
const submitted = new WeakSet<object>();
const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";

/** Bound a paste before passing any of it to the Pi editor. */
export function boundedDraftPaste(text: string, existingBytes: number): string | undefined {
	const available = MAX_MEMORY_DRAFT_BYTES - existingBytes;
	if (Buffer.byteLength(text) > available) return undefined;
	const normalized = text.replace(/\r\n?/gu, "\n").replace(/\t/gu, "    ");
	if (Buffer.byteLength(normalized) > available || /[\x00-\x08\x0b-\x1f\x7f-\x9f]/u.test(normalized)) return undefined;
	return normalized;
}

async function readDraft(ctx: ExtensionContext, signal: AbortSignal): Promise<string | undefined> {
	let opened = false;
	const result = await ctx.ui.custom<string | undefined>((tui, theme, _keys, done) => {
		opened = true;
		const accent = (value: string) => theme.fg("accent", value);
		const muted = (value: string) => theme.fg("muted", value);
		const cancel = () => done(undefined);
		let droppingPaste = false;
		let pasteRejected = false;
		const editor = new class extends Editor {
			handleInput(data: string): void {
				// Pi's terminal delivers a complete bracketed paste as one event.
				// Never forward a partial frame to the general editor's paste buffer.
				if (droppingPaste) {
					droppingPaste = !data.includes(PASTE_END);
					return;
				}
				if (data.startsWith(PASTE_START)) {
					droppingPaste = !data.includes(PASTE_END);
					const paste = data.endsWith(PASTE_END) ?
						boundedDraftPaste(data.slice(PASTE_START.length, -PASTE_END.length), Buffer.byteLength(this.getText())) : undefined;
					pasteRejected = paste === undefined;
					if (paste !== undefined) this.insertTextAtCursor(paste);
					tui.requestRender();
					return;
				}
				const keys = getKeybindings();
				if (keys.matches(data, "tui.select.cancel")) { cancel(); return; }
				if (keys.matches(data, "tui.input.submit")) {
					// Do not trim: indentation distinguishes drafts from quoted/code examples.
					done(this.getText());
					return;
				}
				super.handleInput(data);
			}
			render(width: number): string[] {
				return [
					truncateToWidth(accent(TITLE), width),
					truncateToWidth(muted("Paste your own statements. Enter reviews · Shift+Enter adds a line · Esc cancels"), width),
					...(pasteRejected ? [truncateToWidth(theme.fg("warning", "Paste rejected: limit 16 KiB; plain text only."), width)] : []),
					...super.render(width),
				];
			}
			dispose(): void {
				signal.removeEventListener("abort", cancel);
				this.setText("");
			}
		}(tui, {
			borderColor: muted,
			selectList: { selectedPrefix: accent, selectedText: accent, description: muted, scrollInfo: muted, noMatch: muted },
		});
		editor.disableSubmit = true;
		signal.addEventListener("abort", cancel, { once: true });
		if (signal.aborted) queueMicrotask(cancel);
		return editor;
	}, { blocked: { kind: "question", message: TITLE } });
	// RPC has no custom component; its trusted operator host can provide the value directly.
	if (!opened && !signal.aborted) return ctx.ui.input(TITLE, "Paste your own stated preferences", { signal });
	return result;
}

export async function reviewLocalMemoryDraft(ctx: ExtensionContext, client: MemoryClient, scopeIsCurrent: () => boolean): Promise<void> {
	const manager = ctx.sessionManager;
	const session = manager.getSessionId();
	const leaf = manager.getLeafId();
	const cwd = ctx.cwd;
	const current = () => scopeIsCurrent() && !ctx.signal?.aborted && ctx.sessionManager === manager &&
		ctx.cwd === cwd && manager.getSessionId() === session && manager.getLeafId() === leaf;
	if (!current()) return;
	if (submitted.has(manager)) {
		ctx.ui.notify("A Memory draft is already being reviewed in this session.", "info");
		return;
	}
	submitted.add(manager);
	try {
		const draft = await interact(ctx, ctx.signal, async signal => {
			const text = await readDraft(ctx, signal);
			if (typeof text !== "string" || !current()) return;
			if (Buffer.byteLength(text) > MAX_MEMORY_DRAFT_BYTES) {
				ctx.ui.notify("Memory draft exceeds 16 KiB; nothing was saved.", "warning");
				return;
			}
			// The editor's raw text never reaches the review, provider, or broker.
			return extractMemoryDraft(text);
		});
		if (draft && current()) await reviewCapture(ctx, client, draft, current, "draft");
	} finally {
		submitted.delete(manager);
	}
}
