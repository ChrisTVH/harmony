import assert from "node:assert/strict";
import { test } from "bun:test";
import { Database } from "bun:sqlite";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { harmonyBin, piCli } from "../../fixtures/paths.ts";
import { parseRpcEvent } from "../../fixtures/rpc.ts";
import { decodeResponse, encodeRequest } from "../../../src/transport/frame.ts";

const fixture = fileURLToPath(new URL("./wire-pi.ts", import.meta.url));
const sentinel = "woodlandpear";
const names = ["harmony_notepad", "harmony_todo", "harmony_plan", "harmony_knowledge_search"];
function env(home: string, cwd: string): NodeJS.ProcessEnv {
	const permissions = [
		{ action: "knowledge.read", resource: "*", effect: "allow" },
		{ action: "knowledge.write", resource: "*", effect: "allow" },
		{ action: "knowledge.approve", resource: "plan:*", effect: "allow" },
		{ action: "plan.read", resource: "branch", effect: "allow" },
		{ action: "plan.write", resource: "branch", effect: "allow" },
	];
	return { HOME: home, PATH: process.env.PATH, TERM: "dumb", PI_OFFLINE: "1",
		HARMONY_BIN: harmonyBin, HARMONY_READ_ROOT: cwd, HARMONY_ORCHESTRATION_ENABLED: "1",
		HARMONY_PROJECT_KNOWLEDGE: "1", HARMONY_CODEMODE: "0",
		HARMONY_PERMISSION_RULES: JSON.stringify({ profile: "test", profiles: { test: permissions } }),
	};
}

async function backend(environment: NodeJS.ProcessEnv, cwd: string, flags: string[], text: string) {
	const child = Bun.spawn([harmonyBin, ...flags], { cwd, env: environment, stdin: new Blob([text]), stdout: "pipe" });
	const [code, result] = await Promise.all([child.exited, new Response(child.stdout).text()]);
	assert.equal(code, 0);
	return result.trim();
}
async function scope(environment: NodeJS.ProcessEnv, cwd: string) {
	const raw = await backend(environment, cwd, [], encodeRequest("test", "permissions.delegation_scope", undefined, true, "Knowledge"));
	const decoded = decodeResponse(Buffer.from(raw), "test");
	assert.equal(decoded.status, "ok");
	return JSON.stringify(decoded.result);
}
async function privateCall(environment: NodeJS.ProcessEnv, cwd: string, tool: string, params: object) {
	return JSON.parse(await backend(environment, cwd, ["--operator-knowledge"], JSON.stringify({ tool, params })));
}

