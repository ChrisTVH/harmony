import type { WorkspaceQueryGroup } from "../../src/interaction/workspace-query-group.ts";
import type { ScratchQuery } from "../../src/scratch/runtime.ts";
import { findScratch, grepScratch } from "../../src/scratch/query.ts";
import { isScratchPath } from "../../src/scratch/route.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import {
  continuationGrepArgs,
  FindInput,
  scheduleNested,
  schedulingDetached,
} from "../../src/codemode/continuations/continuation-task.ts";
import { registerListing } from "../../src/discovery/listing.ts";
import { workspaceLookup } from "../../src/permissions/workspace-path.ts";
import { discover } from "../../src/discovery/search.ts";

export default function (
  pi: ExtensionAPI,
  scratch?: ScratchQuery,
  queries?: WorkspaceQueryGroup,
): void {
  registerListing(pi, scratch, queries);
  pi.registerTool({
    name: "harmony_find",
    label: "Find workspace files",
    description:
      "Find regular files by glob. Patterns with / are relative to the search directory; patterns without / match basenames. Results are workspace-relative and respect .gitignore. No shell or link following. Call alone for private /tmp/harmony paths (simple *, ** and ? globs).",
    parameters: Type.Object(
      {
        pattern: Type.String({ minLength: 1, maxLength: 1024 }),
        path: Type.Optional(Type.String({ maxLength: 4096 })),
        hidden: Type.Optional(
          Type.Boolean({
            description: "Include hidden paths, except .git (default false).",
          }),
        ),
        limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 500 })),
      },
      { additionalProperties: false },
    ),
    async execute(id, params, signal, _update, ctx) {
      const args = {
        pattern: params.pattern,
        path: params.path ?? ".",
        limit: params.limit ?? 16,
      };
      signal?.throwIfAborted();
      if (schedulingDetached()) {
        if (
          params.hidden ||
          !Value.Check(FindInput, args) ||
          !(await scheduleNested({ name: "harmony_find", args }))
        ) {
          throw new Error("Invalid detached workspace search.");
        }
        return {
          content: [
            {
              type: "text",
              text: "The limited workspace search was scheduled.",
            },
          ],
          details: {},
        };
      }
      if (isScratchPath(params.path)) {
        if (!scratch) throw new Error("Private scratch is not available.");
        const path = params.path;
        return scratch(ctx, "harmony_find", id, signal, (store) =>
          findScratch(store, path, params),
        );
      }
      return discover(
        "fs.find",
        id,
        workspaceLookup(ctx.cwd, params),
        signal,
        ctx,
      );
    },
  });
  pi.registerTool({
    name: "harmony_grep",
    label: "Search workspace text",
    description:
      "Search UTF-8 text in a workspace file or directory by regex or literal. Returns workspace-relative path, 1-based line, and optional context. Directory searches respect .gitignore; narrow the path or include glob if truncated. For private /tmp/harmony text, call alone with literal: true.",
    parameters: Type.Object(
      {
        pattern: Type.String({ minLength: 1, maxLength: 1024 }),
        path: Type.Optional(Type.String({ maxLength: 4096 })),
        include: Type.Optional(Type.String({ maxLength: 1024 })),
        literal: Type.Optional(Type.Boolean()),
        ignore_case: Type.Optional(Type.Boolean()),
        hidden: Type.Optional(Type.Boolean()),
        context: Type.Optional(Type.Integer({ minimum: 0, maximum: 5 })),
        limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 500 })),
      },
      { additionalProperties: false },
    ),
    async execute(id, params, signal, _update, ctx) {
      signal?.throwIfAborted();
      if (schedulingDetached()) {
        const args = continuationGrepArgs(params);
        if (!args || !(await scheduleNested({ name: "harmony_grep", args })))
          throw new Error("Invalid detached workspace text search.");
        return {
          content: [
            {
              type: "text",
              text: "The bounded workspace text search was scheduled.",
            },
          ],
          details: {},
        };
      }
      if (isScratchPath(params.path)) {
        if (!scratch) throw new Error("Private scratch is not available.");
        const path = params.path;
        return scratch(ctx, "harmony_grep", id, signal, (store) =>
          grepScratch(store, path, params),
        );
      }
      return discover(
        "fs.grep",
        id,
        workspaceLookup(ctx.cwd, params),
        signal,
        ctx,
      );
    },
  });
}
