import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "bun:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { scopedSecondaryMcpListing } from "../../../src/agents/delegation/scoped-mcp-listing.ts";
import { scopedSecondaryMcp } from "../../../src/agents/delegation/scoped-mcp.ts";
import { runScenario, unavailable, waitForJob } from "./scenario.ts";

const toolName = "harmony_read_mcp_resource";
const server = "manual";
const uri = "docs://manual/start";
const text = "SYNTHETIC_ONLY_APPROVED_MCP_TEXT";
const report = "SYNTHETIC_APPROVED_MCP_REPORT";
const start = {
  action: "start",
  agent: "worker",
  prompt: "Read the assigned manual.",
};
const delegate = { action: "delegate", resource: "*", effect: "ask" };
const permission = {
  action: "mcp.resource.read",
  resource: server + ":" + uri,
  effect: "ask",
};
const policy = {
  profile: "primary",
  secondary_baseline: "workspace",
  profiles: {
    primary: [delegate],
    workspace: [permission],
    worker: [delegate, permission],
  },
};
const profiles = (port: number) => [
  {
    id: "worker",
    question: false,
    files: [],
    permission_profile: "worker",
    mcp_resources: [{ server, port, uri }],
  },
];
const definition =
  "---\nrole: secondary\nname: Worker\ndescription: Read the manual.\npermission_profile: worker\n---\nUse approved tools.";
const prepare = ({ agents }: { agents: string }) =>
  writeFile(join(agents, "worker.md"), definition);
const answer = (content: string) => ({
  finish_reason: "stop",
  message: { role: "assistant", content },
});
const call = (id: number, requested = uri) => ({
  finish_reason: "tool_calls",
  message: {
    role: "assistant",
    content: null,
    tool_calls: [
      {
        id: "mcp-" + id,
        type: "function",
        function: {
          name: toolName,
          arguments: JSON.stringify({ server, uri: requested }),
        },
      },
    ],
  },
});

async function withServer(
  run: (port: number, calls: string[]) => Promise<void>,
  redirect = false,
) {
  const calls: string[] = [];
  let failure: unknown;
  const fixture = createServer(async (req, res) => {
    try {
      assert.equal(req.method, "POST");
      assert.equal(req.url, "/mcp");
      for (const header of ["authorization", "cookie", "mcp-session-id"])
        assert.equal(req.headers[header], undefined);
      const { jsonrpc, id, method, params } = JSON.parse(
        Buffer.concat(await Array.fromAsync(req)).toString("utf8"),
      );
      assert.equal(jsonrpc, "2.0");
      calls.push(method);
      if (redirect) {
        res.writeHead(302, { location: "/wrong" }).end();
        return;
      }
      switch (method) {
        case "initialize":
          assert.deepEqual(params.capabilities, {});
          res.writeHead(200, { "content-type": "application/json" }).end(
            JSON.stringify({
              jsonrpc,
              id,
              result: {
                protocolVersion: params.protocolVersion,
                capabilities: { resources: {} },
                serverInfo: { name: "fixture", version: "1" },
                instructions: "NOT_FOR_WORKER",
              },
            }),
          );
          return;
        case "notifications/initialized":
          res.writeHead(202).end();
          return;
        case "resources/list":
          assert.equal(params, undefined);
          res.writeHead(200, { "content-type": "application/json" }).end(
            JSON.stringify({
              jsonrpc,
              id,
              result: {
                resources: [
                  {
                    uri: "docs://manual/not-assigned",
                    name: "SYNTHETIC_PRIVATE_MCP_TITLE",
                    mimeType: "text/plain",
                  },
                  {
                    uri,
                    name: "SYNTHETIC_PRIVATE_MCP_METADATA",
                    mimeType: "text/plain; charset=utf-8",
                  },
                  { uri, name: "duplicate" },
                  {
                    uri: "docs://manual/binary",
                    name: "binary",
                    mimeType: "application/octet-stream",
                  },
                  {
                    uri: "docs://manual/binary",
                    name: "conflicting MIME hint",
                    mimeType: "text/plain",
                  },
                  { uri: "docs://manual/malformed", mimeType: "text/plain" },
                ],
                nextCursor: "SYNTHETIC_PRIVATE_MCP_CURSOR",
              },
            }),
          );
          return;
        case "resources/read":
          assert.deepEqual(params, { uri });
          res.writeHead(200, { "content-type": "application/json" }).end(
            JSON.stringify({
              jsonrpc,
              id,
              result: {
                contents: [
                  {
                    uri,
                    mimeType: "text/plain; charset=UTF-8",
                    text,
                    _meta: { note: "NOT_FOR_WORKER" },
                  },
                ],
              },
            }),
          );
          return;
        default:
          assert.fail("Unexpected MCP method.");
      }
    } catch (error) {
      failure ??= error;
      res.writeHead(500).end();
    }
  });
  try {
    fixture.listen(0, "127.0.0.1");
    await once(fixture, "listening");
    const address = fixture.address();
    assert.ok(address && typeof address === "object");
    await run(address.port, calls);
    if (failure) throw failure;
  } finally {
    await new Promise<void>((resolve) => fixture.close(() => resolve()));
  }
}