test("Knowledge is private, denies substituted projects and unreviewed approval", async () => {
	const dir = await mkdtemp(join(tmpdir(), "harmony-knowledge-backend-"));
	try {
		const home = join(dir, "home"), cwd = join(dir, "project");
		await Promise.all([mkdir(home), mkdir(cwd)]);
		const environment = env(home, cwd);
		const denied = await privateCall(environment, cwd, "notepad", { action: "list" });
		assert.equal(denied.error.code, "knowledge_denied");
		environment.HARMONY_KNOWLEDGE_SCOPE = await scope(environment, cwd);
		const plan = await privateCall(environment, cwd, "plan", { action: "create", id: "first",
			draft: { title: "First plan", body: "Implement within the verified project." } });
		const revision = plan.ok.revision;
		assert.match(revision, /^[a-f0-9]{32}$/);
		assert.ok((await privateCall(environment, cwd, "todo", { action: "create", id: "first-task",
			draft: { title: "Check it", body: "Verify the result.", state: "pending", plan: "first" } })).ok);
		const progress = await privateCall(environment, cwd, "plan", { action: "progress", id: "first" });
		assert.deepEqual(progress.ok, { pending: 1, in_progress: 0, completed: 0, cancelled: 0 });
		const taskWithForeignPath = await privateCall(environment, cwd, "todo", { action: "show", id: "first-task",
			project: "../other" });
		assert.equal(taskWithForeignPath.error.code, "knowledge_invalid");
		for (const [tool, id] of [["notepad", "private-note"], ["notepad", "visible-note"], ["todo", "visible-task"], ["plan", "visible-plan"]] as const) {
			assert.ok((await privateCall(environment, cwd, tool, { action: "create", id,
				draft: { title: "Changelog", body: "Release checklist.", ...(tool === "todo" && { state: "pending" }) } })).ok);
		}
		const scopedPolicy = {
			profile: "scoped", profiles: { scoped: [
				{ action: "knowledge.read", resource: "list:*", effect: "allow" },
				{ action: "knowledge.read", resource: "search", effect: "allow" },
				{ action: "knowledge.read", resource: "*:visible-*", effect: "allow" },
			] },
		};
		const scoped = { ...environment, HARMONY_PERMISSION_RULES: JSON.stringify(scopedPolicy) };
		for (const [tool, id] of [["notepad", "visible-note"], ["todo", "visible-task"], ["plan", "visible-plan"]] as const) {
			const page = await privateCall(scoped, cwd, tool, { action: "list", limit: 1 });
			assert.deepEqual(page.ok.items.map((item: {id: string}) => item.id), [id]);
			assert.equal(page.ok.next_after, null);
		}
		const hits = await privateCall(scoped, cwd, "search", { action: "search", query: "changelog" });
		assert.deepEqual(hits.ok.items.map((item: {id: string}) => item.id).sort(), ["visible-note", "visible-plan", "visible-task"]);
		const deniedApproval = await privateCall(environment, cwd, "plan", { action: "approve", id: "first", expected: revision });
		assert.equal(deniedApproval.error.code, "knowledge_denied");
		const delegated = (agent: string, read: string[], write: string[], limits: object = {}) => ({
			...environment,
			HARMONY_KNOWLEDGE_DELEGATION: JSON.stringify({ agent, read, write, limits }),
			HARMONY_KNOWLEDGE_APPROVAL: `first:${revision}`,
		});
		const granted = delegated("worker", ["plan:first", "note:worker-note"], ["plan:first", "note:worker-note"]);
		assert.ok((await privateCall(granted, cwd, "plan", { action: "show", id: "first" })).ok);
		assert.equal((await privateCall(granted, cwd, "notepad", { action: "show", id: "private-note" })).error.code,
			"knowledge_record_hidden");
		assert.equal((await privateCall(granted, cwd, "plan", { action: "approve", id: "first", expected: revision })).error.code,
			"plan_denied");
		const draft = { title: "Worker note", body: "Work verified." };
		const created = await privateCall(granted, cwd, "notepad", { action: "create", id: "worker-note", draft });
		assert.ok(created.ok);
		const edit = { action: "edit", id: "worker-note", expected: created.ok.revision, draft: { ...draft, body: "Checked again." } };
		for (const intruder of [
			delegated("other", ["note:worker-note"], ["note:worker-note"]),
			delegated("worker", ["note:worker-note"], ["note:worker-note"], { deny: [{ action: "knowledge.write", resource: "*" }] }),
			delegated("worker", ["note:worker-note"], ["note:worker-note"], { profile: "missing" }),
		]) {
			assert.ok((await privateCall(intruder, cwd, "notepad", edit)).error);
		}
		assert.ok((await privateCall(granted, cwd, "notepad", edit)).ok);
		assert.ok((await privateCall(granted, cwd, "notepad", edit)).error);

		const publicRequest = await backend(environment, cwd, [], encodeRequest("test", "knowledge", {}, true, "Knowledge"));
		assert.match(publicRequest, /unknown_operation/);
		await rename(cwd, join(dir, "original"));
		await mkdir(cwd);
		assert.equal((await privateCall(environment, cwd, "plan", { action: "show", id: "first" })).error.code, "knowledge_denied");
	} finally { await rm(dir, { recursive: true, force: true }); }
});

