import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { HarmonyError, request } from "../transport/request.ts";
import type { ScratchQuery } from "../scratch/runtime.ts";
import { ScratchError } from "../scratch/errors.ts";
import { IMPORT_BYTES, scratchFilePath } from "../scratch/store.ts";

const Path = Type.String({ minLength: 1, maxLength: 240 });
const Paths = Type.Object(
  { paths: Type.Array(Path, { minItems: 1, maxItems: 8, uniqueItems: true }) },
  { additionalProperties: false },
);
const File = Type.Object(
  {
    path: Path,
    text: Type.Union([Type.String({ maxLength: IMPORT_BYTES }), Type.Null()]),
  },
  { additionalProperties: false },
);
const Images = Type.Object(
  { files: Type.Array(File, { minItems: 1, maxItems: 8 }) },
  { additionalProperties: false },
);

export function scratchPatch(
  query: ScratchQuery,
  send: typeof request,
  ctx: ExtensionContext,
  tool: string,
  id: string,
  patchText: string,
  apply: boolean,
  revision: string | undefined,
  signal?: AbortSignal,
) {
  return query(ctx, tool, id, signal, async (store, current) => {
    const signals = [signal, ctx.signal].filter(
      (item): item is AbortSignal => item !== undefined,
    );
    const active = signals.length ? AbortSignal.any(signals) : undefined;
    const calculate = async (extra: object) => {
      try {
        return await send("patch.scratch", ctx.cwd, active, {
          id,
          params: { patchText, ...extra },
        });
      } catch (error) {
        if (error instanceof HarmonyError) {
          const codes = {
            invalid_patch: "patch_syntax",
            invalid_path: "patch_path",
            context_mismatch: "patch_context",
            ambiguous_context: "patch_ambiguous",
            patch_work_limit: "patch_work",
            invalid_patch_text: "patch_text",
            missing_file: "missing",
            already_exists: "patch_exists",
            limit_exceeded: "patch_size",
          } as const;
          if (Object.hasOwn(codes, error.code))
            throw new ScratchError(codes[error.code as keyof typeof codes]);
        }
        throw error;
      }
    };
    current();
    const scope = await calculate({});
    if (!Value.Check(Paths, scope)) throw new ScratchError("invalid");
    const paths = scope.paths.map(scratchFilePath).sort();
    return store.patch(paths, apply, current, async (before, revisionOf) => {
      const digest = revisionOf(patchText);
      if (revision !== undefined && digest !== revision)
        throw new ScratchError("stale_patch");
      const result = await calculate({ files: before });
      if (
        !Value.Check(Images, result) ||
        result.files.some(
          (file, index) =>
            file.path !== paths[index] ||
            (file.text !== null && file.text.includes("\0")),
        ) ||
        result.files.reduce(
          (bytes, file) => bytes + Buffer.byteLength(file.text ?? ""),
          0,
        ) > IMPORT_BYTES
      ) {
        throw new ScratchError("invalid");
      }
      const changes = result.files.flatMap(({ path, text }, index) => {
        const previous = before[index]?.text;
        if (previous === text) return [];
        const kind =
          previous === null ? "added" : text === null ? "deleted" : "updated";
        return [
          { path, kind, ...(!apply && { before: previous, after: text }) },
        ];
      });
      return {
        after: result.files,
        report: {
          kind: apply
            ? "scratch_patch_applied"
            : "untrusted_scratch_patch_preview",
          ...(!apply && { revision: digest }),
          changes,
        },
      };
    });
  });
}