test.skipIf(unavailable)(
  "saved secondary MCP resource is exact, reviewed, and never replayed",
  () =>
    withServer(async (port, calls) => {
      let step = 0,
        session = "";
      const followup = "Respond without the earlier manual.";
      const outcome = await runScenario({
        profiles: profiles(port),
        policy,
        prepare,
        mcp: {},
        savedEffect: true,
        workerChoice(raw) {
          assert.doesNotMatch(
            raw,
            /NOT_FOR_WORKER|http:\/\/127\.0\.0\.1:\d+\/mcp/u,
          );
          const body = JSON.parse(raw);
          switch (step++) {
            case 0:
              assert.ok(
                body.tools.some(
                  (entry: { function: { name: string } }) =>
                    entry.function.name === toolName,
                ),
              );
              return call(step, "docs://manual/unassigned");
            case 1:
              assert.equal(calls.length, 0);
              assert.equal(
                JSON.parse(body.messages.at(-1).content).status,
                "mcp_resource_not_assigned",
              );
              return call(step);
            case 2:
              assert.deepEqual(JSON.parse(body.messages.at(-1).content), {
                kind: "untrusted_mcp_resource",
                server,
                uri,
                text,
              });
              return answer(report);
            case 3:
              assert.deepEqual(body.messages.slice(1), [
                { role: "user", content: followup },
              ]);
              assert.doesNotMatch(raw, new RegExp(report + "|" + text));
              return answer("Followup verified.");
            default:
              return assert.fail("Unexpected worker turn.");
          }
        },
        steps: [
          () => start,
          (previous) => {
            session = JSON.parse(previous).session_id;
            assert.ok(session);
            return waitForJob(previous);
          },
          (previous) => {
            assert.match(previous, new RegExp(report));
            return { ...start, prompt: followup, session_id: session };
          },
          waitForJob,
          (previous) => {
            assert.match(previous, /Followup verified/u);
          },
        ],
        async verify(_cwd, sessions) {
          const journal = await readFile(
            join(sessions, "children", session, "1.completed.jsonl"),
            "utf8",
          );
          assert.match(journal, new RegExp(report));
          assert.doesNotMatch(journal, new RegExp("resources/read|" + text));
        },
      });
      assert.equal(outcome.calls, 4);
      assert.deepEqual(calls, [
        "initialize",
        "notifications/initialized",
        "resources/read",
      ]);
    }),
  100_000,
);

for (const mode of ["decline-text", "revoked", "redirect"] as const) {
  test.skipIf(unavailable)(
    "secondary MCP does not deliver text when " + mode,
    () =>
      withServer(async (port, calls) => {
        let step = 0;
        await runScenario({
          profiles: profiles(port),
          policy,
          prepare,
          mcp:
            mode === "decline-text"
              ? { share: false }
              : mode === "revoked"
                ? {
                    beforeRead: (agents) =>
                      writeFile(
                        join(agents, "worker.md"),
                        definition + " New guidance.",
                      ),
                  }
                : {},
          workerChoice(raw) {
            assert.doesNotMatch(raw, new RegExp(text));
            if (step++ === 0) return call(step);
            assert.notEqual(mode, "revoked");
            assert.equal(step, 2);
            assert.equal(
              JSON.parse(JSON.parse(raw).messages.at(-1).content).status,
              mode === "redirect"
                ? "mcp_resource_unavailable"
                : "mcp_text_not_approved",
            );
            return answer("No resource shared.");
          },
          steps: [
            () => ({ ...start, ephemeral: true }),
            waitForJob,
            (previous) => {
              assert.match(
                previous,
                mode === "revoked"
                  ? /operation refused/u
                  : /No resource shared/u,
              );
            },
          ],
        });
        assert.deepEqual(
          calls,
          mode === "revoked"
            ? []
            : mode === "redirect"
              ? ["initialize"]
              : ["initialize", "notifications/initialized", "resources/read"],
        );
      }, mode === "redirect"),
    80_000,
  );
}

