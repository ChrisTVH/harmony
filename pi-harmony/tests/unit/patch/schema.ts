import assert from "node:assert/strict";
import { test } from "bun:test";
import {
  patchReviewBody,
  previewPatchCall,
} from "../../../src/tui/renderers/patch-call.ts";
import {
  parsePartialApply,
  parsePatchApplied,
  parsePatchPreview,
  parsePatchSyntax,
  syntaxErrorLine,
} from "../../../src/patch/schema.ts";

test("patch reports bind the workspace and the same changes and diff the operator saw", () => {
  const change = { kind: "moved", from: "docs/a", path: "docs/b" };
  const raw = {
    workspace: "/fixture",
    approval: "a".repeat(64),
    diffs: [{ change, diff: "reviewed" }],
  };
  const preview = parsePatchPreview(raw, "/fixture");
  assert.deepEqual(preview, raw);
  assert.deepEqual(parsePatchPreview(raw, "/fixture/./"), raw);
  assert.throws(
    () => parsePatchPreview(raw, "/elsewhere"),
    /No files were changed/,
  );
  assert.throws(
    () =>
      parsePatchPreview(
        {
          ...raw,
          diffs: [
            { change: { ...change, from: "../outside" }, diff: "reviewed" },
          ],
        },
        "/fixture",
      ),
    /Invalid Harmony patch preview/,
  );
  const result = { changes: [change], diffs: raw.diffs };
  assert.deepEqual(parsePatchApplied(result, preview), result);
  assert.throws(
    () =>
      parsePatchApplied(
        { ...result, diffs: [{ change, diff: "different" }] },
        preview,
      ),
    /Verify the workspace/,
  );
  assert.throws(
    () =>
      parsePatchApplied(
        { ...result, changes: [{ ...change, path: "docs/c" }] },
        preview,
      ),
    /Verify the workspace/,
  );
  const partial = {
    completed: [],
    failed: {
      change,
      step: "move_source",
      destination_written: true,
      code: "stale_patch",
    },
  };
  assert.deepEqual(parsePartialApply(partial, preview), partial);
  const at = (path: string) => ({
    ...partial,
    failed: { ...partial.failed, path },
  });
  assert.deepEqual(
    parsePartialApply(at(change.from), preview),
    at(change.from),
  );
  assert.equal(parsePartialApply(at(change.path), preview), undefined);
  assert.equal(parsePartialApply(at("unreviewed"), preview), undefined);
  assert.equal(
    parsePartialApply(
      { ...partial, untrusted_extra: "not a report field" },
      preview,
    ),
    undefined,
  );
});

test("syntax reports preserve raw paths but reject invalid operation variants", () => {
  const raw = {
    operations: [
      { kind: "move", line: 2, path: "../unresolved", to: "./later", hunks: 1 },
    ],
  };
  assert.deepEqual(parsePatchSyntax(raw), raw);
  assert.throws(
    () =>
      parsePatchSyntax({
        operations: [{ kind: "move", line: 2, path: "note", hunks: 1 }],
      }),
    /Invalid/,
  );
  assert.equal(syntaxErrorLine({ line: 2 }), 2);
  assert.equal(syntaxErrorLine({ line: 0 }), undefined);
});

test("the progressive call preview counts complete directives without exposing paths or contents", () => {
  const args = {
    patchText:
      "*** Begin Patch\n*** Add File: private.txt\n+secret contents\n*** Delete File: not-yet",
  };
  const partial = previewPatchCall(args, false).render(80);
  assert.deepEqual(partial, [
    "Receiving patch proposal (unverified)",
    "Add: 1",
  ]);
  const complete = previewPatchCall(args, true).render(80);
  assert.deepEqual(complete, [
    "Patch proposal (not a write receipt)",
    "Add: 1 / Delete: 1",
  ]);
  assert.doesNotMatch(
    complete.join(" "),
    /private.txt|secret contents|not-yet/,
  );
  assert.deepEqual(
    previewPatchCall(
      { patchText: "not a patch\n*** Add File: nope\n" },
      false,
    ).render(80),
    ["Receiving patch proposal (unverified)"],
  );
});

test("strict previews and applied receipts must both attest the dedicated tmpfs", () => {
  const raw = { workspace: "/fixture", approval: "a".repeat(64), diffs: [] };
  const proof = { confinement: "dedicated_tmpfs" } as const;
  const strict = parsePatchPreview({ ...raw, ...proof }, "/fixture", "tmpfs");
  assert.match(patchReviewBody(strict, false), /Verified boundary/);
  assert.doesNotMatch(
    patchReviewBody(parsePatchPreview(raw, "/fixture"), false),
    /Verified boundary/,
  );
  assert.throws(
    () => parsePatchPreview(raw, "/fixture", "tmpfs"),
    /No files were changed/,
  );
  assert.throws(
    () => parsePatchPreview({ ...raw, ...proof }, "/fixture"),
    /No files were changed/,
  );
  assert.throws(
    () => parsePatchApplied({ changes: [], diffs: [] }, strict),
    /Verify the workspace/,
  );
  assert.deepEqual(
    parsePatchApplied({ changes: [], diffs: [], ...proof }, strict),
    { changes: [], diffs: [], ...proof },
  );
});
