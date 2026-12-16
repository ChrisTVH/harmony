import assert from "node:assert/strict";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createServer } from "node:net";
import terminal from "../../../extensions/tools/terminal.ts";
import { terminalDelivery } from "../../../src/terminal/delivery.ts";
import { captureTool, checked, fixtureModel, terminalFixtureCall, registeredTool, terminalEvents, toolContext, type FixtureTool } from "../../fixtures/pi.ts";

const Result = Type.Object({ session_id: Type.String(), state: Type.String(), output: Type.String() });

function fixtureProcessExists(marker: string): boolean {
	return readdirSync("/proc").some(name => {
		if (!/^\d+$/.test(name)) return false;
		try {
			return readFileSync(`/proc/${name}/cmdline`, "utf8").split("\0")[0] === marker;
		} catch { return false; }
	});
}

async function until(check: () => boolean): Promise<void> {
	for (let i = 0; i < 100; ++i) {
		if (check()) return;
		await Bun.sleep(20);
	}
	assert.fail("Expected sandbox process state did not arrive");
}

export default function (pi: ExtensionAPI): void {
	const events = terminalEvents(pi);
	const tools = new Map<string, FixtureTool>();
	terminal({
		...events.api,
		registerTool(tool) {
			tools.set(tool.name, captureTool(tool));
			pi.registerTool(tool);
		},
	});
	pi.on("session_start", async (_event, base) => {
		const ctx = toolContext(base, { model: fixtureModel("terminal-fixture", ["text"]) });
		const server = createServer(socket => socket.destroy());
		try {
			await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
			const address = server.address();
			assert.ok(address && typeof address === "object");
			const note = join(ctx.cwd, "note.txt");
			writeFileSync(note, "reviewed copy");
			writeFileSync(join(ctx.cwd, ".env"), "synthetic secret");
			writeFileSync(join(ctx.cwd, "not-selected.txt"), "not selected");
			let approve = false;
			let beforeAccept: (() => void) | undefined;
			const reviews: string[] = [];
			const operator = { ...ctx, hasUI: true, ui: {
				...ctx.ui, async select(title: string, options: string[]) {
					reviews.push(title);
					const choice = approve ? options.at(-1) : undefined;
					if (choice === "Allow exactly this action") beforeAccept?.();
					return choice;
				},
			} };
			const exec = (params: object) => terminalFixtureCall(tools, "harmony_exec_command", "test", params, operator);
			const input = (params: object) => terminalFixtureCall(tools, "harmony_write_stdin", "test-input", params, operator);
			await assert.rejects(exec({ command: "printf denied" }), /permission_denied/);
			assert.equal(reviews.length, 0);
			await assert.rejects(exec({ command: "printf blocked" }), /declined/);
			approve = true;
			beforeAccept = () => writeFileSync(note, "changed after approval prompt");
			const result = await exec({ waitMs: 750, command: `
				test "$PWD" = /workspace &&
				test "$(cat note.txt)" = "reviewed copy" &&
				test ! -e .env && test ! -e not-selected.txt &&
				test ! -e /home && test ! -e /run/user &&
				test -z "$HARMONY_TEST_SECRET" && test -z "$SSH_AUTH_SOCK" &&
				! (echo blocked > note.txt) 2>/dev/null &&
				! (touch workspace-write-marker) 2>/dev/null &&
				! (echo ping >/dev/tcp/127.0.0.1/${address.port}) 2>/dev/null &&
				test "$TMPDIR" = /tmp/harmony &&
				mkdir "$TMPDIR/run" && printf disposable > "$TMPDIR/run/sentinel" &&
				printf sandbox-ok
			` });
			beforeAccept = undefined;
			assert.equal(checked(Result, result.details).output, "sandbox-ok", JSON.stringify(result.details));
			assert.ok(!existsSync(join(ctx.cwd, "workspace-write-marker")));
			assert.match(reviews.join("\n"), /Isolation: read-only copies/);
			assert.match(reviews.join("\n"), /Exposed file: "note.txt"/);
			assert.match(reviews.join("\n"), /Scratch: \/tmp\/harmony/);
			assert.match(reviews.join("\n"), /can fill up \(32 MiB total\)/);
			const full = await exec({
				command: 'test ! -e "$TMPDIR/run/sentinel" && ! (printf "%*s" 34603008 "" > "$TMPDIR/full") 2>/dev/null && printf quota',
				waitMs: 750,
			});
			assert.equal(checked(Result, full.details).output, "quota");
			const independent = await exec({ command: 'test ! -e "$TMPDIR/full" && printf private', waitMs: 500 });
			assert.equal(checked(Result, independent.details).output, "private");
			const pty = await exec({ command: 'read -r value; printf "isolated:%s" "$value"', tty: true });
			const reply = await input({ sessionId: checked(Result, pty.details).session_id, chars: "hello\n", waitMs: 500 });
			assert.match(checked(Result, reply.details).output, /isolated:hello/);
			const staged = await registeredTool(tools, "harmony_exec_command").execute("private-output",
				{ command: "printf 'recipient-only-fixture'", waitMs: 500 }, undefined, undefined, operator);
			assert.doesNotMatch(JSON.stringify(staged), /recipient-only-fixture/);
			const receipt = { role: "toolResult", toolName: "harmony_exec_command", toolCallId: "private-output", ...staged };
			const wrong = { ...ctx, model: fixtureModel("wrong-recipient", ["text"]) };
			assert.doesNotMatch(JSON.stringify(terminalDelivery.project([receipt], wrong)), /recipient-only-fixture/);
			assert.equal(terminalDelivery.project([receipt], operator), undefined);
			for (const method of ["cancel", "model", "tree", "shutdown"]) {
				const marker = `harmony-isolation-fixture-${process.pid}-${method}`;
				const child = await exec({
					command: `printf marker > "$TMPDIR/active"; setsid --fork bash -c 'exec -a "${marker}" sleep 30'; sleep 30`,
					waitMs: 100,
				});
				await until(() => fixtureProcessExists(marker));
				if (method === "cancel") {
					await input({ sessionId: checked(Result, child.details).session_id, action: "cancel", waitMs: 500 });
				} else if (method === "model") {
					await events.changeModel({ ...ctx, model: fixtureModel("changed-recipient", ["text"]) });
					await assert.rejects(input({ sessionId: checked(Result, child.details).session_id }), /cannot be resumed/);
				} else if (method === "tree") await events.tree(ctx);
				else await events.shutdown(ctx);
				await until(() => !fixtureProcessExists(marker));
			}
			console.log("Base Pi → Harmony: isolated snapshots, private tmp, PTY, and namespace cleanup OK");
			server.close();
			process.exit(0);
		} catch (error) {
			await events.shutdown(ctx);
			server.close();
			console.error(error);
			process.exit(1);
		}
	});
}
