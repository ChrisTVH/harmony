import assert from "node:assert/strict";
import { test } from "bun:test";
import { mkdir, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { piCli } from "../../fixtures/paths.ts";

for (const { redacted, useTool } of [{ redacted: false, useTool: false }, { redacted: false, useTool: true }, { redacted: true, useTool: true }]) test.skipIf(!piCli || process.platform !== "linux")(
	redacted ? "A native provider filter never leaks removed text to a title request" : useTool ? "Pi names a session after the first turn calls a tool" : "Pi saves a new session opening time and title after its first prompt", async () => {
	assert.ok(piCli);
	const home = await mkdtemp(join(tmpdir(), "harmony-title-"));
	const project = join(home, "project");
	const sessions = join(home, ".pi", "harmony", "sessions");
	await mkdir(project);
	await mkdir(sessions, { recursive: true, mode: 0o700 });
	const requests: { model: string; messages: { role: string; content: unknown }[]; tools?: unknown[] }[] = [];
	const topic = "Plan de migración";
	const prompt = "Prepara un plan de migración." + (redacted ? " SYNTHETIC_MARKER" : "");
	const server = Bun.serve({
		hostname: "127.0.0.1", port: 0,
		async fetch(req) {
			const body = await req.json() as typeof requests[number];
			requests.push(body);
			const title = JSON.stringify(body.messages[0]?.content).includes("Give this session");
			const chunk = (delta: object, finish_reason: string | null) => JSON.stringify({
				id: "fixture", object: "chat.completion.chunk", created: 1, model: "fixture",
				choices: [{ index: 0, delta, finish_reason }],
			});
			const firstToolRequest = useTool && !title && requests.length === 1;
			const delta = firstToolRequest ? { role: "assistant", tool_calls: [{
				index: 0, id: "call_title_fixture", type: "function", function: { name: "title_fixture_tool", arguments: "{}" },
			}] } : { role: "assistant", content: title ? topic : "Respuesta de prueba" };
			return new Response(`data: ${chunk(delta, null)}\n\ndata: ${chunk({}, firstToolRequest ? "tool_calls" : "stop")}\n\ndata: [DONE]\n\n`,
				{ headers: { "content-type": "text/event-stream" } });
		},
	});
	let screen = "";
	await using terminal = new Bun.Terminal({
		cols: 108, rows: 29,
		data(_terminal, bytes) { screen += Buffer.from(bytes).toString("utf8"); },
	});
	const launchTime = Date.now();
	const child = Bun.spawn([process.execPath, piCli, "--agent-dir", join(home, "agent"), "--session-dir", sessions,
		"--no-extensions", "--no-builtin-tools", "--no-skills", "--no-context-files", "--no-prompt-templates",
		"--tui-mode", "fullscreen", "--provider", "title-fixture", "--model", "fixture",
		"-e", fileURLToPath(new URL("./title-pi.ts", import.meta.url)), ...(redacted ? ["-e", fileURLToPath(new URL("./title-filter-pi.ts", import.meta.url))] : [])], {
		cwd: project, terminal, env: {
			HOME: home, PATH: process.env.PATH, TERM: "xterm-256color", PI_OFFLINE: "1",
			HARMONY_REQUIRE_READ_ROOT: "1", HARMONY_PRIMARY_AGENT: "harmony", TITLE_FIXTURE_URL: server.url.href,
		},
	});
	try {
		const waitFor = async (predicate: () => boolean, timeout = 10_000) => {
			const until = performance.now() + timeout;
			while (!predicate() && child.exitCode === null && performance.now() < until) await Bun.sleep(25);
			assert.ok(predicate(), `Output tail: ${JSON.stringify(screen.slice(-1600))}; requests: ${requests.length}`);
		};
		await waitFor(() => screen.includes("TITLE_FIXTURE_READY"), 30_000);
		assert.deepEqual(await readdir(sessions), []);
		await Bun.sleep(40);
		const sentAt = Date.now();
		terminal.write(prompt + "\r");
		if (redacted) {
			await waitFor(() => screen.includes("Respuesta de prueba"));
			await Bun.sleep(100);
			assert.equal(requests.length, 2);
			assert.equal(requests[1]!.messages.at(-1)?.role, "user");
			assert.ok(!JSON.stringify(requests).includes("SYNTHETIC_MARKER"));
			return;
		}
		await waitFor(() => /Project: project\s+·\s+Session: Plan de migración/u.test(
			screen.replace(/\x1b\[[0-?]*[ -/]*[@-~]/gu, ""),
		));
		assert.equal(requests.length, useTool ? 3 : 2);
		if (useTool) assert.match(JSON.stringify(requests[1]!.messages.at(-1)), /Attached image\(s\) from tool result:/u);
		const titleRequest = requests.at(-1)!;
		assert.deepEqual(titleRequest.messages.map(message => message.role), ["system", "user"]);
		assert.equal(titleRequest.messages[1]!.content, JSON.stringify({ request: prompt }));
		assert.ok(!titleRequest.tools?.length);
		assert.doesNotMatch(JSON.stringify(titleRequest), /SYNTHETIC_TOOL_OUTPUT|data:image/u);
		const log = (await readdir(sessions)).filter(name => name.endsWith(".jsonl"));
		assert.equal(log.length, 1);
		const metaDir = join(sessions, ".library");
		const opens = (await readdir(metaDir)).filter(name => name.startsWith("open-"));
		assert.equal(opens.length, 1);
		const { lastOpened } = JSON.parse(await readFile(join(metaDir, opens[0]!), "utf8"));
		assert.ok(lastOpened >= launchTime && lastOpened < sentAt);
		const entries = (await readFile(join(sessions, log[0]!), "utf8")).trim().split("\n").map(line => JSON.parse(line));
		assert.equal(entries[0].type, "session");
		assert.match(entries[0].id, /^[0-9a-f-]+$/u);
		assert.equal(entries.filter(entry => entry.type === "session_info").at(-1)?.name, topic);
		assert.equal(entries.filter(entry => entry.type === "message" && entry.message.role === "user").length, 1);
	} finally {
		if (child.exitCode === null) {
			terminal.write("\x04");
			await Promise.race([child.exited, Bun.sleep(750)]);
			if (child.exitCode === null) child.kill();
		}
		await child.exited;
		server.stop(true);
		await rm(home, { recursive: true, force: true });
	}
}, 45_000);
