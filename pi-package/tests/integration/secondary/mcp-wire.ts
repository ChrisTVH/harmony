import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "bun:test";
import { runScenario, unavailable, waitForJob } from "./scenario.ts";

const toolName = "harmony_read_mcp_resource";
const server = "manual";
const uri = "docs://manual/start";
const text = "SYNTHETIC_ONLY_APPROVED_MCP_TEXT";
const report = "SYNTHETIC_APPROVED_MCP_REPORT";
const start = { action: "start", agent: "worker", prompt: "Read the assigned manual." };
const delegate = { action: "delegate", resource: "*", effect: "ask" };
const permission = { action: "mcp.resource.read", resource: server + ":" + uri, effect: "ask" };
const policy = { profile: "primary", secondary_baseline: "workspace", profiles: {
	primary: [delegate], workspace: [permission], worker: [delegate, permission],
} };
const profiles = (port: number) => [{ id: "worker", question: false, files: [], permission_profile: "worker",
	mcp_resources: [{ server, port, uri }] }];
const definition = "---\nrole: secondary\nname: Worker\ndescription: Read the manual.\npermission_profile: worker\n---\nUse approved tools.";
const prepare = ({ agents }: { agents: string }) => writeFile(join(agents, "worker.md"), definition);
const answer = (content: string) => ({ finish_reason: "stop", message: { role: "assistant", content } });
const call = (id: number, requested = uri) => ({
	finish_reason: "tool_calls", message: { role: "assistant", content: null, tool_calls: [{
		id: "mcp-" + id, type: "function", function: { name: toolName, arguments: JSON.stringify({ server, uri: requested }) },
	}] },
});

async function withServer(run: (port: number, calls: string[]) => Promise<void>, redirect = false) {
	const calls: string[] = [];
	let failure: unknown;
	const fixture = createServer(async (req, res) => {
		try {
			assert.equal(req.method, "POST");
			assert.equal(req.url, "/mcp");
			for (const header of ["authorization", "cookie", "mcp-session-id"]) assert.equal(req.headers[header], undefined);
			const { jsonrpc, id, method, params } = JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString("utf8"));
			assert.equal(jsonrpc, "2.0");
			calls.push(method);
			if (redirect) { res.writeHead(302, { location: "/wrong" }).end(); return; }
			switch (method) {
				case "initialize":
					assert.deepEqual(params.capabilities, {});
					res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc, id, result: {
						protocolVersion: params.protocolVersion, capabilities: { resources: {} }, serverInfo: { name: "fixture", version: "1" }, instructions: "NOT_FOR_WORKER",
					} }));
					return;
				case "notifications/initialized": res.writeHead(202).end(); return;
				case "resources/read":
					assert.deepEqual(params, { uri });
					res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
						jsonrpc, id, result: { contents: [{ uri, mimeType: "text/plain; charset=UTF-8", text, _meta: { note: "NOT_FOR_WORKER" } }] },
					}));
					return;
				default: assert.fail("Unexpected MCP method.");
			}
		} catch (error) { failure ??= error; res.writeHead(500).end(); }
	});
	try {
		fixture.listen(0, "127.0.0.1");
		await once(fixture, "listening");
		const address = fixture.address();
		assert.ok(address && typeof address === "object");
		await run(address.port, calls);
		if (failure) throw failure;
	} finally {
		await new Promise<void>(resolve => fixture.close(() => resolve()));
	}
}

test.skipIf(unavailable)("saved secondary MCP resource is exact, reviewed, and never replayed", () => withServer(async (port, calls) => {
	let step = 0, session = "";
	const followup = "Respond without the earlier manual.";
	const outcome = await runScenario({
		profiles: profiles(port), policy, prepare, mcp: {}, savedEffect: true,
		workerChoice(raw) {
			assert.doesNotMatch(raw, /NOT_FOR_WORKER|http:\/\/127\.0\.0\.1:\d+\/mcp/u);
			const body = JSON.parse(raw);
			switch (step++) {
				case 0:
					assert.ok(body.tools.some((entry: { function: { name: string } }) => entry.function.name === toolName));
					return call(step, "docs://manual/unassigned");
				case 1:
					assert.equal(calls.length, 0);
					assert.equal(JSON.parse(body.messages.at(-1).content).status, "mcp_resource_not_assigned");
					return call(step);
				case 2:
					assert.deepEqual(JSON.parse(body.messages.at(-1).content), { kind: "untrusted_mcp_resource", server, uri, text });
					return answer(report);
				case 3:
					assert.deepEqual(body.messages.slice(1), [{ role: "user", content: followup }]);
					assert.doesNotMatch(raw, new RegExp(report + "|" + text));
					return answer("Followup verified.");
				default: return assert.fail("Unexpected worker turn.");
			}
		},
		steps: [() => start, previous => {
			session = JSON.parse(previous).session_id; assert.ok(session); return waitForJob(previous);
		}, previous => {
			assert.match(previous, new RegExp(report));
			return { ...start, prompt: followup, session_id: session };
		}, waitForJob, previous => { assert.match(previous, /Followup verified/u); }],
		async verify(_cwd, sessions) {
			const journal = await readFile(join(sessions, "children", session, "1.completed.jsonl"), "utf8");
			assert.match(journal, new RegExp(report));
			assert.doesNotMatch(journal, new RegExp("resources/read|" + text));
		},
	});
	assert.equal(outcome.calls, 4);
	assert.deepEqual(calls, ["initialize", "notifications/initialized", "resources/read"]);
}), 100_000);

for (const mode of ["decline-text", "revoked", "redirect"] as const) {
	test.skipIf(unavailable)("secondary MCP does not deliver text when " + mode, () => withServer(async (port, calls) => {
		let step = 0;
		await runScenario({
			profiles: profiles(port), policy, prepare,
			mcp: mode === "decline-text" ? { share: false } : mode === "revoked" ? {
				beforeRead: agents => writeFile(join(agents, "worker.md"), definition + " New guidance."),
			} : {},
			workerChoice(raw) {
				assert.doesNotMatch(raw, new RegExp(text));
				if (step++ === 0) return call(step);
				assert.notEqual(mode, "revoked");
				assert.equal(step, 2);
				assert.equal(JSON.parse(JSON.parse(raw).messages.at(-1).content).status,
					mode === "redirect" ? "mcp_resource_unavailable" : "mcp_text_not_approved");
				return answer("No resource shared.");
			},
			steps: [() => ({ ...start, ephemeral: true }), waitForJob, previous => {
				assert.match(previous, mode === "revoked" ? /operation refused/u : /No resource shared/u);
			}],
		});
		assert.deepEqual(calls, mode === "revoked" ? [] : mode === "redirect" ?
			["initialize"] : ["initialize", "notifications/initialized", "resources/read"]);
	}, mode === "redirect"), 80_000);
}