test.skipIf(!piCli)("Pi primary tools share only the verified project, and require review to approve a plan", async () => {
	assert.ok(piCli);
	const cli = piCli;
	const dir = await mkdtemp(join(tmpdir(), "harmony-knowledge-rpc-"));
	const home = join(dir, "home"), cwd = join(dir, "project"), foreign = join(dir, "other");
	await Promise.all([mkdir(home), mkdir(cwd), mkdir(foreign)]);
	const environment = env(home, cwd);
	const bound = { ...environment, HARMONY_KNOWLEDGE_SCOPE: await scope(environment, cwd) };
	assert.ok((await privateCall(bound, cwd, "notepad", { action: "create", id: "seed",
		draft: { title: "Project note", body: `Read the ${sentinel} for project handoff.` } })).ok);
	const plan = await privateCall(bound, cwd, "plan", { action: "create", id: "delivery",
		draft: { title: "Delivery plan", body: "Make one documented change." } });
	const revision = plan.ok.revision;
	assert.match(revision, /^[a-f0-9]{32}$/);

	async function run(project: string, mode: "cancel" | "approve" | "search" | "foreign" | "legacy") {
		const sessionDir = join(dir, mode);
		await mkdir(sessionDir);
		let phase = 0;
		let reviewed = false;
		let failure: unknown;
		const provider = createServer(async (request, response) => {
			try {
				const body = Buffer.concat(await Array.fromAsync(request)).toString("utf8");
				const parsed = JSON.parse(body);
				const tools: string[] = parsed.tools.map((tool: {function: {name: string}}) => tool.function.name);
				let delta: object = { role: "assistant", content: "Verified." };
				let finish = "stop";
				if (phase++ === 0) {
					if (mode !== "legacy") for (const name of names) assert.ok(tools.includes(name), name);
					else {
						assert.ok(tools.includes("harmony_plan"));
						assert.ok(!tools.includes("harmony_notepad"));
					}
					assert.doesNotMatch(body, new RegExp(sentinel));
					const approval = mode === "cancel" || mode === "approve";
					const search = mode === "search" || mode === "foreign";
					const name = search ? "harmony_knowledge_search" : "harmony_plan";
					const args = approval ? { action: "approve", id: "delivery", expected: revision } :
						search ? { action: "search", query: "woodland*" } : { action: "list" };
					delta = { role: "assistant", tool_calls: [{ index: 0, id: "knowledge-tool", type: "function",
						function: { name, arguments: JSON.stringify(args) } }] };
					finish = "tool_calls";
				} else if (mode === "search") assert.match(body, new RegExp(sentinel));
				else if (mode === "foreign") {
					assert.doesNotMatch(body, new RegExp(sentinel));
					assert.match(body, /items/);
				}
				else if (mode === "legacy") assert.match(body, /steps/);
				else if (mode === "cancel") assert.match(body, /approval cancelled/);
				else assert.match(body, /revision/);
				const frame = (part: object, reason: string | null) => "data: " + JSON.stringify({
					id: "fixture", object: "chat.completion.chunk", created: 1, model: "fixture",
					choices: [{ index: 0, delta: part, finish_reason: reason }],
				}) + "\n\n";
				response.writeHead(200, { "Content-Type": "text/event-stream" });
				response.end(frame(delta, null) + frame({}, finish) + "data: [DONE]\n\n");
			} catch (error) { failure = error; response.writeHead(500).end(); }
		});
		await new Promise<void>(resolve => provider.listen(0, "127.0.0.1", resolve));
		const address = provider.address();
		assert.ok(address && typeof address === "object");
		const child = spawn(process.execPath, [cli, "--mode", "rpc", "--no-extensions", "--no-builtin-tools", "--no-mcp",
			"--no-skills", "--no-context-files", "--no-prompt-templates", "--session-dir", sessionDir,
			"-e", fixture, "--provider", "knowledge-fixture", "--model", "fixture"], {
			cwd: project, stdio: ["pipe", "pipe", "inherit"],
			env: { ...env(home, project), HARMONY_PROJECT_KNOWLEDGE: mode === "legacy" ? "0" : "1",
				HARMONY_FIXTURE_ORIGIN: `http://127.0.0.1:${address.port}/v1` },
		});
		const closed = once(child, "close");
		const lines = createInterface({ input: child.stdout });
		const timer = setTimeout(() => child.kill("SIGKILL"), 17000);
		const send = (message: object) => child.stdin.write(JSON.stringify(message) + "\n");
		const events: string[] = [];
		try {
			send({ type: "prompt", id: "test", message: "Run the local project Knowledge check." });
			for await (const line of lines) {
				if (failure) throw failure;
				const event = parseRpcEvent(line);
				if (events.length < 30) events.push(line.slice(0, 600));
				if (event?.type === "extension_ui_request" && event.method === "select" && event.id) {
					assert.match(line, /Approve this project plan revision/);
					assert.equal((await privateCall(bound, cwd, "plan", { action: "show", id: "delivery" })).ok.summary.state, "draft");
					reviewed = true;
					send({ type: "extension_ui_response", id: event.id, value: mode === "cancel" ? "Cancel" : event.options?.at(-1) });
				}
				if (event?.type === "agent_settled") break;
			}
			if (failure) throw failure;
			assert.equal(phase, 2, `${mode}: ${events.join("\n")}`);
			assert.equal(reviewed, mode === "approve" || mode === "cancel");
		} finally {
			clearTimeout(timer);
			lines.close();
			child.stdin.end();
			const close = setTimeout(() => child.kill("SIGKILL"), 2000);
			try { await closed; } finally { clearTimeout(close); provider.closeAllConnections(); provider.close(); }
		}
		for (const name of await readdir(sessionDir)) {
			assert.doesNotMatch(await readFile(join(sessionDir, name), "utf8"), new RegExp(sentinel));
		}
	}
	try {
		await run(cwd, "cancel");
		await run(cwd, "approve");
		assert.equal((await privateCall(bound, cwd, "plan", { action: "show", id: "delivery", version: "approved" })).ok.summary.state, "approved");
		await run(cwd, "search");
		await run(foreign, "foreign");
		await run(cwd, "legacy");
	} finally { await rm(dir, { recursive: true, force: true }); }
}, 95000);

