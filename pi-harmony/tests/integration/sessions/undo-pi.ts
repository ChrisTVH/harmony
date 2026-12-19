import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { writeFileSync } from "node:fs";
import { registerApplyPatch } from "../../../src/patch/apply.ts";
import {
  captureTool,
  registeredTool,
  toolContext,
  type FixtureTool,
} from "../../fixtures/pi.ts";
import {
  launchProfile,
  primaryScope,
} from "../../../src/permissions/primary-context.ts";

export default function (pi: ExtensionAPI): void {
  if (process.env.UNDO_PATCH_FIXTURE === "1") {
    const tools = new Map<string, FixtureTool>();
    registerApplyPatch({
      ...pi,
      registerTool(tool) {
        tools.set(tool.name, captureTool(tool));
      },
    });
    pi.registerCommand("undo-fixture-patch", {
      description: "Apply one synthetic Patch in the disposable fixture",
      async handler(_input, ctx) {
        try {
          const result = await registeredTool(
            tools,
            "harmony_apply_patch",
          ).execute(
            "undo-fixture",
            {
              patchText:
                "*** Begin Patch\n*** Update File: patch.txt\n@@\n-before\n+after\n*** End Patch",
            },
            ctx.signal,
            undefined,
            toolContext(ctx),
          );
          if (result.isError)
            throw new Error(
              result.content
                .map((block) => (block.type === "text" ? block.text : ""))
                .join(" "),
            );
          ctx.ui.notify("UNDO_PATCH_APPLIED", "info");
        } catch (error) {
          ctx.ui.notify("UNDO_PATCH_FIXTURE_FAILED: " + String(error), "error");
        }
      },
    });
  }
  pi.on("session_start", (_event, ctx) => {
    if (process.env.UNDO_SEED === "1") {
      // Bind the empty synthetic session through the real launcher authority.
      const rules = process.env.HARMONY_PERMISSION_RULES;
      if (!primaryScope(pi, launchProfile(rules), rules).check(ctx, true))
        throw new Error("Could not seed the test session");
      const marker = ctx.sessionManager
        .getBranch()
        .find(
          (entry) =>
            entry.type === "custom" &&
            entry.customType === "harmony-primary-context",
        );
      if (!marker) throw new Error("Fixture scope not bound");
      writeFileSync(process.env.UNDO_WITNESS!, JSON.stringify(marker));
    }
    ctx.ui.notify("UNDO_FIXTURE_READY", "info");
  });
  pi.on("session_tree", ({ newLeafId }, ctx) => {
    // The native TUI restores the editor immediately after the tree event.
    setTimeout(
      () =>
        writeFileSync(
          process.env.UNDO_WITNESS!,
          JSON.stringify({
            leaf: newLeafId,
            draft: ctx.ui.getEditorText(),
            active: ctx.sessionManager
              .getBranch()
              .flatMap((entry) =>
                entry.type === "message" ? [entry.message.role] : [],
              ),
          }),
        ),
      100,
    );
  });
}