const codeRule = {
  action: "code.execute",
  resource: "secondary",
  effect: "ask",
};
const compositionPolicy = {
  ...policy,
  profiles: {
    primary: [delegate],
    workspace: [permission, codeRule],
    worker: [delegate, permission, codeRule],
  },
};
const compositionProfiles = (port: number) =>
  profiles(port).map((profile) => ({ ...profile, code_mode: true }));
const program = `
	const catalog = ALL_TOOLS.map(tool => tool.name);
	let unassignedRejected = false, limitReached = false;
	try { await tools.harmony_read_mcp_resource({server: "manual", uri: "docs://manual/unassigned"}); }
	catch { unassignedRejected = true; }
	const snapshot = await tools.harmony_read_mcp_resource({server: "manual", uri: "docs://manual/start"});
	try { await tools.harmony_read_mcp_resource({server: "manual", uri: "docs://manual/start"}); }
	catch { limitReached = true; }
	return {catalog, unassignedRejected, limitReached, wordCount: snapshot.split("_").length};
`;
const script = (id: number, code = program) => ({
  finish_reason: "tool_calls",
  message: {
    role: "assistant",
    content: null,
    tool_calls: [
      {
        id: "script-" + id,
        type: "function",
        function: {
          name: "harmony_execute",
          arguments: JSON.stringify({ code }),
        },
      },
    ],
  },
});
const mcpMethods = [
  "initialize",
  "notifications/initialized",
  "resources/read",
];

test.skipIf(unavailable)(
  "secondary Code Mode uses the approved MCP snapshot without another request or later replay",
  () =>
    withServer(async (port, calls) => {
      let step = 0,
        session = "";
      const followup = "Check which local script inputs are available now.";
      const outcome = await runScenario({
        profiles: compositionProfiles(port),
        policy: compositionPolicy,
        prepare,
        codeMode: true,
        mcp: {},
        savedEffect: true,
        workerChoice(raw) {
          const body = JSON.parse(raw);
          switch (step++) {
            case 0:
              return call(step);
            case 1:
              assert.deepEqual(calls, mcpMethods);
              assert.equal(JSON.parse(body.messages.at(-1).content).text, text);
              return script(step);
            case 2: {
              assert.deepEqual(calls, mcpMethods);
              const output = JSON.parse(body.messages.at(-1).content);
              assert.equal(output.ok, true, output.text);
              assert.deepEqual(JSON.parse(output.text.split("\n").at(-1)), {
                catalog: [toolName],
                unassignedRejected: true,
                limitReached: true,
                wordCount: text.split("_").length,
              });
              return answer(report);
            }
            case 3:
              assert.deepEqual(body.messages.slice(1), [
                { role: "user", content: followup },
              ]);
              assert.doesNotMatch(raw, new RegExp(text + "|" + report));
              return script(step, "return ALL_TOOLS.map(tool => tool.name);");
            case 4: {
              assert.doesNotMatch(raw, new RegExp(text + "|" + report));
              const output = JSON.parse(body.messages.at(-1).content);
              assert.equal(output.ok, true, output.text);
              assert.deepEqual(JSON.parse(output.text.split("\n").at(-1)), []);
              return answer("Followup had no earlier MCP snapshot.");
            }
            default:
              return assert.fail("Unexpected worker request.");
          }
        },
        steps: [
          () => start,
          (previous) => {
            session = JSON.parse(previous).session_id;
            assert.ok(session);
            return waitForJob(previous);
          },
          (previous) => {
            assert.match(previous, new RegExp(report));
            return { ...start, prompt: followup, session_id: session };
          },
          waitForJob,
          (previous) => {
            assert.match(previous, /no earlier MCP snapshot/u);
          },
        ],
      });
      assert.equal(outcome.calls, 5);
      assert.deepEqual(calls, mcpMethods);
    }),
  100_000,
);

