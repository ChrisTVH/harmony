import {
  captureTool,
  type FixtureTool,
  fixtureModel,
  toolContext,
} from "../../fixtures/pi.ts";
// Run in a disposable workspace through Pi base using a matching Harmony binary.
import assert from "node:assert/strict";
import { writeFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { projectReadDelivery, WITHHELD } from "../../../src/read/delivery.ts";
import { registerVisualRead } from "../../../src/read/visual.ts";
import { testPng } from "../../fixtures/read/png.ts";
import { testPdf } from "../../fixtures/read/pdf.ts";

export default function (pi: ExtensionAPI): void {
  let tool: FixtureTool | undefined;
  registerVisualRead({
    ...pi,
    registerTool(definition) {
      tool = captureTool(definition);
    },
  });
  pi.on("session_start", async (_event, ctx) => {
    const fixture = "visual-approval-fixture.png";
    const pdf = "visual-approval-fixture.pdf";
    const png = testPng();
    const cleanup: string[] = [];
    let status = 1;
    let prompts = 0;
    try {
      assert.ok(tool && png.length > 46_080);
      for (const [name, bytes] of [
        [fixture, png],
        [pdf, testPdf(true)],
      ] as const) {
        const path = join(ctx.cwd, name);
        writeFileSync(path, bytes, { flag: "wx" });
        cleanup.push(path);
      }
      process.env.HARMONY_PERMISSION_RULES = JSON.stringify({
        rules: [
          { action: "read", resource: fixture, effect: "ask" },
          { action: "read", resource: pdf, effect: "ask" },
        ],
      });
      let mode: "reject" | "approve" | "change-model" = "reject";
      const vision = fixtureModel("image-a", ["text", "image"]);
      let current = vision;
      const seen: string[] = [];
      const op = toolContext(ctx, {
        hasUI: true,
        ui: {
          ...ctx.ui,
          async select(
            title: string,
            options: string[],
            opts?: { timeout?: number; blockedKind?: string },
          ) {
            assert.equal(opts?.timeout, undefined);
            assert.equal(opts?.blockedKind, "permission");
            seen.push(title);
            if (options.includes("Next page") && mode !== "reject")
              return "Next page";
            prompts++;
            if (mode === "reject") return "Cancel";
            if (mode === "change-model") current = { ...vision, id: "image-b" };
            assert.ok(options.includes("Show this image once"));
            return "Show this image once";
          },
        },
      });
      Object.defineProperty(op, "model", { get: () => current });
      const view = tool;
      const run = async (
        params: { path: string; page?: number; detail?: "high" },
        context = op,
      ) => {
        const result = await view.execute(
          "view",
          params,
          undefined,
          undefined,
          context,
        );
        assert.deepEqual(result.content, [{ type: "text", text: WITHHELD }]);
        const messages = [
          {
            role: "toolResult",
            toolName: "harmony_view",
            toolCallId: "view",
            ...result,
          },
        ];
        const projected = await projectReadDelivery(messages, context);
        assert.ok(projected?.[0]);
        assert.equal(await projectReadDelivery(messages, context), undefined);
        return { ...result, content: projected[0].content };
      };
      await assert.rejects(
        run(
          { path: fixture },
          { ...op, model: { ...vision, input: ["text"] } },
        ),
        /does not accept image input/,
      );
      await assert.rejects(
        run({ path: fixture }, { ...op, hasUI: false }),
        /permission_required/,
      );
      assert.equal(prompts, 0);
      await assert.rejects(run({ path: fixture }), /read declined/);
      mode = "approve";
      const image = await run({ path: join(ctx.cwd, fixture), detail: "high" });
      const prepared = image.content[1];
      assert.ok(
        prepared?.type === "image" && prepared.mimeType === "image/png",
      );
      assert.notEqual(prepared.data, png.toString("base64"));
      assert.match(seen.join("\n"), /If raster: high detail/);
      assert.match(JSON.stringify(image.content[0]), /192×128.*high/);
      assert.equal(prompts, 2, "multiple frames must only prompt once");
      assert.match(seen.join("\n"), /fixture\/image-a/);
      const rendered = await run({ path: pdf, page: 2 });
      assert.match(JSON.stringify(rendered.content[0]), /PDF page 2\/2/);
      const attachment = rendered.content[1];
      assert.ok(attachment?.type === "image");
      assert.ok(Buffer.from(attachment.data, "base64").length > 46_080);
      assert.match(seen.join("\n"), /PDF page: 2/);
      assert.equal(prompts, 3);
      mode = "change-model";
      await assert.rejects(run({ path: fixture }), /selected model changed/);
      assert.equal(prompts, 4);
      console.log(
        "Base Pi → Harmony: reviewed multiframe PNG and PDF page, cancellation, headless refusal and model binding verified",
      );
      status = 0;
    } catch (error) {
      console.error(error);
    } finally {
      for (const path of cleanup) unlinkSync(path);
    }
    process.exit(status);
  });
}
