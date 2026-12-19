import assert from "node:assert/strict";
import { access, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import installRead from "../../../extensions/tools/read.ts";
import installPatch from "../../../extensions/tools/patch.ts";
import { cancelInteraction } from "../../../src/interaction/lifecycle.ts";
import {
  EXTERNAL_DECLINED,
  EXTERNAL_TEXT_REQUIRED,
  READ_INTERRUPTED,
} from "../../../src/read/external-diagnostics.ts";
import {
  projectReadDelivery,
  sanitizeReadError,
  WITHHELD,
} from "../../../src/read/delivery.ts";
import {
  launchProfile,
  primaryScope,
} from "../../../src/permissions/primary-context.ts";
import {
  permissive,
  registerPreferences,
} from "../../../src/preferences/operator.ts";
import {
  captureTool,
  fixtureModel,
  registeredTool,
  toolContext,
  type FixtureTool,
} from "../../fixtures/pi.ts";

export default function (pi: ExtensionAPI): void {
  const tools = new Map<string, FixtureTool>();
  const api: ExtensionAPI = {
    ...pi,
    registerTool(tool) {
      tools.set(tool.name, captureTool(tool));
    },
  };
  const rules = process.env.HARMONY_PERMISSION_RULES;
  const primary = primaryScope(pi, launchProfile(rules), rules);
  installRead(api);
  installPatch(api);
  const preferences = registerPreferences(pi);
  pi.on("session_start", async (_event, ctx) => {
    try {
      const directory = join(homedir(), "docs");
      await mkdir(directory);
      const file = join(directory, "Palabras de prueba.md");
      const hidden = join(directory, ".env");
      const link = join(directory, "link.txt");
      const denied = join(directory, "denied.txt");
      await Promise.all([
        writeFile(file, "SYNTHETIC EXTERNAL SOURCE\n"),
        writeFile(hidden, "synthetic"),
        writeFile(denied, "synthetic"),
        symlink(file, link),
      ]);
      const reviews: string[] = [];
      let approve = false;
      let abortedTurn = false;
      let mutate: (() => Promise<void>) | undefined;
      const operator = toolContext(ctx, {
        hasUI: true,
        model: fixtureModel("external-test", ["text"]),
        abort() {
          abortedTurn = true;
        },
        ui: {
          ...ctx.ui,
          async select(title, options) {
            reviews.push(title);
            assert.doesNotMatch(title, /SYNTHETIC EXTERNAL SOURCE/);
            assert.ok(
              !options.some((choice) => /always|remember/i.test(choice)),
            );
            if (!approve) return "Cancel";
            if (options.includes("Next page")) return "Next page";
            await mutate?.();
            return options.at(-1);
          },
        },
      });
      assert.ok(primary.check(operator, true));
      const read = (path: string, context = operator) =>
        registeredTool(tools, "harmony_read").execute(
          "read-exact",
          { path },
          undefined,
          undefined,
          context,
        );
      await assert.rejects(
        read(file, { ...operator, hasUI: false }),
        /interactive Harmony session/,
      );
      for (const blocked of [hidden, link, denied])
        await assert.rejects(read(blocked));
      assert.equal(reviews.length, 0);
      await assert.rejects(read(file), (error) => {
        assert.ok(error instanceof Error);
        assert.equal(error.message, EXTERNAL_DECLINED);
        const result = sanitizeReadError({
          role: "toolResult",
          toolName: "harmony_read",
          isError: true,
          content: [{ type: "text", text: error.message }],
        });
        assert.equal(
          result?.details.harmony_read_diagnostic,
          "external_declined",
        );
        assert.match(
          result?.content[0]?.text ?? "",
          /without approval.*Do not retry/,
        );
        return true;
      });
      assert.equal(
        abortedTurn,
        false,
        "return a cancellation reason to the calling agent",
      );
      approve = true;
      mutate = async () => cancelInteraction(operator);
      await assert.rejects(read(file), { message: READ_INTERRUPTED });
      mutate = undefined;
      const once = await read(file);
      assert.deepEqual(once.content, [{ type: "text", text: WITHHELD }]);
      const messages = [
        {
          role: "toolResult",
          toolName: "harmony_read",
          toolCallId: "read-exact",
          ...once,
        },
      ];
      assert.match(
        JSON.stringify(await projectReadDelivery(messages, operator)),
        /SYNTHETIC EXTERNAL SOURCE/,
      );
      assert.equal(await projectReadDelivery(messages, operator), undefined);
      const binary = join(directory, "binary.txt");
      await writeFile(binary, Uint8Array.of(0, 255));
      await assert.rejects(read(binary), (error) => {
        assert.ok(error instanceof Error);
        assert.equal(error.message, EXTERNAL_TEXT_REQUIRED);
        assert.equal(
          sanitizeReadError({
            role: "toolResult",
            toolName: "harmony_read",
            isError: true,
            content: [{ type: "text", text: error.message }],
          })?.details.harmony_read_diagnostic,
          "external_text_required",
        );
        return true;
      });
      mutate = () => writeFile(file, "changed after review\n");
      await assert.rejects(read(file), /changed during review/);
      mutate = undefined;

      assert.ok(permissive(operator, "patch"));
      const patch = (plan: string) =>
        registeredTool(tools, "harmony_apply_patch").execute(
          "patch",
          { patchText: "*** Begin Patch\n" + plan + "\n*** End Patch" },
          undefined,
          undefined,
          operator,
        );
      const currentReviews = reviews.length;
      await patch("*** Add File: draft.md\n+fixture");
      assert.equal(
        await readFile(join(ctx.cwd, "draft.md"), "utf8"),
        "fixture\n",
      );
      assert.equal(reviews.length, currentReviews);
      approve = false;
      await patch("*** Delete File: draft.md");
      await assert.rejects(access(join(ctx.cwd, "draft.md")), {
        code: "ENOENT",
      });
      assert.equal(
        reviews.length,
        currentReviews,
        "an in-project deletion follows permissive mode",
      );
      await writeFile(join(ctx.cwd, "managed.md"), "protected fixture");
      await assert.rejects(
        patch("*** Delete File: managed.md"),
        /operator cancelled the review/,
      );
      assert.equal(
        await readFile(join(ctx.cwd, "managed.md"), "utf8"),
        "protected fixture",
      );
      const mode = preferences.find((route) => route.action === "mode");
      assert.ok(mode);
      await mode.run(operator as unknown as ExtensionCommandContext, "strict");
      assert.ok(!permissive(operator, "patch"));
      await assert.rejects(
        patch("*** Add File: strict.md\n+fixture"),
        /operator cancelled the review/,
      );
      await assert.rejects(access(join(ctx.cwd, "strict.md")), {
        code: "ENOENT",
      });
      assert.equal(abortedTurn, false);
      console.log(
        "one-time external reads, scoped permissive patches, and explicit operator cancellation",
      );
      process.exit(0);
    } catch (error) {
      console.error(error);
      process.exit(1);
    }
  });
}
