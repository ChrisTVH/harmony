import assert from "node:assert/strict";
import { isAbsolute } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { CombinedAutocompleteProvider } from "@earendil-works/pi-tui";
import harmony from "../../../index.ts";
import { harmonyAutocomplete } from "../../../src/tui/editor/autocomplete.ts";

export default function (pi: ExtensionAPI): void {
	const names: string[] = [];
	let commandOptions: Parameters<ExtensionAPI["registerCommand"]>[1] | undefined;
	harmony({
		...pi,
		registerCommand(name, command) {
			names.push(name);
			if (name === "harmony") commandOptions = command;
			pi.registerCommand(name, command);
		},
	});

	pi.on("session_start", async (_event, ctx) => {
		try {
			assert.deepEqual(names, ["harmony"]);
			assert.ok(commandOptions?.getArgumentCompletions);
			const native = new CombinedAutocompleteProvider([
				{ name: "harmony", getArgumentCompletions: commandOptions.getArgumentCompletions },
			], ctx.cwd);
			const editor = harmonyAutocomplete(native);
			const options = { signal: new AbortController().signal, force: true };
			assert.ok(editor.shouldTriggerFileCompletion?.(["/harmony "], 0, 9));
			assert.equal(editor.shouldTriggerFileCompletion?.(["/model "], 0, 7), false);
			const groups = await editor.getSuggestions(["/harmony "], 0, 9, options);
			assert.ok(groups);
			const memory = process.platform === "linux" && isAbsolute(process.env.HARMONY_BIN ?? "") ? ["memory"] : [];
			const sessions = process.platform === "linux" ? ["sessions"] : [];
			assert.deepEqual(groups.items.map(item => item.label), ["goal", "permissions", "preferences", ...sessions, "plan", ...memory]);
			if (memory.length) {
				const values = "/harmony memory set language=";
				const matches = await editor.getSuggestions([values], 0, values.length, options);
				assert.ok(matches?.items.some(item => item.label === "language=es"));
			}
			const line = "/harmony plan sh";
			const actions = await editor.getSuggestions([line], 0, line.length, options);
			assert.ok(actions?.items[0]);
			const applied = editor.applyCompletion([line], 0, line.length, actions.items[0], actions.prefix);
			assert.deepEqual(applied.lines, ["/harmony plan show"]);
			const multiline = ["A normal prompt", "/harmony goal attach "];
			assert.deepEqual(await editor.getSuggestions(multiline, 1, 21, options),
				await native.getSuggestions(multiline, 1, 21, options));
			assert.equal(await editor.getSuggestions(["/harmony ", "more text"], 0, 9, { ...options, force: false }), null);


			const notices: string[] = [];
			const operator: ExtensionCommandContext = {
				...ctx, hasUI: true, ui: { ...ctx.ui, notify(text) { notices.push(text); } },
				getSystemPromptOptions() { throw new Error("Unexpected prompt query."); },
				async waitForIdle() { throw new Error("Unexpected wait for model."); },
				async newSession() { throw new Error("Unexpected session replacement."); },
				async fork() { throw new Error("Unexpected fork."); },
				async navigateTree() { throw new Error("Unexpected branch change."); },
				async switchSession() { throw new Error("Unexpected session switch."); },
				async reload() { throw new Error("Unexpected reload."); },
			};
			await commandOptions.handler("plan show\nterminal stop 2", operator);
			assert.equal(notices.at(-1), "Use a single Harmony command, up to 256 characters.");
			await commandOptions.handler("plan show 2", operator);
			assert.equal(notices.at(-1), "Usage: /harmony plan show");
			await commandOptions.handler("plan show", operator);
			assert.equal(notices.at(-1), "No plan for this branch.");
			console.log("Base Pi → Harmony: single operator command and editor completion");
			process.exit(0);
		} catch (error) {
			console.error(error);
			process.exit(1);
		}
	});
}
