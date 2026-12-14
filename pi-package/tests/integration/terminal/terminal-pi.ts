import assert from "node:assert/strict";
import { mkdirSync, renameSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import terminal from "../../../extensions/terminal.ts";

export default function (pi: ExtensionAPI) {
	const tools = new Map<string, ToolDefinition>();
	const cleanup: (() => Promise<void>)[] = [];
	terminal({
		registerTool(tool: ToolDefinition) {
			tools.set(tool.name, tool);
			pi.registerTool(tool);
		},
		on(event: string, callback: () => Promise<void>) {
			if (event === "session_shutdown") {
				cleanup.push(callback);
				pi.on("session_shutdown", callback);
			} else if (event === "session_tree") {
				cleanup.push(callback);
				pi.on("session_tree", callback);
			} else throw new Error("Unexpected terminal lifecycle hook.");
		},
	} as ExtensionAPI);
	pi.on("session_start", async (_event, ctx) => {
		try {
			if (process.env.HARMONY_TERMINAL_TRUSTED !== "1") {
				assert.equal(tools.size, 0);
				console.log("Base Pi → Harmony: terminal disabled by default");
				process.exit(0);
			}
			assert.deepEqual([...tools.keys()], ["harmony_exec_command", "harmony_write_stdin"]);
			let approve = false;
			let beforeAccept: (() => void) | undefined;
			const reviews: string[] = [];
			const operator = {
				...ctx, hasUI: true,
				ui: { ...ctx.ui, async select(title: string, options: string[]) {
					reviews.push(title);
					const choice = approve ? options.at(-1) : options[0];
					if (choice === "Allow exactly this action") beforeAccept?.();
					return choice;
				} },
			} as ExtensionContext;
			const exec = (params: object, context = operator) => tools.get("harmony_exec_command")!.execute("test", params, undefined, undefined, context);
			const input = (params: object) => tools.get("harmony_write_stdin")!.execute("input", params, undefined, undefined, operator);
			if (process.env.HARMONY_TEST_STALE_TERMINAL === "1") {
				await assert.rejects(exec({ command: "printf NOT_STARTED" }), /matching build/);
				assert.equal(reviews.length, 0);
				console.log("Base Pi → Harmony: old backend refused before showing an untimed review");
				process.exit(0);
			}
			await assert.rejects(exec({ command: "exit 1" }, { ...operator, hasUI: false }), /operator approval/);
			await assert.rejects(exec({ command: "exit 1" }), /declined/);
			await assert.rejects(input({ sessionId: "missing" }), /terminal_session_not_found/);
			approve = true;
			const sample = join(ctx.cwd, "terminal-approval-fixture");
			const old = sample + "-reviewed";
			mkdirSync(sample);
			try {
				beforeAccept = () => { renameSync(sample, old); mkdirSync(sample); };
				await assert.rejects(exec({ command: "printf ok > marker", workdir: "terminal-approval-fixture" }), /terminal_stale_review/);
				assert.equal(existsSync(join(sample, "marker")), false);
				assert.equal(existsSync(join(old, "marker")), false);
			} finally {
				beforeAccept = undefined;
				rmSync(sample, { recursive: true, force: true });
				rmSync(old, { recursive: true, force: true });
			}
			await exec({ command: "printf '%s' '\\u001b';\nprintf done" });
			const quotedReview = reviews.join("\n");
			assert.match(quotedReview, /Command \(quoted\): /);
			assert.match(quotedReview, /\\\\u001b/);
			assert.match(quotedReview, /;\\n/);
			assert.match(quotedReview, /Shell: \/bin\/bash/);
			const bash = await exec({ command: 'values=(one two); [[ ${values[1]} == two ]] && printf BASH_OK', waitMs: 300 });
			assert.equal((bash.details as { output: string }).output, "BASH_OK");
			const posix = await exec({ command: "printf SH_OK", shell: "sh", waitMs: 300 });
			assert.equal((posix.details as { output: string }).output, "SH_OK");
			assert.match(reviews.at(-1) ?? "", /Shell: \/bin\/sh|quoted/);
			const paging = await exec({ command: "printf '%020000d' 0", waitMs: 300 });
			const first = paging.details as { session_id: string; output: string; more_output: boolean };
			assert.equal(first.more_output, true);
			let length = first.output.length;
			let more: boolean = first.more_output;
			while (more) {
				const page = (await input({ sessionId: first.session_id, waitMs: 300 })).details as typeof first;
				length += page.output.length;
				more = page.more_output;
			}
			assert.equal(length, 20_000);
			async function settle(snapshot: unknown, desired: string) {
				let state = snapshot as { state: string; session_id: string };
				for (let i = 0; i < 12 && state.state !== desired; i++) {
					state = (await input({ sessionId: state.session_id, waitMs: 100 })).details as typeof state;
				}
				assert.equal(state.state, desired);
			}
			const timed = await exec({ command: "sleep 20", timeoutMs: 150, waitMs: 10 });
			await settle(timed.details, "timed_out");
			const cancellable = await exec({ command: "sleep 20", waitMs: 10 });
			const cancelled = await input({ sessionId: (cancellable.details as { session_id: string }).session_id, action: "cancel", waitMs: 100 });
			await settle(cancelled.details, "cancelled");

			const processResult = await exec({ command: "IFS= read -r line; printf 'received:%s' \"$line\"; exit 7", tty: true });
			const result = processResult.details as { session_id: string; state: string };
			assert.equal(result.state, "running");
			const reviewCount = reviews.length;
			await input({ sessionId: result.session_id, waitMs: 0 });
			assert.equal(reviews.length, reviewCount, "polling must not prompt");
			approve = false;
			await assert.rejects(input({ sessionId: result.session_id, chars: "blocked\n" }), /declined/);
			approve = true;
			const done = await input({ sessionId: result.session_id, chars: "from Pi\n", waitMs: 500 });
			assert.match(JSON.stringify(done.details), /received:from Pi/);
			assert.equal((done.details as { exit_code: number }).exit_code, 7);
			await assert.rejects(input({ sessionId: "wrong-session" }), /terminal_session_not_found/);
			const running = await exec({ command: "echo $$; sleep 30", waitMs: 200 });
			const pid = Number((running.details as { output: string }).output.trim());
			assert.ok(pid > 1);
			await cleanup[1]();
			assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
			await assert.rejects(input({ sessionId: (running.details as { session_id: string }).session_id }), /Pi branch/);
			assert.equal((await exec({ command: "printf NEW_BRANCH", waitMs: 300 })).details.output, "NEW_BRANCH");
			await cleanup[0]();
			console.log("Base Pi → Harmony: approval, PTY input, result and session cleanup OK");
			process.exit(0);
		} catch (error) {
			await Promise.all(cleanup.map(close => close()));
			console.error(error);
			process.exit(1);
		}
	});
}
