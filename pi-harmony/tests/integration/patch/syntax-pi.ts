import {
  registeredTool,
  captureTool,
  type FixtureTool,
  toolContext,
} from "../../fixtures/pi.ts";
import assert from "node:assert/strict";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import patch from "../../../extensions/tools/patch.ts";
import { HarmonyError } from "../../../src/transport/request.ts";

export default function (pi: ExtensionAPI) {
  const tools = new Map<string, FixtureTool>();
  patch({
    ...pi,
    registerTool(tool) {
      tools.set(tool.name, captureTool(tool));
      pi.registerTool(tool);
    },
  });
  pi.on("session_start", async (_event, base) => {
    const ctx = toolContext(base);
    try {
      assert.deepEqual([...tools.keys()], ["harmony_check_patch_syntax"]);
      const tool = registeredTool(tools, "harmony_check_patch_syntax");
      const call = (patchText: string, id = "patch-test") =>
        tool.execute(id, { patchText }, undefined, undefined, ctx);
      const result = await call(
        "*** Begin Patch\n*** Delete File: nonexistent-target.txt\n*** End Patch",
      );
      assert.deepEqual(result.details, {
        operations: [
          { kind: "delete", path: "nonexistent-target.txt", line: 2 },
        ],
      });
      await assert.rejects(
        call("*** Begin Patch\n*** End Patch"),
        /Line 2: invalid_patch/,
      );
      const longId = "id".repeat(33_000);
      const bodyStart = "*** Begin Patch\n*** Add File: near-limit.txt\n+";
      const bodyEnd = "\n*** End Patch";
      const base = {
        id: "harmony-pi",
        version: 1,
        operation: "patch.check_syntax",
        params: { patchText: bodyStart + bodyEnd },
      };
      const room = 65536 - Buffer.byteLength(JSON.stringify(base), "utf8");
      const exact =
        bodyStart +
        "🦀".repeat(Math.floor(room / 4)) +
        "x".repeat(room % 4) +
        bodyEnd;
      const boundary = await call(exact, longId);
      assert.deepEqual(boundary.details, {
        operations: [{ kind: "add", path: "near-limit.txt", line: 2 }],
      });
      const previousBin = process.env.HARMONY_BIN;
      try {
        process.env.HARMONY_BIN = "/no-harmony-binary-for-oversize-test";
        await assert.rejects(
          call(exact.replace(bodyEnd, "x" + bodyEnd), longId),
          (error) =>
            error instanceof HarmonyError &&
            error.code === "limit_exceeded" &&
            error.id === longId &&
            /request exceeds 65536 bytes/.test(error.message),
        );
      } finally {
        if (previousBin === undefined) delete process.env.HARMONY_BIN;
        else process.env.HARMONY_BIN = previousBin;
      }
      console.log(
        "Base Pi → Harmony: syntax, grammar error and UTF-8 JSONL limits OK",
      );
      process.exit(0);
    } catch (error) {
      console.error(error);
      process.exit(1);
    }
  });
}
