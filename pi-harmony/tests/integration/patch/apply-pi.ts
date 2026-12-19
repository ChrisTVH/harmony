import { Type } from "typebox";
import {
  checked,
  captureTool,
  type FixtureTool,
  registeredTool,
  toolContext,
} from "../../fixtures/pi.ts";
// Explicitly load in an isolated base Pi session; no model or external provider.
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import patch from "../../../extensions/tools/patch.ts";
import status from "../../../extensions/tools/status.ts";
import websearch from "../../../extensions/tools/web/websearch.ts";
import { registerApplyPatch } from "../../../src/patch/apply.ts";
import {
  HarmonyError,
  MutationOutcomeUnknown,
  request,
} from "../../../src/transport/request.ts";

export default function (pi: ExtensionAPI) {
  const tools = new Map<string, FixtureTool>();
  const register: ExtensionAPI = {
    ...pi,
    registerTool(tool) {
      tools.set(tool.name, captureTool(tool));
      pi.registerTool(tool);
    },
  };
  status(register);
  websearch(register);
  pi.on("session_start", async (_event, base) => {
    const ctx = toolContext(base);
    const workspace = await mkdtemp(join(tmpdir(), "harmony-pi-patch-"));
    const oldRoot = process.env.HARMONY_APPLY_PATCH_ROOT;
    const oldTrusted = process.env.HARMONY_APPLY_PATCH_TRUSTED;
    let exit = 1;
    try {
      process.env.HARMONY_APPLY_PATCH_ROOT = workspace;
      process.env.HARMONY_APPLY_PATCH_TRUSTED = "1";
      patch(register);
      assert.equal(tools.has("harmony_check_patch_syntax"), true);
      assert.equal(tools.has("harmony_apply_patch"), true);
      let answer = "Cancel";
      const pages: string[] = [];
      let beforeAccept: (() => void) | undefined;
      const interactive = {
        ...ctx,
        hasUI: true,
        ui: {
          ...ctx.ui,
          async select(title: string, options: string[]) {
            pages.push(title);
            if (answer === "Cancel") return answer;
            if (options.includes("Next page")) return "Next page";
            beforeAccept?.();
            return answer;
          },
        },
      };
      const run = (patchText: string) =>
        registeredTool(tools, "harmony_apply_patch").execute(
          "patch",
          { patchText },
          undefined,
          undefined,
          interactive,
        );
      const config = checked(
        Type.Object({
          operations: Type.Array(
            Type.Object({
              operation: Type.String(),
              permissions: Type.Array(Type.String()),
            }),
          ),
        }),
        await request("capabilities", ctx.cwd),
      );
      assert.deepEqual(
        config.operations.find((item) => item.operation === "apply_patch")
          ?.permissions,
        ["write"],
      );
      const plan =
        "*** Begin Patch\n*** Update File: note.txt\n@@\n-old\n+new\n*** End Patch";
      await writeFile(join(workspace, "note.txt"), "old\r\n");
      delete process.env.HARMONY_APPLY_PATCH_TRUSTED;
      await assert.rejects(
        run(plan),
        (error) =>
          error instanceof HarmonyError && error.code === "permission_denied",
      );
      assert.equal(
        await readFile(join(workspace, "note.txt"), "utf8"),
        "old\r\n",
      );
      process.env.HARMONY_APPLY_PATCH_TRUSTED = "1";
      const preview = await registeredTool(
        tools,
        "harmony_preview_patch",
      ).execute("review", { patchText: plan }, undefined, undefined, ctx);
      const previewText = preview.content[0];
      assert.ok(previewText?.type === "text");
      assert.match(previewText.text, /-old/);
      await assert.rejects(run(plan), /not approved/);
      assert.equal(
        await readFile(join(workspace, "note.txt"), "utf8"),
        "old\r\n",
      );
      answer = "Apply exactly this plan";
      const applied = checked(
        Type.Object({
          changes: Type.Array(Type.Unknown()),
          diffs: Type.Array(Type.Object({ diff: Type.String() })),
        }),
        (await run(plan)).details,
      );
      assert.deepEqual(applied.changes, [
        { kind: "updated", path: "note.txt" },
      ]);
      assert.equal(applied.diffs.length, 1);
      assert.match(pages.join("\n"), /\+new/);
      assert.deepEqual(await readdir(workspace), ["note.txt"]);
      assert.equal(
        await readFile(join(workspace, "note.txt"), "utf8"),
        "new\r\n",
      );
      const nested =
        "*** Begin Patch\n*** Add File: docs/examples/intro.txt\n+hello\n*** End Patch";
      const nestedPreview = await registeredTool(
        tools,
        "harmony_preview_patch",
      ).execute("review", { patchText: nested }, undefined, undefined, ctx);
      const nestedText = nestedPreview.content[0];
      assert.ok(nestedText?.type === "text");
      assert.match(nestedText.text, /create directory "docs\/examples"/);
      assert.deepEqual(await readdir(workspace), ["note.txt"]);
      answer = "Cancel";
      await assert.rejects(run(nested), /not approved/);
      assert.deepEqual(await readdir(workspace), ["note.txt"]);
      answer = "Apply exactly this plan";
      pages.length = 0;
      const nestedResult = checked(
        Type.Object({ changes: Type.Array(Type.Unknown()) }),
        (await run(nested)).details,
      );
      assert.deepEqual(nestedResult.changes, [
        { kind: "created_directory", path: "docs" },
        { kind: "created_directory", path: "docs/examples" },
        { kind: "added", path: "docs/examples/intro.txt" },
      ]);
      assert.match(pages.join("\n"), /create directory "docs\/examples"/);
      assert.equal(
        await readFile(join(workspace, "docs/examples/intro.txt"), "utf8"),
        "hello\n",
      );
      const wrongCase =
        "*** Begin Patch\n*** Update File: note.txt\n@@\n-new \n+do-not-write\n*** End Patch";
      const beforeHint = pages.length;
      const mismatch = await run(wrongCase);
      assert.equal(mismatch.isError, true);
      assert.deepEqual(mismatch.details, {
        status: "context_mismatch",
        path: "note.txt",
        line: 3,
        candidate_line: 1,
      });
      assert.equal(
        pages.length,
        beforeHint,
        "A context hint must not open approval",
      );
      assert.equal(
        await readFile(join(workspace, "note.txt"), "utf8"),
        "new\r\n",
      );

      const recoveryPatch =
        "*** Begin Patch\n*** Add File: first.txt\n+first\n*** Add File: second.txt\n+second\n*** End Patch";
      const partial = {
        completed: [{ kind: "added", path: "first.txt" }],
        failed: {
          change: { kind: "added", path: "second.txt" },
          step: "write",
          code: "io_error",
          destination_written: false,
        },
      };
      for (const failure of [
        new HarmonyError(
          "fixture",
          "partial_apply",
          "Partial fixture",
          undefined,
          partial,
        ),
        new HarmonyError(
          "fixture",
          "partial_apply",
          "Mismatched fixture",
          undefined,
          { ...partial, completed: [{ kind: "added", path: "other.txt" }] },
        ),
        new MutationOutcomeUnknown("No receipt fixture"),
      ]) {
        const fixtureTools = new Map<string, FixtureTool>();
        registerApplyPatch(
          {
            ...pi,
            registerTool(tool) {
              fixtureTools.set(tool.name, captureTool(tool));
            },
          },
          async (operation, cwd, signal, options) => {
            if (operation === "apply_patch") throw failure;
            assert.equal(operation, "patch.preview");
            return request(operation, cwd, signal, options);
          },
        );
        const recovered = await registeredTool(
          fixtureTools,
          "harmony_apply_patch",
        ).execute(
          "recover",
          { patchText: recoveryPatch },
          undefined,
          undefined,
          interactive,
        );
        assert.equal(recovered.isError, true);
        assert.deepEqual(
          recovered.details,
          failure instanceof HarmonyError && failure.data === partial
            ? { status: "partial_apply", ...partial }
            : { status: "outcome_unknown" },
        );
        const text = recovered.content[0];
        assert.ok(text?.type === "text");
        assert.match(text.text, /inspect the workspace before retrying/i);
        assert.doesNotMatch(text.text, /other.txt|fixture/);
      }
      assert.deepEqual((await readdir(workspace)).sort(), ["docs", "note.txt"]);

      beforeAccept = () => {
        process.env.HARMONY_APPLY_PATCH_TRUSTED = "tmpfs";
      };
      const modeSwitch =
        "*** Begin Patch\n*** Add File: no-mode-switch\n+guarded\n*** End Patch";
      await assert.rejects(
        run(modeSwitch),
        (error) =>
          error instanceof HarmonyError && error.code === "permission_denied",
      );
      beforeAccept = undefined;
      assert.ok(!(await readdir(workspace)).includes("no-mode-switch"));
      patch(register);
      const promptsBeforeRefusal = pages.length;
      await assert.rejects(
        run(modeSwitch),
        (error) =>
          error instanceof HarmonyError &&
          error.code === "patch_boundary_unavailable",
      );
      assert.equal(
        pages.length,
        promptsBeforeRefusal,
        "Unsafe configuration must fail before approval",
      );
      const oldBackend = new Map<string, FixtureTool>();
      registerApplyPatch(
        {
          ...pi,
          registerTool(tool) {
            oldBackend.set(tool.name, captureTool(tool));
          },
        },
        async (operation) => {
          assert.equal(
            operation,
            "patch.preview",
            "A backend without strict proof never gets a write request.",
          );
          return { workspace, approval: "a".repeat(64), diffs: [] };
        },
      );
      await assert.rejects(
        registeredTool(oldBackend, "harmony_apply_patch").execute(
          "missing-proof",
          { patchText: modeSwitch },
          undefined,
          undefined,
          interactive,
        ),
        /Invalid Harmony patch preview/,
      );
      assert.equal(
        pages.length,
        promptsBeforeRefusal,
        "An unattested preview never opens a review dialog.",
      );
      assert.ok(!(await readdir(workspace)).includes("no-mode-switch"));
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
      await assert.rejects(
        registeredTool(tools, "harmony_websearch").execute(
          "search",
          { query: "fixture" },
          undefined,
          undefined,
          ctx,
        ),
        (error) =>
          error instanceof HarmonyError && error.code === "search_disabled",
      );
      console.log(
        "Base Pi → Harmony apply_patch: discovery, denied, authorized change, status and search compatibility OK",
      );
      exit = 0;
    } catch (error) {
      console.error(error);
    } finally {
      if (oldTrusted === undefined)
        delete process.env.HARMONY_APPLY_PATCH_TRUSTED;
      else process.env.HARMONY_APPLY_PATCH_TRUSTED = oldTrusted;
      if (oldRoot === undefined) delete process.env.HARMONY_APPLY_PATCH_ROOT;
      else process.env.HARMONY_APPLY_PATCH_ROOT = oldRoot;
      await rm(workspace, { recursive: true, force: true });
    }
    process.exit(exit);
  });
}