test.skipIf(unavailable)(
  "secondary Code Mode has no MCP input when text review is declined",
  () =>
    withServer(async (port, calls) => {
      let step = 0;
      await runScenario({
        profiles: compositionProfiles(port),
        policy: compositionPolicy,
        prepare,
        codeMode: true,
        mcp: { share: false },
        workerChoice(raw) {
          assert.doesNotMatch(raw, new RegExp(text));
          const body = JSON.parse(raw);
          if (step++ === 0) return call(step);
          if (step === 2) {
            assert.equal(
              JSON.parse(body.messages.at(-1).content).status,
              "mcp_text_not_approved",
            );
            return script(step, "return ALL_TOOLS.map(tool => tool.name);");
          }
          assert.equal(step, 3);
          const output = JSON.parse(body.messages.at(-1).content);
          assert.equal(output.ok, true);
          assert.deepEqual(JSON.parse(output.text.split("\n").at(-1)), []);
          return answer("No MCP input exposed.");
        },
        steps: [
          () => ({ ...start, ephemeral: true }),
          waitForJob,
          (previous) => {
            assert.match(previous, /No MCP input exposed/u);
          },
        ],
      });
      assert.deepEqual(calls, mcpMethods);
    }),
  80_000,
);

test.skipIf(unavailable)(
  "revoking the secondary during script review prevents reuse of the MCP snapshot",
  () =>
    withServer(async (port, calls) => {
      let step = 0,
        definitionPath = "";
      await runScenario({
        profiles: compositionProfiles(port),
        policy: compositionPolicy,
        codeMode: true,
        mcp: {},
        async prepare(paths) {
          definitionPath = join(paths.agents, "worker.md");
          await prepare(paths);
        },
        beforeCodeApproval: () =>
          writeFile(
            definitionPath,
            definition + "\nOperator withdrew this scope.",
          ),
        workerChoice() {
          if (step++ === 0) return call(step);
          assert.equal(step, 2);
          return script(step);
        },
        steps: [
          () => ({ ...start, ephemeral: true }),
          waitForJob,
          (previous) => {
            assert.match(previous, /operation refused/u);
            assert.doesNotMatch(previous, new RegExp(text));
          },
        ],
      });
      assert.equal(step, 2);
      assert.deepEqual(calls, mcpMethods);
    }),
  80_000,
);

test.skipIf(unavailable)(
  "discarding MCP script input clears the copy but retains the report authorization key",
  () =>
    withServer(async (port, calls) => {
      const scope = scopedSecondaryMcp([{ server, uri, port }], true);
      const signal = new AbortController().signal;
      assert.equal(scope.approvedForCode(), undefined);
      await scope.read(
        {} as ExtensionContext,
        "fixture",
        server,
        uri,
        signal,
        async () => {},
        async () => "once",
      );
      const input = scope.approvedForCode();
      assert.ok(input);
      assert.equal(await input.read(signal), text);
      scope.discardCodeInput();
      assert.equal(scope.approvedForCode(), undefined);
      await assert.rejects(input.read(signal), /discarded/u);
      assert.equal(scope.hasDispatch(), true);
      await assert.rejects(
        scope.verify(signal, async (key) => {
          assert.equal(key, server + ":" + uri);
          throw new Error("Scope revoked.");
        }),
        /Scope revoked/u,
      );
      assert.deepEqual(calls, mcpMethods);
    }),
);

