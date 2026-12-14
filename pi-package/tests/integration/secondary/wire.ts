import assert from "node:assert/strict";
import { test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import { checked } from "../../fixtures/pi.ts";
import { parseRpcEvent } from "../../fixtures/rpc.ts";
import { harmonyBin, piCli } from "../../fixtures/paths.ts";

const Content = Type.Object({ content: Type.String() });
const Job = Type.Object({ job_id: Type.String(), status: Type.String() });
const Request = Type.Object({
	model: Type.String(), messages: Type.Array(Type.Unknown()),
	parallel_tool_calls: Type.Optional(Type.Boolean()),
	tools: Type.Optional(Type.Array(Type.Object({ function: Type.Object({ name: Type.String() }) }))),
});

test.skipIf(!piCli || process.platform !== "linux")("Pi delegates read-only snapshots, waits for the operator and cancels without sending work", async () => {
	assert.ok(piCli);
	const dir = await mkdtemp(join(tmpdir(), "harmony-secondary-"));
	const cwd = join(dir, "project");
	const home = join(dir, "home");
	const agents = join(home, ".pi", "harmony", "agents");
	await Promise.all([mkdir(cwd), mkdir(agents, { recursive: true })]);
	await writeFile(join(agents, "reader.md"), "---\nrole: secondary\nname: Fixture reader\n---\nAnalyze snapshots only.");
	await writeFile(join(cwd, "note.txt"), "sealed fixture evidence");
	let modelTurn = 0;
	let workerTurn = 0;
	let operatorAnswered = false;
	let approvals = 0;
	let reviewedSnapshot = false;
	let failure: unknown;
	let activeJob: string | undefined;
	const provider = createServer(async (req, res) => {
		try {
			const raw = Buffer.concat(await Array.fromAsync(req)).toString("utf8");
			const body = checked(Request, JSON.parse(raw));
			if (req.url === "/worker/chat/completions") {
				assert.equal(req.headers.authorization, "Bearer secondary-fixture-credential");
				assert.equal(body.parallel_tool_calls, false);
				assert.doesNotMatch(raw, /primary-history-marker|primary-fixture-credential|secondary-fixture-credential/);
				assert.deepEqual(body.tools?.map(tool => tool.function.name), ["read_snapshot", "ask_operator"]);
				const turn = workerTurn++;
				const call = (id: string, name: string, args: object) => ({
					finish_reason: "tool_calls", message: { role: "assistant", content: null, tool_calls: [
						{ id, type: "function", function: { name, arguments: JSON.stringify(args) } },
					] },
				});
				let choice: object;
				if (turn === 0) {
					assert.equal(approvals, 1);
					assert.doesNotMatch(raw, /sealed fixture evidence/);
					choice = call("read-1", "read_snapshot", { index: 1 });
				} else if (turn === 1) {
					assert.match(raw, /sealed fixture evidence/);
					choice = call("question-1", "ask_operator", { question: "Which comparison should I use?" });
				} else {
					assert.equal(turn, 2);
					assert.ok(operatorAnswered);
					assert.match(raw, /operator-fixture-answer/);
					choice = { finish_reason: "stop", message: { role: "assistant", content: "Secondary result: checked." } };
				}
				res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ choices: [choice] }));
				return;
			}
			assert.equal(req.url, "/primary/chat/completions");
			assert.doesNotMatch(raw, /sealed fixture evidence/);
			assert.equal(req.headers.authorization, "Bearer primary-fixture-credential");
			assert.deepEqual(body.tools?.map(tool => tool.function.name), ["harmony_delegate"]);
			const turn = modelTurn++;
			const previous = turn === 0 ? "" : checked(Content, body.messages.at(-1)).content;
			let next: object | undefined;
			switch (turn) {
				case 0: next = { action: "start", task: "Review the selected note", files: ["note.txt"] }; break;
				case 1: activeJob = checked(Job, JSON.parse(previous)).job_id; next = { action: "wait", job_id: activeJob }; break;
				case 2: assert.equal(checked(Job, JSON.parse(previous)).status, "awaiting_operator");
					assert.equal(workerTurn, 2); assert.doesNotMatch(raw, /Which comparison/);
					next = { action: "resume", job_id: activeJob }; break;
				case 3: assert.equal(checked(Job, JSON.parse(previous)).status, "ready");
					next = { action: "wait", job_id: activeJob }; break;
				case 4: assert.match(previous, /Secondary result: checked/);
					next = { action: "start", task: "Acknowledge without running" }; break;
				case 5: assert.doesNotMatch(raw, /Secondary result: checked/);
					next = { action: "cancel", job_id: checked(Job, JSON.parse(previous)).job_id }; break;
				case 6: assert.equal(checked(Job, JSON.parse(previous)).status, "cancelled"); assert.equal(workerTurn, 3); break;
				default: assert.fail("Unexpected primary turn");
			}
			const frame = (delta: object, finish_reason: string | null): string =>
				"data: " + JSON.stringify({ id: "primary", object: "chat.completion.chunk", created: 1,
					model: body.model, choices: [{ index: 0, delta, finish_reason }] }) + "\n\n";
			res.writeHead(200, { "Content-Type": "text/event-stream" });
			res.end((next ? frame({ role: "assistant", tool_calls: [{
				index: 0, id: "delegation-" + turn, type: "function",
				function: { name: "harmony_delegate", arguments: JSON.stringify(next) },
			}] }, null) + frame({}, "tool_calls") : frame({ role: "assistant", content: "Verified" }, "stop")) + "data: [DONE]\n\n");
		} catch (error) { failure = error; res.writeHead(500).end(); }
	});
	try {
		await new Promise<void>(resolve => provider.listen(0, "127.0.0.1", resolve));
		const address = provider.address();
		assert.ok(address && typeof address === "object");
		const origin = "http://127.0.0.1:" + address.port;
		const child = spawn(process.execPath, [piCli, "--mode", "rpc", "--no-extensions", "--no-builtin-tools",
			"--no-skills", "--no-context-files", "--no-prompt-templates", "--no-session",
			"-e", fileURLToPath(new URL("./wire-pi.ts", import.meta.url)),
			"--provider", "primary-fixture", "--model", "primary"], {
			cwd, stdio: ["pipe", "pipe", "inherit"],
			env: {
				HOME: home, PATH: process.env.PATH, TERM: "dumb", PI_OFFLINE: "1",
				HARMONY_BIN: harmonyBin, HARMONY_READ_ROOT: cwd,
				HARMONY_PRIMARY_FIXTURE_ORIGIN: origin + "/primary",
				HARMONY_SECONDARY_ENABLED: "1", HARMONY_SECONDARY_AGENT: "reader", HARMONY_SECONDARY_MODEL: "secondary",
				HARMONY_SECONDARY_ENDPOINT: origin + "/worker/chat/completions", HARMONY_SECONDARY_TOKEN: "secondary-fixture-credential",
				HARMONY_PERMISSION_RULES: JSON.stringify({ profile: "primary", profiles: { primary: [
					{ action: "delegate", resource: "reader", effect: "ask" },
					{ action: "read", resource: "note.txt", effect: "allow" },
					{ action: "question", resource: "operator", effect: "ask" },
				] } }),
			},
		});
		const closed = once(child, "close");
		const timer = setTimeout(() => child.kill("SIGKILL"), 20_000);
		const lines = createInterface({ input: child.stdout });
		const send = (event: object): boolean => child.stdin.write(JSON.stringify(event) + "\n");
		try {
			send({ type: "prompt", id: "test", message: "primary-history-marker: run the offline fixture." });
			let done = false;
			for await (const line of lines) {
				const event = parseRpcEvent(line);
				if (!event) continue;
				if (event.type === "agent_settled") { done = true; break; }
				if (event.type !== "extension_ui_request" || !event.id) continue;
				if (event.method === "select") {
					const option = event.options?.at(-1);
					assert.ok(option === "Next page" || option === "Approve this delegation");
					if (line.includes("sealed fixture evidence")) {
						assert.equal(approvals, 0);
						assert.equal(workerTurn, 0);
						reviewedSnapshot = true;
					}
					if (option === "Approve this delegation") {
						if (approvals === 0) assert.ok(reviewedSnapshot);
						approvals++;
					}
					send({ type: "extension_ui_response", id: event.id, value: option });
				} else if (event.method === "input") {
					assert.equal(workerTurn, 2);
					operatorAnswered = true;
					send({ type: "extension_ui_response", id: event.id, value: "operator-fixture-answer" });
				}
			}
			if (failure) throw failure;
			assert.ok(done);
			assert.equal(modelTurn, 7);
			assert.equal(approvals, 2);
		} finally {
			clearTimeout(timer);
			lines.close();
			child.stdin.end();
			const stop = setTimeout(() => child.kill("SIGKILL"), 1000);
			await closed;
			clearTimeout(stop);
		}
	} finally {
		provider.close();
		provider.closeAllConnections();
		await rm(dir, { recursive: true, force: true });
	}
}, 30_000);
