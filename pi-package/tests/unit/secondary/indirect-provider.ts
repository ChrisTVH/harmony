import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "bun:test";
import { askSecondary, verifiedSecondaryFor, type AvailableTools } from "../../../src/agents/delegation/provider.ts";

const closed = { read: false, question: false };
const scenarios = [
	{ route: "code-model", available: closed, expected: [], unavailable: { mcpList: true } },
	{ route: "code-worker", available: { ...closed, read: true }, expected: ["read_snapshot"], unavailable: { mcpResource: true } },
	{ route: "pyramidal-report", available: { ...closed, patchSyntax: true }, expected: ["harmony_check_patch_syntax"], unavailable: { scopedPatch: true } },
	{ route: "pyramidal-knowledge", available: { ...closed, knowledgeRead: true, knowledgeWrite: true },
		expected: ["read_project_knowledge", "write_project_knowledge"], unavailable: { patchSyntax: true } },
] as const;

test("indirect worker requests enforce their own tool ceilings before dispatch", async () => {
	const projected: string[][] = [];
	let failure: unknown;
	const server = createServer(async (req, res) => {
		try {
			assert.equal(req.headers.authorization, undefined);
			const packet = JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString("utf8"));
			const tools: string[] = packet.tools?.map((tool: { function: { name: string } }) => tool.function.name) ?? [];
			projected.push(tools);
			res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
				model: packet.model, choices: [{ finish_reason: "stop", message: { role: "assistant", content: "Synthetic report" } }],
			}));
		} catch (error) { failure ??= error; res.writeHead(500).end(); }
	});
	try {
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		const address = server.address();
		assert.ok(address && typeof address === "object");
		const endpoint = { url: "http://127.0.0.1:" + address.port + "/chat/completions", label: "fixture", model: "fixture" };
		const signal = new AbortController().signal;
		assert.throws(() => verifiedSecondaryFor("not-a-route" as Parameters<typeof verifiedSecondaryFor>[0]), /Unknown indirect/u);
		const assertKnowledgeScope = async (ask: typeof askSecondary) => {
			const before = projected.length;
			await assert.rejects(ask(endpoint, [], signal, { ...closed, knowledgeWrite: true }), /require scoped reads/u);
			assert.equal(projected.length, before);
			await ask(endpoint, [], signal, { ...closed, knowledgeRead: true });
			assert.deepEqual(projected.at(-1), ["read_project_knowledge"]);
		};
		await assertKnowledgeScope(askSecondary);
		await assertKnowledgeScope(verifiedSecondaryFor("pyramidal-knowledge"));
		for (const { route, available, expected, unavailable } of scenarios) {
			const ask = verifiedSecondaryFor(route);
			const before = projected.length;
			if (route !== "pyramidal-knowledge") {
				await assert.rejects(ask(endpoint, [], signal, { ...available, knowledgeRead: true }), /outside this secondary route/u);
				await assert.rejects(ask(endpoint, [], signal, { ...available, knowledgeWrite: true }), /outside this secondary route/u);
			}
			await assert.rejects(ask(endpoint, [], signal, { ...available, question: true }), /outside this secondary route/u);
			await assert.rejects(ask(endpoint, [], signal, { ...available, ...unavailable }), /outside this secondary route/u);
			// This represents a caller adding an unknown gate through a future integration.
			const extra = { ...available, operatorOnly: true } satisfies AvailableTools & { operatorOnly: boolean };
			await assert.rejects(ask(endpoint, [], signal, extra), /outside this secondary route/u);
			assert.equal(projected.length, before);
			await ask(endpoint, [], signal, available);
			assert.deepEqual(projected.at(-1), [...expected]);
		}
		if (failure) throw failure;
	} finally {
		server.closeAllConnections();
		await new Promise<void>(resolve => server.close(() => resolve()));
	}
});
