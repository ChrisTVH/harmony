import { Type } from "typebox";
import {
  checked,
  emptyLoadout,
  captureTool,
  type FixtureTool,
  toolContext,
} from "../../fixtures/pi.ts";
import assert from "node:assert/strict";
import { unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type {
  ExtensionAPI,
  ExtensionToolContext,
  ProviderModelConfig,
} from "@earendil-works/pi-coding-agent";
import read from "../../../extensions/tools/read.ts";
import { projectReadDelivery } from "../../../src/read/delivery.ts";
import { testDocx } from "../../fixtures/read/docx.ts";
import { testPdf } from "../../fixtures/read/pdf.ts";
import { testPng } from "../../fixtures/read/png.ts";

export default function (pi: ExtensionAPI) {
  const tools = new Map<string, FixtureTool>();
  const modelInputs: Pick<ProviderModelConfig, "id" | "name" | "input">[] = [
    { id: "text-only", name: "Fixture Text", input: ["text"] },
    { id: "vision", name: "Fixture Vision", input: ["text", "image"] },
  ];
  const models = modelInputs.map((model) => ({
    ...model,
    reasoning: false,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 8192,
    maxTokens: 1024,
  }));
  pi.registerProvider("harmony-fixture", {
    baseUrl: "http://127.0.0.1:1",
    apiKey: "offline-fixture",
    api: "openai-completions",
    models,
  });
  read({
    ...pi,
    registerTool(definition) {
      tools.set(definition.name, captureTool(definition));
      pi.registerTool(definition);
    },
  });
  pi.on("session_start", async (_event, base) => {
    const ctx = toolContext(base);
    try {
      const textTool = tools.get("harmony_read");
      const viewTool = tools.get("harmony_view");
      assert.ok(textTool && viewTool);
      assert.equal(ctx.model?.id, "text-only");
      const excluded = process.env.HARMONY_TEST_VIEW_EXCLUDED === "1";
      assert.deepEqual(
        new Set(pi.getActiveTools()),
        new Set(excluded ? ["harmony_read"] : ["harmony_read", "harmony_view"]),
      );
      const prepareLoadout = viewTool.prepareLoadout;
      assert.ok(prepareLoadout);
      const hidden = () =>
        prepareLoadout(emptyLoadout)?.hiddenDeclarations ?? [];
      assert.deepEqual(hidden(), ["harmony_view"]);
      const visionModel = ctx.modelRegistry.find("harmony-fixture", "vision");
      const textModel = ctx.modelRegistry.find("harmony-fixture", "text-only");
      assert.ok(visionModel && textModel);
      assert.equal(await pi.setModel(visionModel), true);
      if (excluded) {
        assert.deepEqual(pi.getActiveTools(), ["harmony_read"]);
        console.log("Base Pi → Harmony: vision tool stays excluded by the CLI");
        process.exit(0);
      }
      assert.deepEqual(
        new Set(pi.getActiveTools()),
        new Set(["harmony_read", "harmony_view"]),
      );
      assert.deepEqual(hidden(), []);
      assert.equal(await pi.setModel(textModel), true);
      assert.deepEqual(hidden(), ["harmony_view"]);
      assert.deepEqual(
        new Set(pi.getActiveTools()),
        new Set(["harmony_read", "harmony_view"]),
      );
      assert.equal(await pi.setModel(visionModel), true);
      assert.deepEqual(hidden(), []);
      assert.deepEqual(
        new Set(pi.getActiveTools()),
        new Set(["harmony_read", "harmony_view"]),
      );
      pi.setActiveTools(["harmony_read"]);
      assert.equal(await pi.setModel(textModel), true);
      assert.equal(await pi.setModel(visionModel), true);
      assert.deepEqual(
        pi.getActiveTools(),
        ["harmony_read"],
        "manual exclusion must survive model changes",
      );
      console.log(
        "Base Pi → Harmony: vision → text → vision updates tool exposure",
      );
      const call = (params: object, context = ctx) =>
        textTool.execute("read-fixture", params, undefined, undefined, context);
      const view = async (params: object, context = ctx) => {
        const result = await viewTool.execute(
          "view-fixture",
          params,
          undefined,
          undefined,
          context,
        );
        const projected = await projectReadDelivery(
          [
            {
              role: "toolResult",
              toolName: "harmony_view",
              toolCallId: "view-fixture",
              details: result.details,
              content: result.content,
            },
          ],
          context,
        );
        assert.ok(projected?.[0]);
        return { ...result, content: projected[0].content };
      };
      const first = await call({ path: "note.txt", limit: 1 });
      assert.deepEqual(first.content, [
        { type: "text", text: "1: first\n[Continue reading with offset: 2]" },
      ]);
      const tail = await call({ path: "note.txt", offset: -1 });
      assert.deepEqual(tail.content, [{ type: "text", text: "3: third" }]);
      await assert.rejects(call({ path: "../outside.txt" }), /invalid_request/);
      await assert.rejects(call({ path: "shortcut" }), /unsafe_path/);
      await assert.rejects(call({ path: "." }), /not_regular_file/);
      await assert.rejects(call({ path: "binary" }), /unsupported_format/);
      const longLine = "x" + "🦀".repeat(5000) + "\r\n";
      const longPath = join(ctx.cwd, "fixture-long.txt");
      writeFileSync(longPath, longLine + "next", { flag: "wx" });
      try {
        let cursor: number | null = null;
        let combined = "";
        do {
          const offset: number | null = cursor;
          const response = await call(
            offset === null
              ? { path: "fixture-long.txt" }
              : {
                  path: "fixture-long.txt",
                  offset: 1,
                  line_byte_offset: offset,
                },
          );
          const part = checked(
            Type.Object({
              oversized: Type.Object({
                excerpt: Type.String(),
                line_byte_offset: Type.Number(),
                next_line_byte_offset: Type.Union([Type.Number(), Type.Null()]),
              }),
            }),
            response.details,
          ).oversized;
          assert.equal(part.line_byte_offset, offset ?? 0);
          const shown = response.content[0];
          assert.ok(shown?.type === "text");
          const quoted = shown.text.split("\n", 1)[0]?.split("] ", 2)[1];
          assert.ok(quoted);
          assert.equal(JSON.parse(quoted), part.excerpt);
          combined += part.excerpt;
          cursor = part.next_line_byte_offset;
          if (cursor !== null)
            assert.match(
              shown.text,
              new RegExp(
                `Continue this line with offset: 1, line_byte_offset: ${cursor}`,
              ),
            );
          else assert.match(shown.text, /Continue reading with offset: 2/);
        } while (cursor !== null);
        assert.equal(combined, longLine);
        await assert.rejects(
          call({ path: "fixture-long.txt", offset: 1, line_byte_offset: 2 }),
          /UTF-8 character boundary/,
        );
      } finally {
        unlinkSync(longPath);
      }
      const png = testPng();
      assert.ok(png.length > 46_080);
      const imagePath = join(ctx.cwd, "fixture-image.txt");
      writeFileSync(imagePath, png, { flag: "wx" });
      try {
        const vision = {
          ...ctx,
          model: visionModel,
        } satisfies ExtensionToolContext;
        const image = await view({ path: "fixture-image.txt" }, vision);
        const prepared = image.content[1];
        assert.ok(
          prepared?.type === "image" && prepared.mimeType === "image/png",
        );
        const bytes = Buffer.from(prepared.data, "base64");
        assert.notDeepEqual(bytes, png);
        assert.equal(bytes.readUInt32BE(16), 192);
        assert.equal(bytes.readUInt32BE(20), 128);
        const high = await view(
          { path: "fixture-image.txt", detail: "high" },
          vision,
        );
        assert.match(JSON.stringify(high.content[0]), /192×128.*high/);
        assert.match(JSON.stringify(image.content[0]), /192×128.*standard/);
        const textOnly = {
          ...ctx,
          model: textModel,
        } satisfies ExtensionToolContext;
        await assert.rejects(
          view({ path: "fixture-image.txt" }, textOnly),
          /does not accept image input/,
        );
        let modelReads = 0;
        const switching = {
          ...ctx,
          get model() {
            return ++modelReads === 1 ? visionModel : textModel;
          },
        } satisfies ExtensionToolContext;
        await assert.rejects(
          view({ path: "fixture-image.txt" }, switching),
          /selected model changed/,
        );
        const virtual = {
          ...ctx,
          model: { ...visionModel, api: "pi-virtual" },
        } satisfies ExtensionToolContext;
        await assert.rejects(
          view({ path: "fixture-image.txt" }, virtual),
          /does not accept image input/,
        );
        await assert.rejects(
          call({ path: "fixture-image.txt", limit: 1 }),
          /image_requires_view/,
        );
      } finally {
        unlinkSync(imagePath);
      }
      const svg =
        '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="16"><rect width="24" height="16" fill="red"/></svg>';
      const svgPath = join(ctx.cwd, "fixture.SVG");
      writeFileSync(svgPath, svg, { flag: "wx" });
      try {
        const vision = {
          ...ctx,
          model: visionModel,
        } satisfies ExtensionToolContext;
        const rendered = await view({ path: "fixture.SVG" }, vision);
        const source = await call({ path: "fixture.SVG" });
        assert.deepEqual(rendered.content[0], {
          type: "text",
          text: "Rendered SVG as PNG.",
        });
        assert.equal(
          checked(Type.Object({ source_mime: Type.String() }), rendered.details)
            .source_mime,
          "image/svg+xml",
        );
        const attachment = rendered.content[1];
        assert.ok(attachment?.type === "image");
        assert.equal(attachment.mimeType, "image/png");
        const png = Buffer.from(attachment.data, "base64");
        assert.equal(png.readUInt32BE(16), 24);
        assert.equal(png.readUInt32BE(20), 16);
        assert.deepEqual(source.content, [{ type: "text", text: `1: ${svg}` }]);
      } finally {
        unlinkSync(svgPath);
      }
      const docx = join(ctx.cwd, "fixture.DOCX");
      const brokenDocx = join(ctx.cwd, "malformed.docx");
      writeFileSync(docx, testDocx(), { flag: "wx" });
      writeFileSync(brokenDocx, "not an archive", { flag: "wx" });
      try {
        const first = await call({ path: "fixture.DOCX", limit: 2 });
        assert.match(JSON.stringify(first.content), /El faro abre los martes/);
        assert.match(JSON.stringify(first.content), /Plazas\\t37/);
        assert.equal(
          checked(Type.Object({ kind: Type.String() }), first.details).kind,
          "docx_text",
        );
        assert.equal(
          checked(Type.Object({ next: Type.Number() }), first.details).next,
          3,
        );
        const tail = await call({ path: "fixture.DOCX", offset: -1 });
        assert.match(JSON.stringify(tail.content), /Reserva por adelantado 🦀/);
        await assert.rejects(
          call({ path: "fixture.DOCX", page: 1 }),
          /invalid_request/,
        );
        await assert.rejects(call({ path: "malformed.docx" }), /invalid_docx/);
        console.log(
          "Base Pi → Harmony: DOCX paragraphs, table cells, pagination and error contracts OK",
        );
      } finally {
        unlinkSync(docx);
        unlinkSync(brokenDocx);
      }
      if (process.env.HARMONY_TEST_PDF === "1") {
        const pdf = join(ctx.cwd, "fixture-pdf.bin");
        writeFileSync(pdf, testPdf(true), { flag: "wx" });
        try {
          const text = await call({ path: "fixture-pdf.bin" });
          assert.match(
            JSON.stringify(text.content),
            /Harmony PDF text fixture/,
          );
          assert.equal(
            checked(Type.Object({ next_page: Type.Number() }), text.details)
              .next_page,
            2,
          );
          const blank = await call({ path: "fixture-pdf.bin", page: 2 });
          assert.match(JSON.stringify(blank.content), /No extractable text/);
          const vision = {
            ...ctx,
            model: visionModel,
          } satisfies ExtensionToolContext;
          const image = await view(
            { path: "fixture-pdf.bin", page: 2 },
            vision,
          );
          assert.match(JSON.stringify(image.content[0]), /PDF page 2\/2/);
          const attachment = image.content[1];
          assert.ok(attachment?.type === "image");
          assert.equal(attachment.mimeType, "image/png");
          const png = Buffer.from(attachment.data, "base64");
          assert.ok(
            png.length > 46_080,
            "PDF renders must exercise multiple JSONL frames",
          );
          assert.equal(png.readUInt32BE(16), 768);
          assert.equal(png.readUInt32BE(20), 512);
          await assert.rejects(
            call({ path: "fixture-pdf.bin", page: 3 }),
            /pdf_page_out_of_range/,
          );
          await assert.rejects(
            view({ path: "note.txt" }, vision),
            /no_visual_view/,
          );
          await assert.rejects(call({ path: "note.txt", page: 2 }), {
            code: "invalid_request",
          });
          console.log(
            "Base Pi → Harmony: PDF text, visual page, next page, and error contracts OK",
          );
        } finally {
          unlinkSync(pdf);
        }
      }
      console.log(
        "Base Pi → Harmony: text, multipart input, SVG attachment, and XML source OK",
      );
      process.exit(0);
    } catch (error) {
      console.error(error);
      process.exit(1);
    }
  });
}