test.skipIf(!piCli || process.platform !== "linux")("Pi hands off exact Knowledge records and sees the worker's persistent result", async () => {
	assert.ok(piCli);
	const cli = piCli;
	const dir = await mkdtemp(join(tmpdir(), "harmony-knowledge-handoff-"));
	const home = join(dir, "home"), cwd = join(dir, "project");
	const agentDir = join(home, ".pi", "harmony", "agents");
	let approved = false, sawGrant = false, primaryTurn = 0, workerTurn = 0;
	let failure: unknown;
	const workerReport = "Verification handed back.";
	const visible = "handoff-body-marker";
	const privateText = "not-assigned-body-marker";
	const rules = (action: string, resource: string, effect = "allow") => ({ action, resource, effect });
	const policy = {
		profile: "test", profiles: {
			test: [rules("delegate", "worker", "ask"), rules("knowledge.read", "*"), rules("knowledge.write", "*"),
				rules("knowledge.approve", "*")],
			worker: [rules("delegate", "worker", "ask"), rules("knowledge.read", "plan:delivery"),
				rules("knowledge.read", "task:verification"), rules("knowledge.write", "task:verification")],
		},
	};
	const base = { ...env(home, cwd), HARMONY_PERMISSION_RULES: JSON.stringify(policy) };
	const provider = createServer(async (req, res) => {
		try {
			const raw = Buffer.concat(await Array.fromAsync(req)).toString("utf8");
			const body = JSON.parse(raw);
			assert.doesNotMatch(raw, new RegExp(privateText));
			const call = (name: string, args: object, id: string) => ({
				id, type: "function", function: { name, arguments: JSON.stringify(args) },
			});
			if (req.url === "/worker/chat/completions") {
				assert.ok(approved);
				assert.doesNotMatch(raw, /primary-only-chat-text/);
				const turn = workerTurn++;
				const tools = body.tools?.map((item: { function: { name: string } }) => item.function.name);
				assert.deepEqual(tools, turn < 5 ? ["read_project_knowledge", "write_project_knowledge"] : undefined);
				const previous = turn ? JSON.parse(body.messages.at(-1).content) : undefined;
				const read = (resource: string) => call("read_project_knowledge", { resource }, "worker-" + turn);
				const write = (state: string, expected?: string) => call("write_project_knowledge",
					{ resource: "task:verification", draft: { title: "Check handoff", body: "Worker verified the result.", state, plan: "delivery" }, expected }, "worker-" + turn);
				let next: object | undefined;
				switch (turn) {
					case 0: assert.doesNotMatch(raw, new RegExp(visible)); next = read("plan:delivery"); break;
					case 1: assert.match(previous.body, new RegExp(visible)); next = read("note:private"); break;
					case 2: assert.equal(previous.status, "not_assigned"); next = write("pending"); break;
					case 3: assert.equal(previous.status, "written"); next = read("task:verification"); break;
					case 4: assert.equal(previous.state, "pending"); next = call("write_project_knowledge",
						{ resource: "task:verification", expected: previous.revision, changes: { state: "completed" } }, "worker-" + turn); break;
					case 5: assert.equal(previous.status, "written"); break;
					default: assert.fail("Unexpected worker call");
				}
				res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
					model: body.model, choices: [next ?
						{ finish_reason: "tool_calls", message: { role: "assistant", content: null, tool_calls: [next] } } :
						{ finish_reason: "stop", message: { role: "assistant", content: workerReport } }],
				}));
				return;
			}
			assert.equal(req.url, "/primary/chat/completions");
			assert.doesNotMatch(raw, new RegExp(visible));
			const turn = primaryTurn++;
			let next: object | undefined;
			const previous = body.messages.at(-1).content;
			const start = { action: "start", agent: "worker", task: "Read the assigned plan and record completed verification.",
				knowledge: { read: ["plan:delivery", "task:verification"], write: ["task:verification"] } };
			switch (turn) {
				case 0: next = { ...start, knowledge: { read: ["plan:delivery", "note:private"] } }; break;
				case 1: assert.match(previous, /secondary operation refused/); next = start; break;
				case 2: assert.equal(workerTurn, 0); next = { action: "wait", job_id: JSON.parse(previous).job_id }; break;
				case 3: assert.match(previous, /Verification handed back/); break;
				default: assert.fail("Unexpected primary call");
			}
			const frame = (delta: object, finish_reason: string | null) => "data: " + JSON.stringify({
				id: "fixture", object: "chat.completion.chunk", model: body.model,
				choices: [{ index: 0, delta, finish_reason }],
			}) + "\n\n";
			res.writeHead(200, { "Content-Type": "text/event-stream" }).end((next ?
				frame({ role: "assistant", tool_calls: [{ index: 0, ...call("harmony_delegate", next, "primary-" + turn) }] }, null) +
				frame({}, "tool_calls") : frame({ role: "assistant", content: "Verified locally." }, "stop")) + "data: [DONE]\n\n");
		} catch (error) { failure ??= error; res.writeHead(500).end(); }
	});
	try {
		await Promise.all([mkdir(cwd), mkdir(agentDir, { recursive: true })]);
		await writeFile(join(agentDir, "worker.md"), "---\nrole: secondary\nname: Fixture worker\ndescription: Verify the assigned task.\npermission_profile: worker\nmax_steps: 6\n---\nReport project verification.");
		const bound = { ...base, HARMONY_KNOWLEDGE_SCOPE: await scope(base, cwd) };
		assert.ok((await privateCall(bound, cwd, "plan", { action: "create", id: "delivery",
			draft: { title: "Delivery plan", body: visible } })).ok);
		assert.ok((await privateCall(bound, cwd, "notepad", { action: "create", id: "private",
			draft: { title: "Private note", body: privateText } })).ok);
		await new Promise<void>(resolve => provider.listen(0, "127.0.0.1", resolve));
		const address = provider.address();
		assert.ok(address && typeof address === "object");
		const origin = `http://127.0.0.1:${address.port}`;
		const sessionDir = join(dir, "session");
		await mkdir(sessionDir);
		const child = spawn(process.execPath, [cli, "--mode", "rpc", "--no-extensions", "--no-builtin-tools", "--no-mcp",
			"--no-skills", "--no-context-files", "--no-prompt-templates", "--session-dir", sessionDir,
			"-e", fileURLToPath(new URL("../secondary/wire-pi.ts", import.meta.url)),
			"--provider", "primary-fixture", "--model", "primary"], {
			cwd, stdio: ["pipe", "pipe", "inherit"], env: {
				...base, HARMONY_PRIMARY_FIXTURE_ORIGIN: origin + "/primary",
				HARMONY_SECONDARY_ENABLED: "1", HARMONY_SECONDARY_MODEL: "secondary",
				HARMONY_SECONDARY_PROFILES: JSON.stringify([{ id: "worker", files: [], question: false, permission_profile: "worker" }]),
				HARMONY_SECONDARY_ENDPOINT: origin + "/worker/chat/completions",
				HARMONY_SECONDARY_TOKEN: "secondary-fixture-credential",
			},
		});
		const closed = once(child, "close");
		const lines = createInterface({ input: child.stdout });
		const timer = setTimeout(() => child.kill("SIGKILL"), 20000);
		const send = (msg: object) => child.stdin.write(JSON.stringify(msg) + "\n");
		try {
			send({ type: "prompt", id: "test", message: "primary-only-chat-text" });
			for await (const line of lines) {
				if (failure) throw failure;
				const event = parseRpcEvent(line);
				if (!event) continue;
				if (event.type === "agent_settled") break;
				if (event.type !== "extension_ui_request" || !event.id || event.method !== "select") continue;
				const option = event.options?.at(-1);
				assert.ok(option === "Next page" || option === "Approve this delegation");
				assert.equal(workerTurn, 0);
				if (line.includes("Project Knowledge write: task:verification")) sawGrant = true;
				if (option === "Approve this delegation") approved = true;
				send({ type: "extension_ui_response", id: event.id, value: option });
			}
			if (failure) throw failure;
			assert.ok(sawGrant && approved);
			assert.equal(primaryTurn, 4);
			assert.equal(workerTurn, 6);
		} finally {
			clearTimeout(timer);
			lines.close();
			child.stdin.end();
			const stop = setTimeout(() => child.kill("SIGKILL"), 1000);
			await closed;
			clearTimeout(stop);
		}
		const visibleToPrimary = await privateCall(bound, cwd, "todo", { action: "show", id: "verification" });
		assert.equal(visibleToPrimary.ok.summary.state, "completed");
		assert.equal(visibleToPrimary.ok.body, "Worker verified the result.");
		assert.equal(visibleToPrimary.ok.summary.plan, "delivery");
		assert.deepEqual(visibleToPrimary.ok.summary.origin, { type: "secondary", id: "worker" });
		for (const file of await readdir(sessionDir)) {
			const content = await readFile(join(sessionDir, file), "utf8");
			for (const marker of [visible, privateText, workerReport]) assert.ok(!content.includes(marker));
		}
	} finally {
		provider.close();
		provider.closeAllConnections();
		await rm(dir, { recursive: true, force: true });
	}
}, 30_000);

