import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import { checked } from "../../fixtures/pi.ts";
import { piCli, harmonyBin } from "../../fixtures/paths.ts";
import { parseRpcEvent } from "../../fixtures/rpc.ts";

const Request = Type.Object({ model: Type.String(), messages: Type.Array(Type.Unknown()) });
const Content = Type.Object({ content: Type.String() });
const Job = Type.Object({ job_id: Type.String(), status: Type.Literal("ready") });

export function waitForJob(result: string): { action: "wait"; job_id: string } {
	return { action: "wait", job_id: checked(Job, JSON.parse(result)).job_id };
}

export const unavailable = !piCli || process.platform !== "linux";

export interface Scenario {
	profiles: readonly object[];
	policy: object;
	prepare(paths: { agents: string; cwd: string }): Promise<void>;
	steps: readonly ((previous: string, raw: string) => object | void)[];
	worker?: (raw: string) => string | Promise<string>;
	revokeAtDelivery?: string;
}

export async function runScenario(scenario: Scenario): Promise<{ approvals: number; calls: number; journal: string }> {
	assert.ok(piCli);
	const temp = await mkdtemp(join(tmpdir(), "harmony-secondary-scenario-"));
	const home = join(temp, "home");
	const project = join(temp, "project");
	const cwd = join(project, "src");
	const agents = join(home, ".pi", "harmony", "agents");
	const sessions = join(temp, "sessions");
	let approvals = 0;
	let calls = 0;
	let phase = 0;
	let failure: unknown;
	const provider = createServer(async (req, res) => {
		try {
			const raw = Buffer.concat(await Array.fromAsync(req)).toString("utf8");
			const { model, messages } = checked(Request, JSON.parse(raw));
			if (req.url === "/worker/chat/completions") {
				calls++;
				assert.ok(scenario.worker, "Unexpected worker call");
				const content = await scenario.worker(raw);
				res.writeHead(200, { "Content-Type": "application/json" })
					.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { role: "assistant", content } }] }));
				return;
			}
			assert.equal(req.url, "/primary/chat/completions");
			const step = scenario.steps[phase++];
			assert.ok(step, "Unexpected primary call");
			const next = step(phase === 1 ? "" : checked(Content, messages.at(-1)).content, raw);
			const frame = (delta: object, finish_reason: string | null): string =>
				"data: " + JSON.stringify({ id: "primary", object: "chat.completion.chunk", created: 1,
					model, choices: [{ index: 0, delta, finish_reason }] }) + "\n\n";
			res.writeHead(200, { "Content-Type": "text/event-stream" }).end((next ?
				frame({ role: "assistant", tool_calls: [{ index: 0, id: "call-" + phase, type: "function",
					function: { name: "harmony_delegate", arguments: JSON.stringify(next) } }] }, null) +
					frame({}, "tool_calls") : frame({ role: "assistant", content: "Verified" }, "stop")) + "data: [DONE]\n\n");
		} catch (error) { failure ??= error; res.writeHead(500).end(); }
	});
	try {
		await Promise.all([mkdir(cwd, { recursive: true }), mkdir(agents, { recursive: true }), mkdir(sessions)]);
		await scenario.prepare({ agents, cwd });
		await new Promise<void>(resolve => provider.listen(0, "127.0.0.1", resolve));
		const address = provider.address();
		assert.ok(address && typeof address === "object");
		const origin = "http://127.0.0.1:" + address.port;
		const child = spawn(process.execPath, [piCli, "--mode", "rpc", "--no-extensions", "--no-builtin-tools", "--no-skills",
			"--no-context-files", "--no-prompt-templates", "--session-dir", sessions,
			"-e", fileURLToPath(new URL("./wire-pi.ts", import.meta.url)), "--provider", "primary-fixture", "--model", "primary"], {
			cwd, stdio: ["pipe", "pipe", "inherit"],
			env: {
				HOME: home, PATH: process.env.PATH, TERM: "dumb", PI_OFFLINE: "1", HARMONY_BIN: harmonyBin,
				HARMONY_READ_ROOT: project, HARMONY_PRIMARY_FIXTURE_ORIGIN: origin + "/primary",
				HARMONY_SECONDARY_ENABLED: "1", HARMONY_SECONDARY_MODEL: "secondary",
				HARMONY_SECONDARY_ENDPOINT: origin + "/worker/chat/completions",
				HARMONY_SECONDARY_PROFILES: JSON.stringify(scenario.profiles),
				HARMONY_PERMISSION_RULES: JSON.stringify(scenario.policy),
				...(scenario.revokeAtDelivery ? { HARMONY_FIXTURE_REVOKE_AT_DELIVERY: join(agents, scenario.revokeAtDelivery) } : {}),
			},
		});
		const closed = once(child, "close");
		const limit = setTimeout(() => child.kill("SIGKILL"), 40_000);
		const lines = createInterface({ input: child.stdout });
		const send = (data: object): boolean => child.stdin.write(JSON.stringify(data) + "\n");
		try {
			send({ type: "prompt", id: "fixture", message: "Run the offline policy scenario." });
			let done = false;
			for await (const line of lines) {
				const event = parseRpcEvent(line);
				if (event?.type === "agent_settled") { done = true; break; }
				if (event?.type !== "extension_ui_request") continue;
				assert.equal(event.method, "select");
				assert.ok(event.id);
				const option = event.options?.at(-1);
				assert.ok(option === "Next page" || option === "Approve this delegation");
				if (option === "Approve this delegation") approvals++;
				send({ type: "extension_ui_response", id: event.id, value: option });
			}
			if (failure) throw failure;
			assert.ok(done, `Pi did not settle (primary requests: ${phase}; worker requests: ${calls}; approvals: ${approvals})`);
			assert.equal(phase, scenario.steps.length);
		} finally {
			clearTimeout(limit);
			lines.close();
			child.stdin.end();
			const stop = setTimeout(() => child.kill("SIGKILL"), 1000);
			await closed;
			clearTimeout(stop);
		}
		const journal = (await readdir(sessions)).find(name => name.endsWith(".jsonl"));
		assert.ok(journal);
		return { approvals, calls, journal: await readFile(join(sessions, journal), "utf8") };
	} finally {
		provider.close();
		provider.closeAllConnections();
		await rm(temp, { recursive: true, force: true });
	}
}
