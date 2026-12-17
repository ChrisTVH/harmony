import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { test } from "bun:test";
import { Type } from "typebox";
import { checked } from "../../fixtures/pi.ts";
import { harmonyBin, piCli } from "../../fixtures/paths.ts";
import { parseRpcEvent } from "../../fixtures/rpc.ts";

const Request = Type.Object({ model: Type.String(), messages: Type.Array(Type.Unknown()),
	reasoning_effort: Type.Optional(Type.String()) });
const Content = Type.Object({ content: Type.String() });
const Ready = Type.Object({ status: Type.Literal("ready"), job_id: Type.String(), session_id: Type.String() });

async function reuseSavedSecondary(direct: boolean): Promise<void> {
	assert.ok(piCli);
	const sandbox = await mkdtemp(join(tmpdir(), "harmony-reusable-secondary-"));
	const home = join(sandbox, "home");
	const agents = join(home, ".pi", "harmony", "agents");
	const sessions = join(home, ".pi", "harmony", "sessions");
	const cwd = join(sandbox, "project");
	const secret = "DEDICATED-FIXTURE-TOKEN";
	const report = "PRIOR-WORKER-REPORT";
	const task = "FIRST-SAVED-TASK";
	const followUp = "Follow-up";
	const assignment = (text: string) => direct ? { prompt: text } : { task: text, files: ["note.txt"] };
	let phase = 0;
	let mode: "create" | "reuse" | "wrong-agent" | "foreign" | "wrong-destination" | "rotated-token" | "cancel-before-wait" | "changed-evidence" = "create";
	let id = "";
	let calls = 0;
	let approvals = 0;
	let scratchTurn = 0;
	const scratchPath = "/tmp/harmony/worker.txt";
	const scratchMarker = "PRIVATE-SCRATCH-FIXTURE-BYTES";
	let sawReview = false;
	let failure: unknown;
	const provider = createServer(async (req, res) => {
		try {
			const raw = Buffer.concat(await Array.fromAsync(req)).toString("utf8");
			const body = checked(Request, JSON.parse(raw));
			assert.doesNotMatch(raw, /DEDICATED-FIXTURE-TOKEN/u);
			if (req.url === "/worker/chat/completions") {
				assert.equal(req.headers.authorization, "Bearer " + secret);
				assert.equal(body.reasoning_effort, "max", "Saved assignment must retain the original high thinking level.");
				if (scratchTurn === 0) {
					assert.equal(calls++, approvals - 1);
					assert.doesNotMatch(raw, /PRIVATE-SCRATCH-FIXTURE-BYTES/u);
						if (direct) {
						assert.doesNotMatch(raw, /untrusted_previous_assignment|ORIGINAL-SNAPSHOT-BYTES|CHANGED-SNAPSHOT-BYTES/u);
						assert.deepEqual(body.messages.slice(1), mode === "create" ?
							[{ role: "user", content: task }] : [
								{ role: "user", content: task }, { role: "assistant", content: report },
								{ role: "user", content: followUp },
							]);
					}
					if (mode === "create") assert.doesNotMatch(raw, /untrusted_previous_assignment/u);
					else {
						assert.equal(mode, "reuse");
						assert.ok(sawReview);
						if (!direct) assert.match(raw, /untrusted_previous_assignment/u);
						assert.ok(raw.includes(task) && raw.includes(report));
					}
				}
				const tools = (JSON.parse(raw).tools as { function: { name: string } }[] | undefined);
				assert.ok(tools?.some(tool => tool.function.name === "scratch_files"));
				if (direct) assert.deepEqual(tools?.map(tool => tool.function.name), ["scratch_files"]);
				const call = (args: object) => ({ finish_reason: "tool_calls", message: { role: "assistant", content: null,
					tool_calls: [{ id: "scratch-" + scratchTurn, type: "function",
						function: { name: "scratch_files", arguments: JSON.stringify(args) } }] } });
				let choice: object;
				const prior = scratchTurn === 0 ? undefined : JSON.parse(checked(Content, body.messages.at(-1)).content);
				if (mode === "create" && scratchTurn === 0) {
					choice = call({ action: "write", path: scratchPath, text: scratchMarker });
				} else if (mode === "create" && scratchTurn === 1) {
					assert.equal(prior.written, scratchPath);
					choice = call({ action: "read", path: scratchPath });
				} else if (mode === "reuse" && scratchTurn === 0) {
					choice = call({ action: "read", path: scratchPath });
				} else {
					if (mode === "create") assert.equal(prior.text, scratchMarker);
					else {
						assert.equal(prior.status, "scratch_error");
						assert.doesNotMatch(raw, /PRIVATE-SCRATCH-FIXTURE-BYTES/u);
					}
					choice = { finish_reason: "stop", message: { role: "assistant", content: report } };
				}
				scratchTurn++;
				res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ model: body.model, choices: [choice] }));
				return;
			}
			assert.equal(req.url, "/primary/chat/completions");
			assert.equal(body.reasoning_effort, mode === "create" ? "max" : "low");
			assert.doesNotMatch(raw, /PRIVATE-SCRATCH-FIXTURE-BYTES/u);
			const previous = phase > 0 ? checked(Content, body.messages.at(-1)).content : "";
			let next: object | undefined;
			if (phase === 0) {
				assert.doesNotMatch(raw, /PRIOR-WORKER-REPORT/u);
				next = mode === "create" ?
					{ action: "start", agent: "worker", ...assignment(task), session_title: "Initial title" } :
					{ action: "start", agent: mode === "wrong-agent" ? "other" : "worker", ...assignment(followUp),
						session_id: id, ...(mode === "reuse" ? { session_title: "Updated title" } : {}) };
			} else if (phase === 1 && (mode === "create" || mode === "reuse" || mode === "cancel-before-wait")) {
				const ready = checked(Ready, JSON.parse(previous));
				if (id) assert.equal(ready.session_id, id);
				id = ready.session_id;
				next = { action: mode === "cancel-before-wait" ? "cancel" : "wait", job_id: ready.job_id };
			} else {
				assert.match(previous, mode === "create" || mode === "reuse" ? /PRIOR-WORKER-REPORT/u :
					mode === "cancel-before-wait" ? /cancelled/u : /operation refused/u);
			}
			phase++;
			const frame = (delta: object, finish_reason: string | null): string => "data: " + JSON.stringify({
				id: "fixture", object: "chat.completion.chunk", model: body.model, created: 1,
				choices: [{ index: 0, delta, finish_reason }],
			}) + "\n\n";
			res.writeHead(200, { "Content-Type": "text/event-stream" }).end((next ?
				frame({ role: "assistant", tool_calls: [{ index: 0, id: "call-" + mode + "-" + phase,
					type: "function", function: { name: "harmony_delegate", arguments: JSON.stringify(next) } }] }, null) +
				frame({}, "tool_calls") : frame({ role: "assistant", content: "Done." }, null) + frame({}, "stop")) + "data: [DONE]\n\n");
		} catch (error) { failure ??= error; res.writeHead(400).end(); }
	});
	try {
		await Promise.all([mkdir(agents, { recursive: true }), mkdir(sessions, { mode: 0o700, recursive: true }), mkdir(cwd)]);
		await writeFile(join(cwd, "note.txt"), "ORIGINAL-SNAPSHOT-BYTES");
		for (const agent of ["worker", "other"]) {
			await writeFile(join(agents, agent + ".md"), "---\nrole: secondary\nname: Worker\ndescription: Test secondary.\n" +
				(direct ? 'deny: [{"action":"patch.syntax","resource":"patch"}]\n' : "") + "---\nSummarize.");
		}
		await new Promise<void>(done => provider.listen(0, "127.0.0.1", done));
		const address = provider.address();
		assert.ok(address && typeof address === "object");
		const origin = "http://127.0.0.1:" + address.port;
		async function launch(selected: typeof mode, primary?: string): Promise<void> {
			assert.ok(piCli);
			mode = selected;
			phase = 0;
			scratchTurn = 0;
			const child = spawn(process.execPath, [piCli, "--mode", "rpc", "--no-extensions", "--no-builtin-tools", "--no-skills",
				"--no-context-files", "--no-prompt-templates", "--session-dir", sessions,
				...(primary ? ["--session", primary] : []), "-e", fileURLToPath(new URL("./wire-pi.ts", import.meta.url)),
				"--provider", "primary-fixture", "--model", "primary", "--thinking", selected === "create" ? "high" : "low"], {
				cwd, stdio: ["pipe", "pipe", "inherit"],
				env: {
					HOME: home, HARMONY_FIXTURE_SCRATCH_ROOT: join(home, "scratch"), PATH: process.env.PATH, TERM: "dumb", PI_OFFLINE: "1", HARMONY_BIN: harmonyBin,
					HARMONY_READ_ROOT: cwd, HARMONY_PRIMARY_FIXTURE_ORIGIN: origin + "/primary", HARMONY_FIXTURE_SAVED_EFFORT: "1",
					HARMONY_SECONDARY_ENABLED: "1", HARMONY_SECONDARY_MODEL: selected === "wrong-destination" ? "different" : "secondary",
					HARMONY_SECONDARY_ENDPOINT: origin + (selected === "wrong-destination" ? "/wrong-worker/chat/completions" : "/worker/chat/completions"), HARMONY_SECONDARY_TOKEN: selected === "rotated-token" ? "ROTATED-FIXTURE-TOKEN" : secret,
					HARMONY_SECONDARY_PROFILES: JSON.stringify(["worker", "other"].map(id => ({ id, files: ["note.txt"], question: true, ...(direct ? { live_read: true } : {}) }))),
					HARMONY_PERMISSION_RULES: '{"profile":"primary","profiles":{"primary":[{"action":"delegate","resource":"*","effect":"ask"},{"action":"read","resource":"note.txt","effect":"allow"},{"action":"patch.syntax","resource":"patch","effect":"allow"}]}}',
				},
			});
			const closed = once(child, "close");
			const watchdog = setTimeout(() => child.kill("SIGKILL"), 14_000);
			const lines = createInterface({ input: child.stdout });
			const send = (data: object): boolean => child.stdin.write(JSON.stringify(data) + "\n");
			const before = calls;
			let settled = false;
			try {
				send({ type: "get_state", id: "opened" });
				for await (const line of lines) {
					const event = parseRpcEvent(line);
					if (event?.type === "response" && event.id === "opened") {
						assert.equal(calls, before, "Reopening must not dispatch a worker call.");
						send({ type: "prompt", message: "Run the session fixture." });
					}
					if (event?.type === "agent_settled") { settled = true; break; }
					if (event?.type !== "extension_ui_request") continue;
					assert.equal(event.method, "select");
					const value = event.options?.at(-1);
					assert.ok(value === "Next page" || value === "Approve this delegation");
					if (selected === "reuse" && line.includes(report)) sawReview = true;
					if (value === "Approve this delegation" && selected !== "cancel-before-wait") approvals++;
					send({ type: "extension_ui_response", id: event.id, value });
				}
				if (failure) throw failure;
				assert.ok(settled);
				assert.equal(phase, selected === "create" || selected === "reuse" || selected === "cancel-before-wait" ? 3 : 2);
			} finally {
				clearTimeout(watchdog);
				lines.close(); child.stdin.end();
				const stop = setTimeout(() => child.kill("SIGKILL"), 1000);
				await closed;
				clearTimeout(stop);
			}
		}
		await launch("create");
		const file = (await readdir(sessions)).find(name => name.endsWith(".jsonl"));
		assert.ok(file && id);
		const primary = join(sessions, file);
		await launch("wrong-agent", primary);
		await launch("foreign");
		await launch("wrong-destination", primary);
		await launch("rotated-token", primary);
		if (!direct) {
			await writeFile(join(cwd, "note.txt"), "CHANGED-SNAPSHOT-BYTES");
			await launch("changed-evidence", primary);
			await writeFile(join(cwd, "note.txt"), "ORIGINAL-SNAPSHOT-BYTES");
		} else {
			// An unrelated project edit cannot invalidate a snapshot-free session.
			await writeFile(join(cwd, "note.txt"), "CHANGED-SNAPSHOT-BYTES");
		}
		await launch("cancel-before-wait", primary);
		assert.equal(calls, 1);
		assert.ok(!(await readdir(join(sessions, "secondary"))).includes(id + ".2.claim"));
		await launch("reuse", primary);
		assert.equal(calls, 2);
		assert.deepEqual(await readdir(join(home, "scratch")), []);
		assert.equal(approvals, 2);
		const stored = join(sessions, "secondary", id + ".2.json");
		const record = await readFile(stored, "utf8");
		assert.match(record, /Updated title/u);
		assert.doesNotMatch(record, /DEDICATED-FIXTURE-TOKEN|primary-fixture-credential|tool_calls|ORIGINAL-SNAPSHOT-BYTES|PRIVATE-SCRATCH-FIXTURE-BYTES/u);
		assert.equal((await stat(stored)).mode & 0o777, 0o600);
		const transcript = await readFile(primary, "utf8");
		assert.doesNotMatch(transcript, /PRIOR-WORKER-REPORT|DEDICATED-FIXTURE-TOKEN|PRIVATE-SCRATCH-FIXTURE-BYTES/u);
	} finally {
		provider.close();
		provider.closeAllConnections();
		await rm(sandbox, { recursive: true, force: true });
	}
}

test.skipIf(!piCli || process.platform !== "linux")("Pi reuses a saved secondary with a new approval after reopening",
	() => reuseSavedSecondary(false), 80_000);
test.skipIf(!piCli || process.platform !== "linux")("Pi reopens a snapshot-free secondary and sends a new direct prompt to its existing session",
	() => reuseSavedSecondary(true), 80_000);
