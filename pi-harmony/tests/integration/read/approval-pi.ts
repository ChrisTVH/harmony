import {
  captureTool,
  type FixtureTool,
  fixtureModel,
  registeredTool,
  toolContext,
} from "../../fixtures/pi.ts";
// Run in a disposable Pi workspace with a matching Harmony binary.
import assert from "node:assert/strict";
import { writeFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  projectReadDelivery,
  sanitizeReadError,
  WITHHELD,
} from "../../../src/read/delivery.ts";
import installRead from "../../../extensions/tools/read.ts";
import { registerQuestion } from "../../../extensions/tools/question.ts";

export default function (pi: ExtensionAPI): void {
  const tools = new Map<string, FixtureTool>();
  const register: ExtensionAPI = {
    ...pi,
    registerTool(tool) {
      tools.set(tool.name, captureTool(tool));
    },
  };
  installRead(register);
  registerQuestion(register);
  pi.on("session_start", async (_event, ctx) => {
    const file = join(ctx.cwd, "read-approval-fixture.txt");
    let made = false;
    let status = 1;
    try {
      writeFileSync(file, "apricot fixture\n", { flag: "wx" });
      made = true;
      process.env.HARMONY_PERMISSION_RULES = JSON.stringify({
        rules: [
          {
            action: "read",
            resource: "read-approval-fixture.txt",
            effect: "ask",
          },
          { action: "question", resource: "operator", effect: "ask" },
        ],
      });
      let mode: "reject" | "approve" | "change" = "reject";
      let dialogs = 0;
      let confirms = 0;
      const operator = toolContext(ctx, {
        hasUI: true,
        model: fixtureModel("approved-text", ["text"]),
        ui: {
          ...ctx.ui,
          async select(
            title: string,
            options: string[],
            opts?: { timeout?: number; blockedKind?: string },
          ) {
            dialogs++;
            assert.equal(opts?.timeout, undefined);
            assert.equal(opts?.blockedKind, "permission");
            assert.doesNotMatch(title, /apricot fixture|changed after review/);
            if (mode === "reject") return "Cancel";
            if (options.includes("Next page")) return "Next page";
            assert.ok(options.includes("Read this file once"));
            if (mode === "change")
              writeFileSync(file, "changed after review\n");
            return "Read this file once";
          },
        },
      });
      // Inject a malformed runtime reply across the otherwise typed Pi UI boundary.
      Object.defineProperty(operator.ui, "confirm", {
        value: async () => {
          confirms++;
          return "invalid confirmation";
        },
      });
      const read = (context = operator, path = "read-approval-fixture.txt") =>
        registeredTool(tools, "harmony_read").execute(
          "file",
          { path, limit: 1 },
          undefined,
          undefined,
          context,
        );
      const scope = process.env.HARMONY_REQUIRE_READ_ROOT;
      process.env.HARMONY_REQUIRE_READ_ROOT = "1";
      try {
        await assert.rejects(read(operator, file), (error: Error) => {
          const result = sanitizeReadError({
            role: "toolResult",
            toolName: "harmony_read",
            isError: true,
            content: [{ type: "text", text: error.message }],
          });
          assert.equal(
            result?.details.harmony_read_diagnostic,
            "workspace_required",
          );
          assert.match(
            result?.content[0]?.text ?? "",
            /no file approval was requested/,
          );
          return true;
        });
        assert.equal(
          dialogs,
          0,
          "an unconfigured workspace must not offer consent",
        );
      } finally {
        if (scope === undefined) delete process.env.HARMONY_REQUIRE_READ_ROOT;
        else process.env.HARMONY_REQUIRE_READ_ROOT = scope;
      }
      await assert.rejects(
        read({ ...operator, hasUI: false }),
        /permission_required/,
      );
      assert.equal(dialogs, 0);
      await assert.rejects(read(), /read declined/);
      mode = "approve";
      const approved = await read();
      assert.deepEqual(approved.content, [{ type: "text", text: WITHHELD }]);
      const messages = [
        {
          role: "toolResult",
          toolName: "harmony_read",
          toolCallId: "file",
          ...approved,
        },
      ];
      assert.match(
        JSON.stringify(await projectReadDelivery(messages, operator)),
        /apricot fixture/,
      );
      assert.equal(await projectReadDelivery(messages, operator), undefined);
      mode = "change";
      await assert.rejects(read(), /stale_read_review/);

      const before = dialogs;
      const result = await registeredTool(
        tools,
        "harmony_ask_question",
      ).execute(
        "question",
        { question: "Which colour?", options: ["Red", "Blue"] },
        undefined,
        undefined,
        operator,
      );
      assert.deepEqual(result.details, { status: "cancelled" });
      assert.equal(confirms, 1);
      assert.equal(
        dialogs,
        before,
        "malformed consent must not open a questionnaire",
      );
      console.log(
        "Base Pi → Harmony: exact read approval, cancel, changed file, no UI, and strict Questions consent verified",
      );
      status = 0;
    } catch (error) {
      console.error(error);
    } finally {
      if (made) unlinkSync(file);
    }
    process.exit(status);
  });
}
