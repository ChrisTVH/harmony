import assert from "node:assert/strict";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import patch from "../../../extensions/tools/patch.ts";
import readTool from "../../../extensions/tools/read.ts";
import discovery from "../../../extensions/tools/discovery.ts";
import { scriptBroker } from "../../../src/codemode/broker.ts";
import { registerInteraction } from "../../../extensions/host/interaction.ts";
import type { ScratchQuery } from "../../../src/scratch/runtime.ts";
import registerScratch from "../../../extensions/tools/scratch.ts";
import { SCRATCH_TOOL } from "../../../src/scratch/errors.ts";
import {
  captureTool,
  fixtureModel,
  registeredTool,
  toolContext,
  type FixtureTool,
} from "../../fixtures/pi.ts";

export default function (pi: ExtensionAPI): void {
  const hooks = new Map<
    string,
    ((event: object, context: object) => unknown)[]
  >();
  const tools = new Map<string, FixtureTool>();
  const api: ExtensionAPI = {
    ...pi,
    on(event, handler) {
      const listeners = hooks.get(event) ?? [];
      const invoke = (input: object, context: object): unknown =>
        Reflect.apply(handler, undefined, [input, context]);
      listeners.push(invoke);
      hooks.set(event, listeners);
      return () => {
        listeners.splice(listeners.indexOf(invoke), 1);
      };
    },
    registerTool(tool) {
      tools.set(tool.name, captureTool(tool));
      pi.registerTool(tool);
    },
  };
  const query: ScratchQuery = (...args) => scratch.query(...args);
  const broker = scriptBroker(api);
  discovery(broker.host, query);
  readTool(broker.host, query);
  patch(broker.host, query);
  registerInteraction(api);
  const scratch = registerScratch(api, join(process.env.HOME!, "scratch"));
  pi.on("session_start", async (_event, base) => {
    try {
      const ctx = toolContext(base, {
        model: fixtureModel("scratch-test", ["text"]),
      });
      const anotherModel = { ...ctx, model: fixtureModel("other", ["text"]) };
      const path = "/tmp/harmony/tests/result.txt";
      const data = "synthetic-scratch-document";
      const execute = registeredTool(tools, SCRATCH_TOOL).execute;
      const invoke = (id: string, params: unknown, context = ctx) =>
        execute(id, params, undefined, undefined, context);
      const event = async (kind: string, input: object, context = ctx) => {
        const handlers = hooks.get(kind);
        assert.ok(handlers?.length);
        let result: object | undefined;
        for (const handler of handlers) {
          const next = await handler(input, context);
          if (next && typeof next === "object") {
            result = next;
            input = { ...input, ...next };
          }
        }
        return result;
      };
      await assert.rejects(
        invoke("outside", {
          action: "write",
          path: "/tmp/shared.txt",
          text: data,
        }),
        /exact file path/,
      );
      await invoke("write", { action: "write", path, text: data });
      const read = await invoke("read", { action: "read", path });
      assert.doesNotMatch(JSON.stringify(read), /synthetic-scratch-document/);
      const receive = (
        id: string,
        result: object,
        context = ctx,
        toolName = SCRATCH_TOOL,
      ) =>
        event(
          "context",
          {
            type: "context",
            messages: [
              { role: "toolResult", toolName, toolCallId: id, ...result },
            ],
          },
          context,
        );
      assert.match(
        JSON.stringify(await receive("read", read)),
        /synthetic-scratch-document/,
      );
      assert.doesNotMatch(
        JSON.stringify(await receive("read", read)),
        /synthetic-scratch-document/,
      );
      const wrong = await invoke("wrong", { action: "read", path });
      assert.doesNotMatch(
        JSON.stringify(await receive("wrong", wrong, anotherModel)),
        /synthetic-scratch-document/,
      );
      const alias = (tool: string, id: string, args: object) =>
        registeredTool(tools, tool).execute(
          id,
          args,
          undefined,
          undefined,
          ctx,
        );
      await invoke("more", {
        action: "write",
        path: "/tmp/harmony/tests/nested/second.md",
        text: "first\nSecond value\nthird\n",
      });
      for (const [tool, args, expected] of [
        [
          "harmony_read",
          { path, offset: -1, limit: 1 },
          /synthetic-scratch-document/,
        ],
        [
          "harmony_ls",
          { path: "/tmp/harmony/tests/", after: "nested", limit: 1 },
          /result\.txt/,
        ],
        [
          "harmony_find",
          { path: "/tmp/harmony", pattern: "tests/**/*.md" },
          /second\.md/,
        ],
        [
          "harmony_grep",
          {
            path: "/tmp/harmony",
            pattern: "SECOND",
            literal: true,
            ignore_case: true,
            context: 1,
          },
          /Second value.*first.*third/,
        ],
      ] as const) {
        const receipt = await alias(tool, tool, args);
        assert.doesNotMatch(JSON.stringify(receipt), expected);
        assert.match(
          JSON.stringify(await receive(tool, receipt, ctx, tool)),
          expected,
        );
        assert.doesNotMatch(
          JSON.stringify(await receive(tool, receipt, ctx, tool)),
          expected,
        );
      }
      const moved = "/tmp/harmony/tests/moved.md";
      const source = "/tmp/harmony/tests/nested/second.md";
      const patchText = [
        "*** Begin Patch",
        "*** Update File: " + source,
        "*** Move to: " + moved,
        "@@",
        " first",
        "-Second value",
        "+Updated value",
        " third",
        "*** End Patch",
      ].join("\n");
      const previewTool = "harmony_preview_patch";
      const applyTool = "harmony_apply_patch";
      const args = { scope: "scratch", patchText };
      const preview = await alias(previewTool, "patch-preview", args);
      assert.doesNotMatch(
        JSON.stringify(preview),
        /Second value|Updated value/,
      );
      const projected = await receive(
        "patch-preview",
        preview,
        ctx,
        previewTool,
      );
      assert.match(JSON.stringify(projected), /Second value/);
      assert.match(JSON.stringify(projected), /Updated value/);
      const message = (
        projected as { messages: { content: { text: string }[] }[] }
      ).messages[0]!;
      const { revision } = JSON.parse(message.content[0]!.text);
      assert.match(revision, /^[a-f0-9]{64}$/);
      await invoke("change-source", {
        action: "write",
        path: source,
        text: "first\nSecond value\nthird\nextra\n",
      });
      await assert.rejects(
        alias(applyTool, "stale", { ...args, revision }),
        /changed since the preview/,
      );
      await assert.rejects(
        alias(applyTool, "mixed-patch", {
          scope: "scratch",
          patchText: [
            "*** Begin Patch",
            "*** Delete File: " + source,
            "*** Add File: project.txt",
            "+outside",
            "*** End Patch",
          ].join("\n"),
        }),
        /all scratch patch operations/,
      );
      await assert.rejects(
        alias(applyTool, "bad-context", {
          scope: "scratch",
          patchText: [
            "*** Begin Patch",
            "*** Add File: " + moved,
            "+would be partial",
            "*** Update File: " + source,
            "@@",
            "-wrong",
            "+wrong too",
            "*** End Patch",
          ].join("\n"),
        }),
        /context did not match/,
      );
      await assert.rejects(
        invoke("no-partial", { action: "read", path: moved }),
        /not found/,
      );
      const applied = await alias(applyTool, "apply", args);
      assert.match(
        JSON.stringify(await receive("apply", applied, ctx, applyTool)),
        /scratch_patch_applied/,
      );
      await assert.rejects(
        invoke("old-source", { action: "read", path: source }),
        /not found/,
      );
      const readMoved = await alias("harmony_read", "read-move", {
        path: moved,
      });
      assert.match(
        JSON.stringify(
          await receive("read-move", readMoved, ctx, "harmony_read"),
        ),
        /Updated value.*extra/,
      );
      let aborted = false;
      const changedRecipient = {
        ...anotherModel,
        abort() {
          aborted = true;
        },
      };
      assert.deepEqual(
        await event(
          "before_provider_request",
          { payload: { messages: [] } },
          changedRecipient,
        ),
        {},
      );
      assert.equal(aborted, true);
      const nestedPatch = await event("tool_call", {
        toolName: previewTool,
        toolCallId: "nested-preview",
        parentToolCallId: "parent",
        input: args,
      });
      assert.equal((nestedPatch as { block?: boolean })?.block, true);
      const forbidden = await event("tool_call", {
        toolName: "harmony_find",
        toolCallId: "nested",
        parentToolCallId: "parent",
        input: { path: "/tmp/harmony" },
      });
      assert.equal((forbidden as { block?: boolean })?.block, true);
      await assert.rejects(
        async () =>
          broker.execute(
            "harmony_find",
            "broker",
            {
              path: "/tmp/harmony",
              pattern: "*.txt",
            },
            new AbortController().signal,
            ctx,
          ),
        /not available to Code Mode/,
      );
      const wrongAlias = await alias("harmony_read", "wrong-alias", { path });
      assert.doesNotMatch(
        JSON.stringify(
          await receive(
            "wrong-alias",
            wrongAlias,
            anotherModel,
            "harmony_read",
          ),
        ),
        /synthetic-scratch-document/,
      );
      const revokedAlias = await alias("harmony_read", "revoked-alias", {
        path,
      });
      await event("session_tree", {});
      assert.doesNotMatch(
        JSON.stringify(
          await receive("revoked-alias", revokedAlias, ctx, "harmony_read"),
        ),
        /synthetic-scratch-document/,
      );
      await invoke("recreate", { action: "write", path, text: data });
      assert.deepEqual(await event("cache_warming_decision", {}), {
        action: "stop",
      });
      await assert.rejects(
        alias("harmony_read", "traversal", {
          path: "/tmp/harmony/../elsewhere.txt",
        }),
        /exact file path/,
      );
      await assert.rejects(
        alias("harmony_grep", "regex", { path: "/tmp/harmony", pattern: ".*" }),
        /literal: true/,
      );
      await assert.rejects(
        alias("harmony_find", "glob", {
          path: "/tmp/harmony",
          pattern: "{a,b}",
        }),
        /supports only/,
      );
      await invoke("remove", { action: "remove", path });
      await assert.rejects(
        invoke("missing", { action: "read", path }),
        /not found/,
      );
      await invoke("write-again", { action: "write", path, text: data });
      await event("session_tree", {
        type: "session_tree",
        newLeafId: null,
        oldLeafId: null,
      });
      await assert.rejects(
        invoke("after-tree", { action: "read", path }),
        /not found/,
      );
      await invoke("write-before-reload", {
        action: "write",
        path,
        text: data,
      });
      await event("session_shutdown", {
        type: "session_shutdown",
        reason: "reload",
      });
      await event("session_start", { type: "session_start", reason: "reload" });
      await assert.rejects(
        invoke("after-reload", { action: "read", path }),
        /not found/,
      );
      console.log(
        "Pi virtual scratch is bounded, private and cleared on branch changes",
      );
      process.exit(0);
    } catch (error) {
      console.error(error);
      process.exit(1);
    }
  });
}
