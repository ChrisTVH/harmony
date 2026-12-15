import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { access, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { test } from "bun:test";
import { Type } from "typebox";
import { checked } from "../../fixtures/pi.ts";
import { harmonyBin, piCli } from "../../fixtures/paths.ts";
import { parseRpcEvent } from "../../fixtures/rpc.ts";

const Started = Type.Object({ id: Type.String(), state: Type.Literal("checkpointed"), deadline: Type.Number() });
const Finished = Type.Object({ id: Type.String(), state: Type.Literal("completed"), output: Type.String() });
const Outcome = Type.Tuple([Type.Number(), Type.Boolean()]);
const Paused = Type.Object({ id: Type.String(), state: Type.Literal("checkpointed"), confirmed: Type.Literal(1) });
const Request = Type.Object({ model: Type.String(), messages: Type.Array(Type.Object({ content: Type.Unknown() })) });

for (const variant of ["generator", "async", "async-syntax", "async-invalid"] as const) {
test.skipIf(!piCli || process.platform !== "linux")(`Pi reopens Code Mode ${variant} continuation through the real backend`, async () => {
	assert.ok(piCli);
	const box = await mkdtemp(join(tmpdir(), "harmony-continuation-wire-"));
	const home = join(box, "home"), cwd = join(box, "project"), sessions = join(box, "sessions");
	const invalid = variant === "async-invalid";
	const detached = variant === "async-syntax" || invalid;
	const backend = join(box, "backend");
	const launched = join(box, "launched"), release = join(box, "release"), finished = join(box, "finished");
	let phase = 0;
	let launch = 0;
	let reopened = false;
	let failure: unknown;
	let ticket: string | undefined;
	let suspendedAt = 0;
	const server = createServer(async (req, res) => {
		try {
			assert.equal(req.url, "/primary/chat/completions");
			const raw = Buffer.concat(await Array.fromAsync(req)).toString("utf8");
			assert.doesNotMatch(raw, /"seal"|harmony-codemode-continuation-v1/u);
			const request = checked(Request, JSON.parse(raw));
			const step = phase++;
			const directive = "// @options: " + JSON.stringify({ continuation: reopened ? ticket : variant === "generator" ? "start" : "async" }) + "\n";
			const source = reopened ? ";" : variant === "generator"
				? 'const started = Date.now(); const reply = yield "harmony_status"; return [started, JSON.parse(reply).ready];'
				: invalid ? 'const started = Date.now(); try { await tools.harmony_check_patch_syntax({ patchText: "not a patch" }); return [started, false]; }' +
					' catch (error) { return [started, typeof error.message === "string" && error.message.length > 0]; }'
				: detached ? "const started = Date.now(); const result = await tools.harmony_check_patch_syntax({ patchText: " +
					JSON.stringify("*** Begin Patch\n*** Add File: fixture.txt\n+hello\n*** End Patch") +
					" }); return [started, result.includes('fixture.txt')];"
				: "const started = Date.now(); const first = await tools.harmony_status({}); " +
					"const second = await tools.harmony_status({}); return [started, JSON.parse(first).ready && JSON.parse(second).ready];";
			if (step === 1) {
				const result = JSON.parse(checked(Type.String(), request.messages.at(-1)?.content));
				if (detached && launch === 2) {
					const waiting = Type.Object({ id: Type.String(), state: Type.Literal("waiting"), confirmed: Type.Literal(0) });
					assert.equal(checked(waiting, result).id, ticket);
				} else if (variant === "async" && launch === 2) {
					assert.equal(checked(Paused, result).id, ticket);
				} else if (reopened) {
					const finished = checked(Finished, result);
					assert.equal(finished.id, ticket);
					const [started, ready] = checked(Outcome, JSON.parse(finished.output));
					assert.ok(started <= suspendedAt);
					assert.equal(ready, true);
				} else {
					ticket = checked(Started, result).id;
					suspendedAt = Date.now();
				}
			}
			const frame = (delta: object, finish: string | null): string => "data: " + JSON.stringify({
				id: "continuation-fixture", object: "chat.completion.chunk", model: request.model, created: 1,
				choices: [{ index: 0, delta, finish_reason: finish }],
			}) + "\n\n";
			res.writeHead(200, { "Content-Type": "text/event-stream" }).end((step === 0 ?
				frame({ role: "assistant", tool_calls: [{ index: 0, id: "resume-" + launch, type: "function",
					function: { name: "harmony_execute", arguments: JSON.stringify({ code: directive + source }) } }] }, null) +
				frame({}, "tool_calls") : frame({ role: "assistant", content: "Done." }, "stop")) + "data: [DONE]\n\n");
		} catch (error) { failure ??= error; res.writeHead(400).end(); }
	});
	try {
		await Promise.all([mkdir(home), mkdir(cwd), mkdir(sessions)]);
		if (detached) {
			await writeFile(join(cwd, ".env"), "HARMONY_WORKSPACE_FIXTURE=project-only\n");
			await writeFile(backend, `#!${process.execPath}
import { existsSync, appendFileSync, writeFileSync } from "node:fs";
const input = await Bun.stdin.text();
const isSyntax = JSON.parse(input).operation === "patch.check_syntax";
if (isSyntax) {
	const policy = JSON.parse(process.env.HARMONY_PERMISSION_RULES);
	if (process.cwd() !== "/" || process.env.HARMONY_WORKSPACE_FIXTURE || process.env.HARMONY_SECONDARY_TOKEN ||
		!Array.isArray(policy.saved) || policy.saved.length) process.exit(6);
	appendFileSync(${JSON.stringify(launched)}, ${JSON.stringify("issued\n")});
	const stop = Date.now() + 4000;
	while (!existsSync(${JSON.stringify(release)}) && Date.now() < stop) await Bun.sleep(25);
	if (!existsSync(${JSON.stringify(release)})) process.exit(5);
}
const result = Bun.spawnSync([${JSON.stringify(harmonyBin)}], { stdin: new TextEncoder().encode(input) });
process.stdout.write(result.stdout);
if (isSyntax && result.exitCode === 0) writeFileSync(${JSON.stringify(finished)}, "done");
process.exit(result.exitCode);
`, { mode: 0o700 });
		}
		await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
		const address = server.address();
		assert.ok(address && typeof address === "object");
		const origin = "http://127.0.0.1:" + address.port;
		async function run(file?: string): Promise<void> {
			assert.ok(piCli);
			reopened = file !== undefined;
			launch++;
			phase = 0;
			const child = spawn(process.execPath, [piCli, "--mode", "rpc", "--no-extensions", "--no-builtin-tools", "--no-skills",
				"--no-context-files", "--session-dir", sessions, ...(file ? ["--session", file] : []),
				"-e", fileURLToPath(new URL("../agents/roles-pi.ts", import.meta.url)),
				"--provider", "roles-primary", "--model", "native"], {
				cwd, stdio: ["pipe", "pipe", "inherit"],
				env: { HOME: home, PATH: process.env.PATH, TERM: "dumb", PI_OFFLINE: "1", HARMONY_BIN: detached ? backend : harmonyBin,
					HARMONY_CODEMODE: "1", HARMONY_CODEMODE_CONTINUATION: "1",
					...(detached ? { HARMONY_SECONDARY_TOKEN: "fixture-must-not-reach-worker" } : {}), HARMONY_READ_ROOT: cwd, HARMONY_ROLES_FIXTURE_ORIGIN: origin,
					HARMONY_PERMISSION_RULES: JSON.stringify({profile: "scripts", profiles: { scripts: [
						{ action: "status", resource: "*", effect: "allow" },
						...(detached ? [{ action: "patch.syntax", resource: "patch", effect: "allow" }] : []),
					] } }) },
			});
			const closed = once(child, "close");
			const watchdog = setTimeout(() => child.kill("SIGKILL"), 22_000);
			const lines = createInterface({ input: child.stdout });
			let settled = false;
			try {
				child.stdin.write(JSON.stringify({ type: "get_state", id: "opened" }) + "\n");
				for await (const line of lines) {
					const event = parseRpcEvent(line);
					if (event?.type === "response" && event.id === "opened") {
						assert.equal(phase, 0);
						child.stdin.write(JSON.stringify({ type: "prompt", message: "Run the continuation fixture." }) + "\n");
					}
					if (event?.type === "agent_settled") {
						settled = true;
						if (!reopened || (variant !== "generator" && launch === 2)) child.kill("SIGKILL");
						break;
					}
				}
				if (failure) throw failure;
				assert.ok(settled);
				assert.equal(phase, 2);
			} finally {
				clearTimeout(watchdog);
				lines.close(); child.stdin.end();
				const stop = setTimeout(() => child.kill("SIGKILL"), 1000);
				await closed; clearTimeout(stop);
			}
		}
		await run();
		const name = (await readdir(sessions)).find(file => file.endsWith(".jsonl"));
		assert.ok(name);
		const path = join(sessions, name);
		await run(path);
		if (detached) {
			// The scheduling Pi process has exited. Only the already-issued worker can answer.
			for (let i = 0; i < 100; i++) {
				if (await access(launched).then(() => true, () => false)) break;
				await pause(25);
			}
			assert.equal(await readFile(launched, "utf8"), "issued\n");
			await assert.rejects(() => access(finished));
			await writeFile(release, "continue");
		}
		if (variant !== "generator") await run(path);
		if (detached) {
			assert.equal(await readFile(launched, "utf8"), "issued\n");
			assert.equal(await readFile(finished, "utf8"), "done");
			await assert.rejects(() => access(join(cwd, "fixture.txt")));
		}
		const journal = await readFile(path, "utf8");
		assert.equal(journal.split("\n").filter(line => line.includes('"customType":"harmony-codemode-continuation-v1"')).length, 1);
		assert.doesNotMatch(journal, /"encoded"|"seal-key"/u);
	} finally {
		server.close(); server.closeAllConnections();
		await rm(box, { recursive: true, force: true });
	}
}, 90_000);
}
