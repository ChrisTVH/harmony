import assert from "node:assert/strict";
import { test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { grantStore } from "../../../src/permissions/store.ts";
import { harmonyBin, piCli } from "../../fixtures/paths.ts";

test.skipIf(!piCli)("Pi remembers exact reviewed scopes across launches and revocation restores the prompt", async () => {
	const home = await mkdtemp(join(tmpdir(), "harmony-standing-wire-"));
	const root = join(home, "workspace");
	await mkdir(root);
	await mkdir(join(root, "pages"));
	await writeFile(join(root, "pages", "only-entry"), "not returned");
	await writeFile(join(root, "note.txt"), "approved line\n");
	const operations = [
		{ name: "harmony_read", arguments: { path: "note.txt", limit: 1 }, result: "approved line" },
		{ name: "harmony_ls", arguments: { path: "pages", limit: 1 }, result: "only-entry" },
		{ name: "harmony_ask_question", arguments: { question: "Choose a color.", options: ["Blue", "Red"] }, result: "Blue" },
	];
	let index = 0;
	let failure: unknown;
	let activeOperation = operations[0]!;
	const server = createServer(async (req, res) => {
		try {
			const body = JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString("utf8"));
			const frame = (delta: object, reason: string | null) => `data: ${JSON.stringify({
				id: "fixture", object: "chat.completion.chunk", created: 1, model: body.model,
				choices: [{ index: 0, delta, finish_reason: reason }],
			})}\n\n`;
			const op = activeOperation;
			const call = { index: 0, id: "standing-call", type: "function",
				function: { name: op.name, arguments: JSON.stringify(op.arguments) } };
			const count = index++;
			if (count === 1) assert.ok(JSON.stringify(body.messages.at(-1)).includes(op.result));
			assert.ok(count < 2);
			res.writeHead(200, { "Content-Type": "text/event-stream" });
			res.end((count === 0
				? frame({ role: "assistant", tool_calls: [call] }, null) + frame({}, "tool_calls")
				: frame({ role: "assistant", content: "Verified" }, null) + frame({}, "stop")) + "data: [DONE]\n\n");
		} catch (error) { failure = error; res.writeHead(500).end(); }
	});
	await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
	const { port } = server.address() as { port: number };
	const fixture = fileURLToPath(new URL("./delivery-wire-pi.ts", import.meta.url));
	const rules = [
		{ action: "read", resource: "note.txt", effect: "ask" },
		{ action: "read", resource: "pages*", effect: "allow" },
		{ action: "discover", resource: "pages", effect: "ask" },
		{ action: "discover", resource: "pages/*", effect: "allow" },
		{ action: "question", resource: "operator", effect: "ask" },
	];
	async function launch(expectApproval: boolean, save = false, revoke = false, noSave = false, provider = "harmony-one") {
		index = 0;
		const child = spawn(process.execPath, [piCli!, "--mode", "rpc", "--no-extensions", "--no-builtin-tools", "--no-mcp",
			"--no-skills", "--no-context-files", "--no-prompt-templates", "--no-session", "-e", fixture,
			"--provider", provider, "--model", "vision"], {
			cwd: root, stdio: ["pipe", "pipe", "inherit"], env: {
				HOME: home, PATH: process.env.PATH, TERM: "dumb", PI_OFFLINE: "1",
				HARMONY_BIN: harmonyBin, HARMONY_FIXTURE_ORIGIN: `http://127.0.0.1:${port}`,
				HARMONY_FIXTURE_QUESTIONS: "1", HARMONY_ORCHESTRATION_ENABLED: "1",
				HARMONY_PERMISSION_RULES: JSON.stringify({ profile: "primary", profiles: { primary: rules },
					...(noSave ? { no_save: ["question", "read", "discover"].map(
						action => ({ action, resource: "*", effect: "deny" }),
					) } : {}),
				}),
			},
		});
		const closed = once(child, "close");
		const timer = setTimeout(() => child.kill("SIGKILL"), 15_000);
		const lines = createInterface({ input: child.stdout });
		const send = (event: object) => child.stdin.write(JSON.stringify(event) + "\n");
		let approvals = 0;
		let done = false;
		try {
			send({ type: "prompt", id: "operator", message: revoke ? "/harmony-permissions" : "Run the fixture." });
			for await (const line of lines) {
				let event;
				try { event = JSON.parse(line); } catch { continue; }
				if ((revoke && event.type === "response" && event.id === "operator") || (!revoke && event.type === "agent_settled")) {
					if (revoke) assert.ok(event.success);
					done = true;
					break;
				}
				if (event.type !== "extension_ui_request" || !["select", "confirm"].includes(event.method)) continue;
				const reply = (value: object) => send({ type: "extension_ui_response", id: event.id, ...value });
				if (event.method === "confirm") {
					assert.ok(noSave);
					approvals++;
					reply({ confirmed: true });
				} else if (event.options.includes("Next page")) reply({ value: "Next page" });
				else if (revoke) {
					const value = event.options.includes("Revoke") ? "Revoke" :
						event.options.find((x: string) => /^\d+\. read\.text/u.test(x));
					assert.ok(value);
					reply({ value });
				} else if (event.options.includes("Blue")) reply({ value: "Blue" });
				else {
					approvals++;
					const value = save ? "Always allow this exact scope" : event.options.find((x: string) => x.endsWith("once"));
					assert.ok(event.options.includes(value));
					if (noSave) assert.ok(!event.options.includes("Always allow this exact scope"));
					reply({ value });
				}
			}
			if (failure) throw failure;
			assert.ok(done);
			assert.equal(approvals, Number(expectApproval));
			assert.equal(index, revoke ? 0 : 2);
		} finally {
			clearTimeout(timer);
			lines.close();
			child.stdin.end();
			const stop = setTimeout(() => child.kill("SIGKILL"), 1000);
			await closed;
			clearTimeout(stop);
		}
	}
	try {
		for (const operation of operations) {
			activeOperation = operation;
			await launch(true, true);
			await launch(false);
			await launch(true, false, false, true);
		}
		assert.equal(grantStore(home).list().length, 3);
		activeOperation = operations[0]!;
		await launch(true, false, false, false, "harmony-two");
		await launch(false, false, true);
		assert.equal(grantStore(home).list().length, 2);
		await launch(true);
	} finally {
		server.close();
		server.closeAllConnections();
		await rm(home, { recursive: true, force: true });
	}
}, 120_000);