test.skipIf(!piCli || process.platform !== "linux")("Pi cleanup cancels, refuses a stale review, then restores a confirmed archive", async () => {
	assert.ok(piCli);
	const dir = await mkdtemp(join(tmpdir(), "harmony-cleanup-rpc-"));
	const home = join(dir, "home"), cwd = join(dir, "project");
	try {
		await Promise.all([mkdir(home), mkdir(cwd)]);
		const environment = env(home, cwd);
		const policy = JSON.parse(environment.HARMONY_PERMISSION_RULES!);
		policy.profiles.test.push(...["archive", "restore"].map(resource => ({ action: "knowledge.cleanup", resource, effect: "ask" })));
		environment.HARMONY_PERMISSION_RULES = JSON.stringify(policy);
		const bound = { ...environment, HARMONY_KNOWLEDGE_SCOPE: await scope(environment, cwd) };
		const plan = await privateCall(bound, cwd, "plan", { action: "create", id: "older",
			draft: { title: "Retire this draft", body: "synthetic-archive-body" } });
		const task = await privateCall(bound, cwd, "todo", { action: "create", id: "finished",
			draft: { title: "Check project", body: "synthetic-archive-body", state: "completed" } });
		assert.ok(plan.ok && task.ok);
		// Fixture only: set clocks without altering indexed text or content visible to the model.
		const sqlite = new Database(join(cwd, ".harmony", "knowledge.sqlite3"));
		try {
			sqlite.run("UPDATE records SET value=json_set(value,'$.native.changed_unix',100) WHERE key='plan-older'");
			sqlite.run("UPDATE records SET value=json_set(value,'$.terminal_since_unix',100) WHERE key='task-finished'");
		} finally { sqlite.close(); }

		const reply = await privateCall(bound, cwd, "cleanup", { action: "apply" });
		assert.equal(reply.error.code, "knowledge_stale");
		const child = spawn(process.execPath, [piCli, "--mode", "rpc", "--no-extensions", "--no-builtin-tools", "--no-mcp",
			"--no-skills", "--no-context-files", "--no-prompt-templates", "--no-session",
			"-e", fixture, "--provider", "knowledge-fixture", "--model", "fixture"], {
			cwd, stdio: ["pipe", "pipe", "inherit"],
			env: { ...environment, HARMONY_FIXTURE_ORIGIN: "http://127.0.0.1:1/v1" },
		});
		const closed = once(child, "close");
		const lines = createInterface({ input: child.stdout });
		const timer = setTimeout(() => child.kill("SIGKILL"), 20000);
		const send = (msg: object) => child.stdin.write(JSON.stringify(msg) + "\n");
		const prompt = (id: string, action = "cleanup") => send({ type: "prompt", id, message: "/harmony knowledge " + action });
		let phase = 0, reviewPage = false, stale = false, archived = false, listed = false, restored = false;
		try {
			prompt("cancel");
			for await (const line of lines) {
				assert.doesNotMatch(line, /synthetic-archive-body/);
				const event = parseRpcEvent(line);
				if (event?.type === "extension_ui_request" && event.method === "notify") {
					if (line.includes("cleanup preview changed")) stale = true;
					if (line.includes("Archived 1 Knowledge records. Nothing was deleted.")) archived = true;
					if (line.includes("plan:older ·")) listed = true;
					if (line.includes("Restored plan:older to active Knowledge.")) restored = true;
				}
				if (event?.type === "extension_ui_request" && event.method === "select" && event.id) {
					reviewPage ||= line.includes("task:finished");
					const option = event.options?.at(-1);
					assert.ok(option === "Next page" || option === "Archive reviewed records" || option === "Restore reviewed record");
					if (phase === 1 && option === "Archive reviewed records") {
						const changed = await privateCall(bound, cwd, "todo", { action: "edit", id: "finished", expected: task.ok.revision,
							draft: { title: "Reopened", body: "synthetic-archive-body", state: "pending" } });
						assert.ok(changed.ok);
					}
					send({ type: "extension_ui_response", id: event.id,
						value: (phase === 0 && option === "Archive reviewed records") ||
							(phase === 3 && option === "Restore reviewed record") ? "Cancel" : option });
				}
				if (event?.type === "response") {
					assert.ok(event.success, event.error);
					if (event.id === "cancel" || event.id === "stale") {
						assert.ok((await privateCall(bound, cwd, "plan", { action: "show", id: "older" })).ok);
						phase++;
						prompt(phase === 1 ? "stale" : "approve");
					} else if (event.id === "approve") {
						assert.ok((await privateCall(bound, cwd, "plan", { action: "show", id: "older" })).error);
						const unreviewed = await privateCall(bound, cwd, "cleanup", { action: "restore", resource: "plan:older" });
						assert.equal(unreviewed.error.code, "knowledge_stale");
						const restricted = structuredClone(policy);
						restricted.profiles.test.push({ action: "knowledge.read", resource: "plan:older", effect: "deny" });
						const refused = { ...bound, HARMONY_PERMISSION_RULES: JSON.stringify(restricted) };
						assert.deepEqual((await privateCall(refused, cwd, "cleanup", { action: "list_archived" })).ok.items, []);
						assert.equal((await privateCall(refused, cwd, "cleanup", { action: "preview_restore", resource: "plan:older" })).error.code,
							"knowledge_denied");
						prompt("list", "archives");
					} else if (event.id === "list") {
						phase = 3;
						prompt("decline-restore", "restore plan:older");
					} else if (event.id === "decline-restore") {
						assert.ok((await privateCall(bound, cwd, "plan", { action: "show", id: "older" })).error);
						phase = 4;
						prompt("approve-restore", "restore plan:older");
					} else if (event.id === "approve-restore") break;
				}
			}
			assert.ok(reviewPage && stale && archived && listed && restored);
		} finally {
			clearTimeout(timer);
			lines.close();
			child.stdin.end();
			const stop = setTimeout(() => child.kill("SIGKILL"), 1000);
			await closed;
			clearTimeout(stop);
		}
		const current = await privateCall(bound, cwd, "plan", { action: "show", id: "older" });
		assert.equal(current.ok.draft.body, "synthetic-archive-body");
		assert.notEqual(current.ok.summary.revision, plan.ok.revision);
		const search = await privateCall(bound, cwd, "search", { action: "search", query: "draft" });
		assert.ok(search.ok.items.some((item: { id: string }) => item.id === "older"));
		assert.ok((await privateCall(bound, cwd, "todo", { action: "show", id: "finished" })).ok);
		const reader = new Database(join(cwd, ".harmony", "knowledge.sqlite3"), { readonly: true });
		try {
			const saved = reader.query("SELECT archived, archived_at_unix FROM records WHERE key='plan-older'").get() as {
				archived: number; archived_at_unix: number | null;
			};
			assert.equal(saved.archived, 0);
			assert.equal(saved.archived_at_unix, null);
		} finally { reader.close(); }
	} finally { await rm(dir, { recursive: true, force: true }); }
}, 30_000);
