import { Type } from "typebox";
import {
  checked,
  captureTool,
  fixtureModel,
  type FixtureTool,
  toolContext,
} from "../../fixtures/pi.ts";
import assert from "node:assert/strict";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerWebfetch } from "../../../extensions/tools/web/webfetch.ts";
import {
  registerPreferences,
  permissive,
} from "../../../src/preferences/operator.ts";
import { request } from "../../../src/transport/request.ts";

export default function (pi: ExtensionAPI) {
  const routes = registerPreferences(pi);
  pi.on("session_start", async (_event, base) => {
    try {
      const calls: Array<[string, unknown]> = [];
      let tool: FixtureTool | undefined;
      let approve = false;
      const guide = "https://example.org/guide";
      const target = "https://docs.example.net/guide";
      let previewUrl = guide;
      let redirect: string | undefined;
      let approveRedirect = false;
      let shown = "";
      const original = fixtureModel("webfetch-original", ["text"]);
      const alternate = fixtureModel("webfetch-alternate", ["text"]);
      let model = original;
      let changeModelAtPreview = false;
      registerWebfetch(
        {
          ...pi,
          registerTool(definition) {
            tool = captureTool(definition);
          },
        },
        async (operation, _cwd, _signal, options) => {
          calls.push([operation, options?.params]);
          assert.equal(operation, "webfetch.prepare");
          if (changeModelAtPreview) model = alternate;
          return {
            url:
              (options?.params as { url: string }).url === target
                ? target
                : previewUrl,
          };
        },
        async (url) => {
          calls.push(["webfetch.get", { url }]);
          if (url === guide && redirect) return { url, redirect_url: redirect };
          return {
            url,
            content_type: "text/html",
            text: '<p>Example <a href="https://links.example.net/related?opaque=fixture">Related reading</a>.</p>',
          };
        },
      );
      const ctx = toolContext(base, {
        cwd: "/tmp",
        hasUI: true,
        abort() {
          assert.fail("Cancellation must reach the agent.");
        },
        ui: {
          ...base.ui,
          async select(title: string, options: string[]) {
            shown = title;
            return (
              title.includes("Follow this HTTPS redirect?")
                ? approveRedirect
                : approve
            )
              ? options.at(-1)
              : options[0];
          },
        },
      });
      Object.defineProperty(ctx, "model", { get: () => model });
      const mode = routes.find((route) => route.action === "mode");
      assert.ok(mode);
      const unexpected = (): never => {
        throw new Error("Unexpected fixture command operation.");
      };
      const commandContext = {
        ...ctx,
        getSystemPromptOptions: unexpected,
        waitForIdle: unexpected,
        newSession: unexpected,
        fork: unexpected,
        navigateTree: unexpected,
        switchSession: unexpected,
        reload: unexpected,
      };
      await mode.run(commandContext, "strict");
      assert.equal(permissive(ctx, "web"), false);
      assert.ok(tool);
      const registered = tool;
      const execute = (context = ctx) =>
        registered.execute(
          "fixture",
          { url: "https://example.org/guide#part", format: "text" },
          undefined,
          undefined,
          context,
        );

      await assert.rejects(execute({ ...ctx, hasUI: false }), /interactive/);
      assert.equal(calls.length, 0);
      await assert.rejects(
        execute(),
        /operator cancelled.*No request was sent/,
      );
      assert.deepEqual(
        calls.map(([operation]) => operation),
        ["webfetch.prepare"],
      );
      assert.match(shown, /https:\/\/example\.org\/guide/);
      assert.doesNotMatch(shown, /#part/);
      approve = true;
      const result = await execute();
      assert.deepEqual(calls.at(-1), [
        "webfetch.get",
        { url: "https://example.org/guide" },
      ]);
      const content = JSON.stringify(result.content);
      assert.match(content, /External evidence only/);
      assert.match(content, /Related reading/);
      assert.doesNotMatch(
        JSON.stringify(result),
        /links\.example\.net|opaque=fixture/,
      );
      assert.deepEqual(
        calls.map(([operation]) => operation),
        ["webfetch.prepare", "webfetch.prepare", "webfetch.get"],
      );
      assert.equal(
        checked(Type.Object({ trust: Type.String() }), result.details).trust,
        "untrusted_external",
      );
      previewUrl = "https://example.org/other";
      await assert.rejects(execute(), /did not match/);
      assert.equal(calls.filter(([op]) => op === "webfetch.get").length, 1);
      previewUrl = guide;
      shown = "";
      changeModelAtPreview = true;
      await assert.rejects(execute(), /original web fetch scope changed/);
      assert.equal(
        shown,
        "",
        "an old preview cannot ask the operator in a different model scope",
      );
      assert.equal(calls.filter(([op]) => op === "webfetch.get").length, 1);
      model = original;
      changeModelAtPreview = false;
      redirect = target;
      calls.length = 0;
      await assert.rejects(
        execute(),
        /operator cancelled.*destination was not contacted/,
      );
      assert.match(shown, /From: https:\/\/example\.org\/guide/);
      assert.match(shown, /To: https:\/\/docs\.example\.net\/guide/);
      assert.deepEqual(
        calls.filter(([op]) => op === "webfetch.get"),
        [["webfetch.get", { url: guide }]],
      );
      approveRedirect = true;
      calls.length = 0;
      const rerouted = await execute();
      assert.deepEqual(
        calls.filter(([op]) => op === "webfetch.get"),
        [
          ["webfetch.get", { url: guide }],
          ["webfetch.get", { url: target }],
        ],
      );
      assert.equal(
        checked(Type.Object({ url: Type.String() }), rerouted.details).url,
        target,
      );
      redirect = guide;
      calls.length = 0;
      await assert.rejects(execute(), /redirect loop/);
      assert.deepEqual(
        calls.filter(([op]) => op === "webfetch.get"),
        [["webfetch.get", { url: guide }]],
      );
      await mode.run(commandContext, "permissive");
      assert.equal(permissive(ctx, "web"), true);
      approve = false;
      approveRedirect = false;
      redirect = target;
      calls.length = 0;
      await assert.rejects(
        execute(),
        /operator cancelled.*destination was not contacted/,
      );
      assert.deepEqual(
        calls.filter(([op]) => op === "webfetch.get"),
        [["webfetch.get", { url: guide }]],
      );
      const initialPolicy = process.env.HARMONY_PERMISSION_RULES;
      try {
        process.env.HARMONY_PERMISSION_RULES = JSON.stringify({
          rules: [{ action: "web.fetch", resource: guide, effect: "allow" }],
          hard_deny: [
            { action: "web.fetch", resource: target, effect: "deny" },
          ],
        });
        approve = true;
        approveRedirect = true;
        calls.length = 0;
        shown = "";
        await assert.rejects(
          execute(),
          /blocked by the local permission policy/,
        );
        assert.equal(
          shown,
          "",
          "a denied target must not be offered for approval",
        );
        assert.deepEqual(
          calls.filter(([op]) => op === "webfetch.get"),
          [["webfetch.get", { url: guide }]],
        );
      } finally {
        if (initialPolicy === undefined)
          delete process.env.HARMONY_PERMISSION_RULES;
        else process.env.HARMONY_PERMISSION_RULES = initialPolicy;
      }
      if (process.env.HARMONY_TEST_WEBFETCH_LIVE === "1") {
        let live: FixtureTool | undefined;
        registerWebfetch(
          {
            ...pi,
            registerTool(definition) {
              live = captureTool(definition);
            },
          },
          request,
        );
        assert.ok(live);
        const page = await live.execute(
          "public-fixture",
          { url: "https://www.rfc-editor.org/rfc/rfc8259.html" },
          undefined,
          undefined,
          ctx,
        );
        assert.match(
          JSON.stringify(page.content),
          /JavaScript Object Notation/,
        );
        assert.equal(
          checked(Type.Object({ mode: Type.String() }), page.details).mode,
          "text",
        );
        console.log("Public HTTPS → Rust → Pi HTML text verified");
      }
      console.log(
        "Base Pi → Harmony Web Fetch: approval and exact normalized URL verified",
      );
      process.exit(0);
    } catch (error) {
      console.error(error);
      process.exit(1);
    }
  });
}
