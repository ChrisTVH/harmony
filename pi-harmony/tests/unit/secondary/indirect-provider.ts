import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "bun:test";
import {
  askSecondary,
  assertIndirectToolNames,
  verifiedSecondaryFor,
  type AvailableTools,
} from "../../../src/agents/delegation/provider.ts";

const closed = { read: false, question: false };
// Explicit test inventory, independent of the production catalogue.
// A new provider gate must be classified here before the suite type-checks.
const allGates = {
  read: true,
  question: true,
  jsonCheck: true,
  knowledgeRead: true,
  knowledgeWrite: true,
  scratch: true,
  liveRead: true,
  patchSyntax: true,
  scopedPatch: true,
  isolatedTerminal: true,
  skill: true,
  webFetch: true,
  webSearch: true,
  codeMode: true,
  mcpResource: true,
  mcpList: true,
  list: true,
  search: true,
} satisfies Required<AvailableTools>;

const routes = {
  "code-model": {},
  "code-worker": {
    patchSyntax: "harmony_check_patch_syntax",
    read: "read_snapshot",
  },
  "pyramidal-report": { patchSyntax: "harmony_check_patch_syntax" },
  "pyramidal-knowledge": {
    knowledgeRead: "read_project_knowledge",
    knowledgeWrite: "write_project_knowledge",
  },
} as const satisfies Record<
  Parameters<typeof verifiedSecondaryFor>[0],
  Partial<Record<keyof AvailableTools, string>>
>;

const checks = Object.entries(routes) as [
  keyof typeof routes,
  Partial<Record<keyof AvailableTools, string>>,
][];
const harmlessUnlisted = {
  "code-model": { name: "read_snapshot", arguments: '{"index":1}' },
  "code-worker": {
    name: "ask_operator",
    arguments: '{"question":"Which fixture?"}',
  },
  "pyramidal-report": {
    name: "read_project_knowledge",
    arguments: '{"resource":"note:fixture"}',
  },
  "pyramidal-knowledge": {
    name: "harmony_check_patch_syntax",
    arguments: '{"patchText":"fixture"}',
  },
} as const;

test("indirect catalogue equality rejects a duplicate even when the declaration count matches", () => {
  const read = "read_project_knowledge",
    write = "write_project_knowledge";
  const expected = new Set([read, write]);
  assert.doesNotThrow(() => assertIndirectToolNames([write, read], expected));
  for (const invalid of [
    [read, read],
    [read],
    [read, write, write],
    [read, "read_snapshot"],
  ]) {
    assert.throws(
      () => assertIndirectToolNames(invalid, expected),
      /does not match this secondary route/u,
    );
  }
});

test("indirect worker requests enforce their own tool ceilings before dispatch", async () => {
  const projected: string[][] = [];
  let failure: unknown;
  let replyTool:
    (typeof harmlessUnlisted)[keyof typeof harmlessUnlisted] | undefined;
  const server = createServer(async (req, res) => {
    try {
      assert.equal(req.headers.authorization, undefined);
      const packet = JSON.parse(
        Buffer.concat(await Array.fromAsync(req)).toString("utf8"),
      );
      const tools: string[] =
        packet.tools?.map(
          (tool: { function: { name: string } }) => tool.function.name,
        ) ?? [];
      projected.push(tools);
      res.writeHead(200, { "Content-Type": "application/json" }).end(
        JSON.stringify({
          model: packet.model,
          choices: [
            replyTool
              ? {
                  finish_reason: "tool_calls",
                  message: {
                    role: "assistant",
                    content: null,
                    tool_calls: [
                      {
                        id: "fixture-call",
                        type: "function",
                        function: replyTool,
                      },
                    ],
                  },
                }
              : {
                  finish_reason: "stop",
                  message: { role: "assistant", content: "Synthetic report" },
                },
          ],
        }),
      );
    } catch (error) {
      failure ??= error;
      res.writeHead(500).end();
    }
  });
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const endpoint = {
      url: "http://127.0.0.1:" + address.port + "/chat/completions",
      label: "fixture",
      model: "fixture",
    };
    const signal = new AbortController().signal;
    assert.throws(
      () =>
        verifiedSecondaryFor(
          "not-a-route" as Parameters<typeof verifiedSecondaryFor>[0],
        ),
      /Unknown indirect/u,
    );
    const assertKnowledgeScope = async (ask: typeof askSecondary) => {
      const before = projected.length;
      await assert.rejects(
        ask(endpoint, [], signal, { ...closed, knowledgeWrite: true }),
        /require scoped reads/u,
      );
      assert.equal(projected.length, before);
      await ask(endpoint, [], signal, { ...closed, knowledgeRead: true });
      assert.deepEqual(projected.at(-1), ["read_project_knowledge"]);
    };
    await assertKnowledgeScope(askSecondary);
    await assertKnowledgeScope(verifiedSecondaryFor("pyramidal-knowledge"));
    for (const [route, allowed] of checks) {
      const ask = verifiedSecondaryFor(route);
      const before = projected.length;
      const gates = Object.keys(allGates) as (keyof AvailableTools)[];
      for (const gate of gates) {
        if (!Object.hasOwn(allowed, gate)) {
          await assert.rejects(
            ask(endpoint, [], signal, { ...closed, [gate]: true }),
            /outside this secondary route/u,
            route + ":" + gate,
          );
        }
      }
      const extra = {
        ...closed,
        operatorOnly: true,
      } satisfies AvailableTools & { operatorOnly: boolean };
      await assert.rejects(
        ask(endpoint, [], signal, extra),
        /outside this secondary route/u,
      );
      const available = Object.assign(
        { ...closed },
        Object.fromEntries(Object.keys(allowed).map((gate) => [gate, true])),
      );
      await assert.rejects(ask(endpoint, [], AbortSignal.abort(), available), {
        name: "AbortError",
      });
      assert.equal(projected.length, before, route);
      await ask(endpoint, [], signal, available);
      assert.deepEqual(projected.at(-1), Object.values(allowed), route);
      await ask(endpoint, [], signal, closed);
      assert.deepEqual(projected.at(-1), [], route);

      replyTool = harmlessUnlisted[route];
      await assert.rejects(
        ask(endpoint, [], signal, available),
        /not offered for this turn/u,
        route,
      );
      assert.deepEqual(projected.at(-1), Object.values(allowed), route);
      replyTool = undefined;
    }
    if (failure) throw failure;
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("indirect cancellation blocks dispatch after admission and withholds a partial response", async () => {
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  let requests = 0;
  const server = createServer(async (_req, res) => {
    requests++;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.write('{"model":"fixture",');
    started.resolve();
    await finish.promise;
    res.end(
      '"choices":[{"finish_reason":"stop","message":{"role":"assistant","content":"discarded"}}]}',
    );
  });
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const endpoint = {
      url: "http://127.0.0.1:" + address.port + "/chat/completions",
      label: "fixture",
      model: "fixture",
    };
    const ask = verifiedSecondaryFor("code-model");
    const before = new AbortController();
    await assert.rejects(
      ask(endpoint, [], before.signal, closed, undefined, () => before.abort()),
      { name: "AbortError" },
    );
    assert.equal(requests, 0);

    const during = new AbortController();
    const rejected = assert.rejects(ask(endpoint, [], during.signal, closed), {
      name: "AbortError",
    });
    await started.promise;
    during.abort();
    finish.resolve();
    await rejected;
    assert.equal(requests, 1);
  } finally {
    finish.resolve();
    server.closeAllConnections();
    if (server.listening)
      await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
