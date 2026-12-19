import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerHarmonyCommands } from "../../../src/commands/router.ts";
import { readAsideSources } from "../../../src/tui/aside/sources.ts";
import goals from "../../../extensions/tools/goals.ts";

export default async function (pi: ExtensionAPI): Promise<void> {
  registerHarmonyCommands(pi, [
    {
      group: "fixture",
      action: "test",
      description: "Fixture",
      async run() {},
    },
  ]);
  let complete: Parameters<
    ExtensionAPI["registerCommand"]
  >[1]["getArgumentCompletions"];
  const host: ExtensionAPI = {
    ...pi,
    registerCommand(name, options) {
      if (name === "goal") complete = options.getArgumentCompletions;
      pi.registerCommand(name, options);
    },
  };
  goals(host);
  pi.registerCommand("goal-fixture-aside", {
    async handler(expected, ctx) {
      const rows =
        readAsideSources(host, { ...ctx, mode: "tui" }).find(
          (section) => section.label === "Goals",
        )?.rows ?? [];
      const ok =
        expected === "empty"
          ? !rows.length
          : rows[0]?.startsWith(expected + " · ");
      ctx.ui.notify(
        ok ? "Verified goal card." : "Unexpected goal card.",
        ok ? "info" : "error",
      );
    },
  });
  pi.registerCommand("goal-fixture-suggestions", {
    async handler(expected, ctx) {
      try {
        assert.ok(complete);
        const attach = await complete("attach ");
        const archive = await complete("archive ");
        const show = await complete("show ");
        if (expected === "open") {
          assert.equal(await complete("attach 1"), null);
          assert.deepEqual(attach, [
            { value: "attach 1", label: "#1", description: "open" },
          ]);
          assert.equal(archive, null);
          assert.deepEqual(show, [
            { value: "show 1", label: "#1", description: "open" },
          ]);
        } else if (expected === "completed") {
          assert.equal(attach, null);
          assert.deepEqual(archive, [
            { value: "archive 1", label: "#1", description: "completed" },
          ]);
        } else {
          assert.equal(attach, null);
          assert.equal(archive, null);
          assert.equal(show, null);
        }
        ctx.ui.notify("Verified scoped goal suggestions.", "info");
      } catch (error) {
        console.error(error);
        ctx.ui.notify("Goal completion fixture failed.", "error");
      }
    },
  });
  pi.registerCommand("goal-fixture-switch-branch", {
    async handler(_args, ctx) {
      pi.appendEntry("goal-fixture-branch", { position: "target" });
      const target = ctx.sessionManager.getLeafId();
      assert.ok(target);
      pi.appendEntry("goal-fixture-branch", { position: "current" });
      const result = await ctx.navigateTree(target, { summarize: false });
      assert.equal(result.cancelled, false);
    },
  });
  const server = createServer(async (request, response) => {
    try {
      console.log("HARMONY_GOAL_PROVIDER_CALLED");
      const body = Buffer.concat(await Array.fromAsync(request)).toString(
        "utf8",
      );
      assert.match(body, /"model":"second"/u);
      assert.match(body, /Check local isolation/u);
      assert.ok(
        !/PRIVATE verify goal replay|Keep goal data local|commit abc123|\/goal(?![\w-])|harmony_goal/u.test(
          body,
        ),
        "Local goal details or commands reached the provider",
      );
      const frame = (content: string, finish_reason: string | null): string =>
        "data: " +
        JSON.stringify({
          id: "fixture",
          object: "chat.completion.chunk",
          created: 1,
          model: "second",
          choices: [
            { index: 0, delta: { role: "assistant", content }, finish_reason },
          ],
        }) +
        "\n\n";
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.end(
        frame("Verified.", null) + frame("", "stop") + "data: [DONE]\n\n",
      );
    } catch (error) {
      console.error(error);
      response.writeHead(500).end("Unexpected provider request");
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  pi.on("session_shutdown", () => {
    server.close();
    server.closeAllConnections();
  });
  pi.registerProvider("harmony-goal-fixture", {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    apiKey: "fixture",
    api: "openai-completions",
    models: ["first", "second"].map((id) => ({
      id,
      name: id,
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 8192,
      maxTokens: 1024,
    })),
  });
}
