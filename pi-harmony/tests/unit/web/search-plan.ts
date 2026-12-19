import assert from "node:assert/strict";
import { test } from "bun:test";
import { prepareSearch } from "../../../src/web/request-plan.ts";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { captureTool, type FixtureTool } from "../../fixtures/pi.ts";
import { registerWebSearch } from "../../../extensions/tools/web/websearch.ts";
import type { request } from "../../../src/transport/request.ts";

test("Codex is excluded from mediated plans but present for explicit interactive review", async () => {
  const available = [
    { id: "firecrawl", name: "Firecrawl", state: "available" },
    { id: "codex", name: "Codex (Luna)", state: "available" },
  ];
  const requestProviders: typeof request = async (operation) => {
    assert.equal(operation, "websearch.providers");
    return { providers: available };
  };
  const foreground = await prepareSearch(
    "fixture",
    "foreground",
    "/",
    undefined,
    true,
    requestProviders,
  );
  assert.deepEqual(foreground.providers, ["firecrawl", "codex"]);
  const batch = await prepareSearch(
    "fixture",
    "batch",
    "/",
    undefined,
    false,
    requestProviders,
  );
  assert.deepEqual(batch.providers, ["firecrawl"]);
});

test("direct search does not send or deliver a result across a scope change", async () => {
  // All provider calls are stubbed. Change the session at each async boundary.
  for (const boundary of ["providers", "result", "abort"] as const) {
    let leaf = "a",
      queries = 0;
    const controller = new AbortController();
    const ctx = {
      cwd: "/tmp",
      signal: controller.signal,
      hasUI: true,
      sessionManager: { getSessionId: () => "session", getLeafId: () => leaf },
      ui: {
        async select() {
          return "Send this query";
        },
      },
    } as unknown as ExtensionToolContext;
    let registered: FixtureTool | undefined;
    registerWebSearch(
      {
        registerTool(tool) {
          registered = captureTool(tool);
        },
      },
      async (op, _cwd, active) => {
        assert.ok(active);
        if (op === "websearch.providers") {
          if (boundary === "providers") leaf = "changed";
          return {
            providers: [
              { id: "codex", name: "Local fixture", state: "available" },
            ],
          };
        }
        assert.equal(op, "websearch.query");
        queries++;
        if (boundary === "abort") {
          controller.abort();
          assert.equal(active.aborted, true);
        } else leaf = "changed";
        return { provider: "codex", results: [] };
      },
    );
    assert.ok(registered);
    await assert.rejects(
      registered.execute(
        "fixture",
        { query: "fixture" },
        undefined,
        undefined,
        ctx,
      ),
      boundary === "abort"
        ? { name: "AbortError" }
        : /web search scope changed/,
    );
    assert.equal(queries, boundary === "providers" ? 0 : 1);
  }
});
