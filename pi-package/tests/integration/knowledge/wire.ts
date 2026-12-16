import assert from "node:assert/strict";
import { test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, rename, rm } from "node:fs/promises";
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