test.skipIf(unavailable)(
  "Pi withholds a staged MCP-derived script report after revocation",
  () =>
    withServer(async (port, calls) => {
      let step = 0;
      const outcome = await runScenario({
        profiles: compositionProfiles(port),
        policy: compositionPolicy,
        prepare,
        codeMode: true,
        mcp: {},
        revokeAtDelivery: "worker.md",
        workerChoice(raw) {
          switch (step++) {
            case 0:
              return call(step);
            case 1:
              return script(step);
            case 2:
              assert.equal(
                JSON.parse(JSON.parse(raw).messages.at(-1).content).ok,
                true,
              );
              return answer(report);
            default:
              return assert.fail("Unexpected worker turn.");
          }
        },
        steps: [
          () => ({ ...start, ephemeral: true }),
          waitForJob,
          (previous, raw) => {
            assert.match(previous, /not retained for replay/u);
            assert.doesNotMatch(raw, new RegExp(report + "|" + text));
          },
        ],
      });
      assert.equal(outcome.calls, 3);
      assert.doesNotMatch(outcome.journal, new RegExp(report + "|" + text));
      assert.deepEqual(calls, mcpMethods);
    }),
  80_000,
);

const listTool = "harmony_list_mcp_resources";
const listRule = {
  action: "mcp.resource.list",
  resource: server,
  effect: "ask",
};
const binaryRule = {
  ...permission,
  resource: server + ":docs://manual/binary",
};
const malformedRule = {
  ...permission,
  resource: server + ":docs://manual/malformed",
};
const listingPolicy = {
  ...policy,
  profiles: {
    primary: [delegate],
    workspace: [permission, binaryRule, malformedRule, listRule],
    worker: [delegate, permission, binaryRule, malformedRule, listRule],
  },
};
const listProfiles = (port: number) =>
  profiles(port).map((profile) => ({
    ...profile,
    mcp_list: true,
    mcp_resources: [
      ...profile.mcp_resources,
      { server, uri: "docs://manual/binary", port },
      { server, uri: "docs://manual/malformed", port },
    ],
  }));
const listCall = (id: number, hostname = server) => ({
  finish_reason: "tool_calls",
  message: {
    role: "assistant",
    content: null,
    tool_calls: [
      {
        id: "list-" + id,
        type: "function",
        function: {
          name: listTool,
          arguments: JSON.stringify({ server: hostname }),
        },
      },
    ],
  },
});

test.skipIf(unavailable)(
  "a secondary lists only assigned text resource URIs and still needs a separate read review",
  () =>
    withServer(async (port, calls) => {
      let step = 0;
      const outcome = await runScenario({
        profiles: listProfiles(port),
        policy: listingPolicy,
        mcp: {},
        prepare,
        workerChoice(raw) {
          assert.doesNotMatch(raw, /SYNTHETIC_PRIVATE_MCP|not-assigned/u);
          const body = JSON.parse(raw);
          switch (step++) {
            case 0:
              assert.ok(
                body.tools.some(
                  (entry: { function: { name: string } }) =>
                    entry.function.name === listTool,
                ),
              );
              return listCall(step, "unassigned");
            case 1:
              assert.deepEqual(calls, []);
              assert.equal(
                JSON.parse(body.messages.at(-1).content).status,
                "mcp_server_not_assigned",
              );
              return listCall(step);
            case 2:
              assert.deepEqual(calls, [
                "initialize",
                "notifications/initialized",
                "resources/list",
              ]);
              assert.deepEqual(JSON.parse(body.messages.at(-1).content), {
                kind: "untrusted_mcp_resource_listing",
                server,
                uris: [uri],
                scope: "first_page_only",
              });
              assert.doesNotMatch(raw, new RegExp(text));
              return call(step);
            case 3:
              assert.equal(JSON.parse(body.messages.at(-1).content).text, text);
              return answer(report);
            default:
              return assert.fail("Unexpected worker turn.");
          }
        },
        steps: [
          () => ({ ...start, ephemeral: true }),
          waitForJob,
          (previous) => {
            assert.match(previous, new RegExp(report));
          },
        ],
      });
      assert.equal(outcome.calls, 4);
      assert.deepEqual(calls, [
        "initialize",
        "notifications/initialized",
        "resources/list",
        ...mcpMethods,
      ]);
    }),
  90_000,
);

