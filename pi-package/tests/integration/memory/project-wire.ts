import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { test } from "bun:test";
import { MemoryClient } from "../../../src/memory/client.ts";
import { harmonyBin, piCli } from "../../fixtures/paths.ts";
import { parseRpcEvent } from "../../fixtures/rpc.ts";

const launcher = fileURLToPath(new URL("../../../launcher/pi", import.meta.url));
const fixture = fileURLToPath(new URL("./pilot-pi.ts", import.meta.url));

test.skipIf(!piCli || process.platform !== "linux")("Project Memory is reviewed locally and does not override global Memory sent to the model", async () => {
	assert.ok(piCli);
	const sandbox = await mkdtemp(join(tmpdir(), "harmony-project-memory-"));
	const home = join(sandbox, "home"), bin = join(home, ".bun/bin");
	const a = join(sandbox, "a/repo"), b = join(sandbox, "b/repo"), sessions = join(sandbox, "sessions");
	let calls = 0, failure: unknown;
	const provider = createServer(async (req, res) => {
		try {
			calls++;
			const payload = Buffer.concat(await Array.fromAsync(req)).toString("utf8");
			assert.match(payload, /memory\/workflow/);
			assert.doesNotMatch(payload, /full-suite|project-set|project-show|Project preference saved/);
			if (calls === 2) assert.match(payload, /test-scope = targeted-tests/);
			const frame = (delta: object, reason: string | null) => "data: " + JSON.stringify({
				id: "fixture", object: "chat.completion.chunk", created: 1, model: "fixture",
				choices: [{ index: 0, delta, finish_reason: reason }],
			}) + "\n\n";
			const delta = calls === 1 ? { role: "assistant", tool_calls: [{ index: 0, id: "global-workflow",
				type: "function", function: { name: "harmony_memory", arguments: '{"topic":"workflow"}' } }] } :
				{ role: "assistant", content: "Fixture done." };
			res.writeHead(200, { "Content-Type": "text/event-stream" }).end(
				frame(delta, null) + frame({}, calls === 1 ? "tool_calls" : "stop") + "data: [DONE]\n\n");
		} catch (error) { failure = error; res.writeHead(500).end(); }
	});
	try {
		await Promise.all([bin, join(home, ".pi/harmony"), a, b, sessions].map(path => mkdir(path, { recursive: true, mode: 0o700 })));
		await symlink(process.execPath, join(bin, "bun"));
		await symlink(piCli, join(bin, "pi"));
		const memory = new MemoryClient(harmonyBin, home);
		await memory.change({ action: "set", slot: "test-scope", value: "targeted-tests", expected: null });
		await new Promise<void>(resolve => provider.listen(0, "127.0.0.1", resolve));
		const address = provider.address();
		assert.ok(address && typeof address === "object");
		const origin = `http://127.0.0.1:${address.port}/v1`;

		async function run(cwd: string, commands: readonly string[], cancelFirst = false, sendPrompt = false): Promise<string[]> {
			const notices: string[] = [];
			const child = spawn(launcher, ["--mode", "rpc", "--session-dir", sessions, "--no-extensions",
				"--no-skills", "--no-context-files", "-e", fixture, "--provider", "memory-fixture", "--model", "fixture"], {
				cwd, env: { HOME: home, PATH: process.env.PATH, TERM: "dumb", PI_OFFLINE: "1",
					HARMONY_BIN: harmonyBin, HARMONY_FIXTURE_ORIGIN: origin,
					HARMONY_READ_ROOT: cwd, HARMONY_MEMORY_PROJECT_PROBE: "1" },
				stdio: ["pipe", "pipe", "inherit"],
			});
			const close = once(child, "close");
			const timer = setTimeout(() => child.kill("SIGKILL"), 18_000);
			const lines = createInterface({ input: child.stdout });
			const send = (data: object) => child.stdin.write(JSON.stringify(data) + "\n");
			let position = 0, finished = false, askedModel = false;
			const next = () => {
				if (position < commands.length) send({ id: "command", type: "prompt", message: commands[position++] });
				else if (sendPrompt) {
					askedModel = true;
					send({ id: "ordinary", type: "prompt", message: "What workflow preferences apply?" });
				} else finished = true;
			};
			try {
				send({ id: "ready", type: "get_state" });
				for await (const line of lines) {
					const event = parseRpcEvent(line);
					if (event?.type === "extension_ui_request" && event.method === "select") {
						const latest = event.options?.at(-1);
						assert.ok(latest && ["Next page", "Save project preference", "Forget project preference", "Enable for this session"].includes(latest));
						const decline = cancelFirst && latest === "Save project preference";
						if (decline) cancelFirst = false;
						send({ type: "extension_ui_response", id: event.id, value: decline ? "Cancel" : latest });
					}
					if (event?.type === "extension_ui_request" && event.method === "notify") notices.push(line);
					if (event?.type === "response" && (event.id === "ready" || event.id === "command")) {
						assert.ok(event.success, event.error);
						assert.equal(askedModel, false);
						next();
					}
					if (event?.type === "agent_settled" && askedModel) finished = true;
					if (finished) break;
				}
				assert.ok(finished, "all local commands completed");
				if (failure) throw failure;
				return notices;
			} finally {
				clearTimeout(timer);
				lines.close();
				child.stdin.end();
				const stop = setTimeout(() => child.kill("SIGKILL"), 1500);
				await close;
				clearTimeout(stop);
			}
		}
		const first = await run(a, ["/harmony memory project-show", "/harmony memory project-set test-scope=full-suite",
			"/harmony memory project-show", "/harmony memory enable"], false, true);
		assert.match(first.join("\n"), /No project override. Global default: targeted-tests/);
		assert.match(first.join("\n"), /test-scope = full-suite/);
		assert.equal(calls, 2, "only the ordinary user prompt and its Memory tool continuation contact the provider");
		const second = await run(b, ["/harmony memory project-set test-scope=full-suite", "/harmony memory project-show"], true);
		assert.match(second.join("\n"), /No project override. Global default: targeted-tests/);
		assert.doesNotMatch(second.join("\n"), /preference saved|test-scope = full-suite/);
		const reopened = await run(a, ["/harmony memory project-show", "/harmony memory project-forget", "/harmony memory project-show"]);
		assert.match(reopened.join("\n"), /test-scope = full-suite/);
		assert.match(reopened.join("\n"), /Project preference removed/);
		assert.match(reopened.join("\n"), /No project override. Global default: targeted-tests/);
		assert.equal((await memory.inspect("test-scope"))?.value, "targeted-tests");
		const journals = await Promise.all((await readdir(sessions)).filter(file => file.endsWith(".jsonl"))
			.map(file => readFile(join(sessions, file), "utf8")));
		assert.ok(journals.length > 0);
		assert.doesNotMatch(journals.join("\n"), /full-suite|project-set|Project preference saved/);
	} finally {
		provider.closeAllConnections();
		provider.close();
		await rm(sandbox, { recursive: true, force: true });
	}
}, 60_000);
