import { Type } from "typebox";
import {
  checked,
  captureTool,
  type FixtureTool,
  registeredTool,
  toolContext,
} from "../../fixtures/pi.ts";
// Run only as an explicit test extension in a clean base Pi RPC session.
import assert from "node:assert/strict";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import websearch from "../../../extensions/tools/web/websearch.ts";
import status from "../../../extensions/tools/status.ts";
import { HarmonyError } from "../../../src/transport/request.ts";

export default function (pi: ExtensionAPI) {
  const tools = new Map<string, FixtureTool>();
  const testApi: ExtensionAPI = {
    ...pi,
    registerTool(tool) {
      tools.set(tool.name, captureTool(tool));
      pi.registerTool(tool);
    },
  };
  websearch(testApi);
  status(testApi);
  pi.on("session_start", async (_event, base) => {
    const ctx = toolContext(base);
    try {
      const ready = await registeredTool(tools, "harmony_status").execute(
        "status",
        {},
        undefined,
        undefined,
        ctx,
      );
      assert.equal(
        checked(Type.Object({ ready: Type.Boolean() }), ready.details).ready,
        true,
      );
      let approve = false;
      const pages: string[] = [];
      const operator = {
        ...ctx,
        hasUI: true,
        abort() {
          assert.fail("Cancellation must reach the agent.");
        },
        ui: {
          ...ctx.ui,
          async select(title: string, options: string[]) {
            pages.push(title);
            return approve ? options.at(-1) : options[0];
          },
        },
      };
      const run = (query: string, signal?: AbortSignal, context = operator) =>
        registeredTool(tools, "harmony_websearch").execute(
          "test-call",
          { query },
          signal,
          undefined,
          context,
        );
      await assert.rejects(
        run("must not leave Pi", undefined, { ...operator, hasUI: false }),
        /requires an interactive/,
      );
      await assert.rejects(
        run("must not leave Pi"),
        /operator cancelled.*No query was sent/,
      );
      approve = true;
      const response = await run("  Rust 🦀  ");
      assert.match(pages.at(-1) ?? "", /firecrawl[\s\S]*Query: "Rust 🦀"/u);
      const item = response.content[0];
      assert.ok(item?.type === "text");
      assert.match(item.text, /<https:\/\/example.org\/rust>/);
      assert.deepEqual(response.details, {
        provider: "firecrawl",
        trust: "untrusted_external",
        truncated: false,
        results: [
          {
            url: "https://example.org/rust",
            title: "Rust [notes]",
            snippet: "Fixture excerpt",
          },
        ],
      });
      assert.deepEqual((await run("empty")).details, {
        provider: "firecrawl",
        trust: "untrusted_external",
        truncated: false,
        results: [],
      });
      await assert.rejects(
        run("limit"),
        (error) =>
          error instanceof HarmonyError &&
          error.code === "rate_limited" &&
          error.id === "test-call" &&
          error.retryAfterSeconds === 23,
      );
      await assert.rejects(
        run("cancel", AbortSignal.abort()),
        (error: Error) => error.name === "AbortError",
      );
      const controller = new AbortController();
      const waiting = run("wait", controller.signal);
      const timer = setTimeout(() => controller.abort(), 150);
      try {
        await assert.rejects(
          waiting,
          (error: Error) => error.name === "AbortError",
        );
      } finally {
        clearTimeout(timer);
      }
      await assert.rejects(run("oversize"), /exceeds 65536 bytes/);
      console.log(
        "Base Pi → Harmony JSONL fixture: status, sources, empty, structured error, cancellation and byte cap OK",
      );
      process.exit(0);
    } catch (error) {
      console.error(error);
      process.exit(1);
    }
  });
}