test.skipIf(unavailable)(
  "revoking an MCP listing at review prevents any request",
  () =>
    withServer(async (port, calls) => {
      let reviewed = false;
      const outcome = await runScenario({
        profiles: listProfiles(port),
        policy: listingPolicy,
        prepare,
        mcp: {
          beforeList: async (agents) => {
            reviewed = true;
            await writeFile(
              join(agents, "worker.md"),
              definition + "\nOperator withdrew this scope.",
            );
          },
        },
        workerChoice() {
          return listCall(1);
        },
        steps: [
          () => ({ ...start, ephemeral: true }),
          waitForJob,
          (previous) => {
            assert.match(previous, /operation refused/u);
          },
        ],
      });
      assert.equal(outcome.calls, 1);
      assert.equal(reviewed, true);
      assert.deepEqual(calls, []);
    }),
  75_000,
);

test.skipIf(unavailable)(
  "a listing-derived report cannot be delivered after its authority is withdrawn",
  () =>
    withServer(async (port, calls) => {
      const listingReport = "SYNTHETIC_LISTING_DERIVED_REPORT";
      let step = 0;
      const outcome = await runScenario({
        profiles: listProfiles(port),
        policy: listingPolicy,
        mcp: {},
        prepare,
        revokeAtDelivery: "worker.md",
        workerChoice(raw) {
          if (step++ === 0) return listCall(step);
          assert.equal(step, 2);
          assert.deepEqual(
            JSON.parse(JSON.parse(raw).messages.at(-1).content).uris,
            [uri],
          );
          return answer(listingReport);
        },
        steps: [
          () => ({ ...start, ephemeral: true }),
          waitForJob,
          (previous, raw) => {
            assert.match(previous, /not retained for replay/u);
            assert.doesNotMatch(raw, new RegExp(listingReport));
          },
        ],
      });
      assert.equal(outcome.calls, 2);
      assert.doesNotMatch(outcome.journal, new RegExp(listingReport));
      assert.deepEqual(calls, [
        "initialize",
        "notifications/initialized",
        "resources/list",
      ]);
    }),
  75_000,
);

const listingInputTool = "harmony_read_mcp_listing";
const listingMethods = [
  "initialize",
  "notifications/initialized",
  "resources/list",
];
const listingCompositionPolicy = {
  ...listingPolicy,
  profiles: {
    ...listingPolicy.profiles,
    workspace: [...listingPolicy.profiles.workspace, codeRule],
    worker: [...listingPolicy.profiles.worker, codeRule],
  },
};
const listingCompositionProfiles = (port: number) =>
  listProfiles(port).map((profile) => ({ ...profile, code_mode: true }));
const listingScript = `
	const names = ALL_TOOLS.map(tool => tool.name);
	const listing = JSON.parse(await tools.harmony_read_mcp_listing({server: "manual"}));
	const body = await tools.harmony_read_mcp_resource({server: "manual", uri: listing.uris[0]});
	let limitReached = false;
	try { await tools.harmony_read_mcp_listing({server: "manual"}); } catch { limitReached = true; }
	return { names, listing, wordCount: body.split("_").length, limitReached };
`;

