import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import read from "../../../extensions/tools/read.ts";
import { projectReadDelivery, WITHHELD } from "../../../src/read/delivery.ts";
import {
  captureTool,
  fixtureModel,
  registeredTool,
  toolContext,
  type FixtureTool,
} from "../../fixtures/pi.ts";
import { officeFixtures } from "../../fixtures/read/office.ts";

export default function (pi: ExtensionAPI): void {
  const tools = new Map<string, FixtureTool>();
  read({
    ...pi,
    registerTool(definition) {
      tools.set(definition.name, captureTool(definition));
    },
  });
  pi.on("session_start", async (_event, base) => {
    try {
      for (const [name, bytes] of officeFixtures())
        writeFileSync(join(base.cwd, name), bytes, { flag: "wx" });
      const approved: string[] = [];
      const ctx = toolContext(base, {
        model: fixtureModel("office", ["text", "image"]),
        hasUI: true,
        ui: {
          ...base.ui,
          async select(title, options) {
            approved.push(title);
            return options.includes("Next page")
              ? "Next page"
              : "Show this image once";
          },
        },
      });
      process.env.HARMONY_PERMISSION_RULES = JSON.stringify({
        rules: [
          { action: "view", resource: "fixture.docx", effect: "ask" },
          { action: "view", resource: "fixture.odt", effect: "deny" },
        ],
      });
      const text = (params: object) =>
        registeredTool(tools, "harmony_read").execute(
          "read",
          params,
          undefined,
          undefined,
          ctx,
        );
      const view = async (params: object) => {
        const result = await registeredTool(tools, "harmony_view").execute(
          "view",
          params,
          undefined,
          undefined,
          ctx,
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
        const projected = await projectReadDelivery(messages, ctx);
        assert.ok(projected?.[0]);
        assert.equal(await projectReadDelivery(messages, ctx), undefined);
        return projected[0].content;
      };
      for (const [path, expected] of [
        ["fixture.csv", /apples, green/],
        ["fixture.rtf", /Local Office fixture/],
        ["fixture.odt", /ODT {2}body tail/],
        ["fixture.pptx", /Slide in declared order/],
        ["fixture.xlsx", /4\tStored value\t\t42/],
      ] as const) {
        const source = (await text({ path })).content[0];
        assert.ok(source?.type === "text");
        assert.match(source.text, expected);
        assert.doesNotMatch(
          source.text,
          /Orphan slide|Private annotation|Deleted paragraph|Unused part|Phonetic metadata|2\+40/,
        );
      }
      await assert.rejects(
        text({ path: "fixture.xlsx", page: 2 }),
        /document_section_out_of_range/,
      );
      const listing = await view({ path: "fixture.docx" });
      assert.equal(listing.length, 1);
      assert.match(JSON.stringify(listing), /z-preview.png/);
      assert.doesNotMatch(
        JSON.stringify(listing),
        /no-read.png|unsupported.svg/,
      );
      const image = await view({
        path: "fixture.docx",
        image_index: 1,
        detail: "high",
      });
      const attachment = image[1];
      assert.ok(
        attachment?.type === "image" && attachment.mimeType === "image/png",
      );
      assert.match(approved.join("\n"), /Embedded image: 1.*z-preview.png/);
      for (const path of ["fixture.pptx", "fixture.xlsx"]) {
        const media = await view({ path });
        assert.match(JSON.stringify(media), /photo.png/);
        assert.equal((await view({ path, image_index: 1 }))[1]?.type, "image");
      }
      await assert.rejects(view({ path: "fixture.odt" }), /permission_denied/);
      await assert.rejects(
        view({ path: "fixture.xlsx", image_index: 2 }),
        /image_index_out_of_range/,
      );
      const pending = await registeredTool(tools, "harmony_view").execute(
        "revoked",
        { path: "fixture.docx", image_index: 1 },
        undefined,
        undefined,
        ctx,
      );
      const receipt = [
        {
          role: "toolResult",
          toolName: "harmony_view",
          toolCallId: "revoked",
          ...pending,
        },
      ];
      const policy = process.env.HARMONY_PERMISSION_RULES;
      process.env.HARMONY_PERMISSION_RULES = JSON.stringify({
        rules: [{ action: "view", resource: "fixture.docx", effect: "deny" }],
      });
      const revoked = await projectReadDelivery(receipt, ctx);
      assert.ok(!revoked?.[0]?.content.some((part) => part.type === "image"));
      process.env.HARMONY_PERMISSION_RULES = policy;
      assert.equal(
        await projectReadDelivery(receipt, ctx),
        undefined,
        "revoked result cannot be replayed",
      );
      console.log(
        "Base Pi → Harmony: sections and restricted embedded assets verified",
      );
    } catch (error) {
      console.error(error);
      process.exit(1);
    }
    process.exit(0);
  });
}
