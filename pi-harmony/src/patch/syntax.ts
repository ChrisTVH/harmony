import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { scheduleNested } from "../codemode/continuations/continuation-task.ts";
import { request } from "../transport/request.ts";

import { parsePatchSyntax } from "./schema.ts";
import { patchSyntaxError } from "./syntax-error.ts";
import {
  PATCH_SYNTAX_DESCRIPTION,
  PATCH_SYNTAX_TOOL,
  PatchSyntaxParameters,
} from "./syntax-contract.ts";

export function registerPatchSyntax(pi: ExtensionAPI): void {
  pi.registerTool({
    name: PATCH_SYNTAX_TOOL,
    label: "Check Patch Syntax",
    description:
      PATCH_SYNTAX_DESCRIPTION +
      " Can be grouped with workspace reads and searches.",
    parameters: PatchSyntaxParameters,
    async execute(id, { patchText }, signal, _onUpdate, ctx) {
      try {
        signal?.throwIfAborted();
        if (
          await scheduleNested({ name: PATCH_SYNTAX_TOOL, args: { patchText } })
        )
          return {
            content: [
              {
                type: "text",
                text: "The read-only syntax check was scheduled.",
              },
            ],
            details: {},
          };
        const result = parsePatchSyntax(
          await request("patch.check_syntax", ctx.cwd, signal, {
            id,
            params: { patchText },
          }),
        );
        return {
          content: [
            {
              type: "text",
              text:
                "Syntax check only. Paths below are unverified input; no files were checked or changed.\n" +
                JSON.stringify(result),
            },
          ],
          details: result,
        };
      } catch (error) {
        const message = patchSyntaxError(error);
        if (message !== undefined) throw new Error(message, { cause: error });
        throw error;
      }
    },
  });
}