test.skipIf(unavailable)(
  "secondary Code Mode composes only shared MCP listing and resource text without new requests or replay",
  () =>
    withServer(async (port, calls) => {
      let step = 0,
        session = "";
      const followup =
        "Check that the previous listing is no longer available.";
      const outcome = await runScenario({
        profiles: listingCompositionProfiles(port),
        policy: listingCompositionPolicy,
        prepare,
        codeMode: true,
        mcp: {},
        savedEffect: true,
        workerChoice(raw) {
          assert.doesNotMatch(raw, /SYNTHETIC_PRIVATE_MCP|not-assigned/u);
          const body = JSON.parse(raw);
          switch (step++) {
            case 0:
              return listCall(step);
            case 1:
              return call(step);
            case 2:
              return script(step, listingScript);
            case 3: {
              assert.deepEqual(calls, [...listingMethods, ...mcpMethods]);
              const output = JSON.parse(body.messages.at(-1).content);
              assert.equal(output.ok, true, output.text);
              assert.deepEqual(JSON.parse(output.text.split("\n").at(-1)), {
                names: [toolName, listingInputTool],
                listing: {
                  kind: "untrusted_mcp_resource_listing",
                  server,
                  uris: [uri],
                  scope: "first_page_only",
                },
                wordCount: text.split("_").length,
                limitReached: true,
              });
              return answer(report);
            }
            case 4:
              assert.deepEqual(body.messages.slice(1), [
                { role: "user", content: followup },
              ]);
              return script(step, "return ALL_TOOLS.map(tool => tool.name);");
            case 5: {
              assert.doesNotMatch(
                JSON.stringify(body.messages.slice(1)),
                /docs:\/\/manual|untrusted_mcp_resource_listing/u,
              );
              const output = JSON.parse(body.messages.at(-1).content);
              assert.equal(output.ok, true, output.text);
              assert.deepEqual(JSON.parse(output.text.split("\n").at(-1)), []);
              return answer("No previous listing was available.");
            }
            default:
              return assert.fail("Unexpected worker request.");
          }
        },
        steps: [
          () => start,
          (previous) => {
            session = JSON.parse(previous).session_id;
            assert.ok(session);
            return waitForJob(previous);
          },
          (previous) => {
            assert.match(previous, new RegExp(report));
            return { ...start, prompt: followup, session_id: session };
          },
          waitForJob,
          (previous) => {
            assert.match(previous, /No previous listing/u);
          },
        ],
        verify: async (_cwd, sessions) => {
          const journal = await readFile(
            join(sessions, "children", session, "1.completed.jsonl"),
            "utf8",
          );
          assert.doesNotMatch(
            journal,
            /docs:\/\/manual|untrusted_mcp_resource_listing|harmony_read_mcp_listing/u,
          );
        },
      });
      assert.equal(outcome.calls, 6);
      assert.deepEqual(calls, [...listingMethods, ...mcpMethods]);
    }),
  105_000,
);

test.skipIf(unavailable)(
  "revoking MCP listing authority during script review withholds the shared listing",
  () =>
    withServer(async (port, calls) => {
      let step = 0,
        reviewed = false;
      let worker = "";
      const outcome = await runScenario({
        profiles: listingCompositionProfiles(port),
        policy: listingCompositionPolicy,
        codeMode: true,
        mcp: {},
        async prepare(paths) {
          worker = join(paths.agents, "worker.md");
          await prepare(paths);
        },
        async beforeCodeApproval() {
          reviewed = true;
          await writeFile(
            worker,
            definition.replace(
              "\n---\n",
              '\ndeny: [{"action":"mcp.resource.list","resource":"manual"}]\n---\n',
            ),
          );
        },
        workerChoice() {
          if (step++ === 0) return listCall(step);
          assert.equal(step, 2);
          return script(
            step,
            'return await tools.harmony_read_mcp_listing({server: "manual"});',
          );
        },
        steps: [
          () => ({ ...start, ephemeral: true }),
          waitForJob,
          (previous, raw) => {
            assert.match(previous, /operation refused/u);
            assert.doesNotMatch(
              raw,
              /docs:\/\/manual|untrusted_mcp_resource_listing/u,
            );
          },
        ],
      });
      assert.equal(reviewed, true);
      assert.equal(outcome.calls, 2);
      assert.deepEqual(calls, listingMethods);
    }),
  80_000,
);

test.skipIf(unavailable)(
  "discarding a filtered listing revokes existing readers but preserves the delivery check",
  () =>
    withServer(async (port, calls) => {
      const scope = scopedSecondaryMcpListing([{ server, uri, port }], true);
      const signal = new AbortController().signal;
      assert.equal(scope.approvedForCode(), undefined);
      const receipt = await scope.list(
        {} as ExtensionContext,
        "fixture",
        server,
        signal,
        async () => {},
        async () => "once",
      );
      const input = scope.approvedForCode();
      assert.ok(input);
      assert.equal(input.server, server);
      assert.deepEqual(JSON.parse(await input.read(signal)), receipt);
      await assert.rejects(input.read(AbortSignal.abort()), {
        name: "AbortError",
      });
      scope.discardCodeInput();
      assert.equal(scope.approvedForCode(), undefined);
      await assert.rejects(input.read(signal), /discarded/u);
      await assert.rejects(
        scope.verify(signal, async (name, assigned) => {
          assert.equal(name, server);
          assert.deepEqual(assigned, [{ server, uri, port }]);
          throw new Error("Listing scope revoked.");
        }),
        /Listing scope revoked/u,
      );
      assert.deepEqual(calls, listingMethods);
    }),
);
