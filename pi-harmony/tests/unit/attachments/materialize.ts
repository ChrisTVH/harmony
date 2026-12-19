import assert from "node:assert/strict";
import { test } from "bun:test";
import { attachmentSelection } from "../../../src/attachments/materialize.ts";

const workspace = process.cwd();

test("terminal attachments bind explicit text ranges and one PDF page", () => {
  const range = attachmentSelection(workspace, {
    path: "./src//components/output.ts",
    kind: "text",
    start: 10,
    end: 20,
  });
  assert.deepEqual(range.input, {
    path: "src/components/output.ts",
    offset: 10,
    limit: 11,
  });
  assert.equal(range.external, false);
  assert.deepEqual(
    attachmentSelection(workspace, {
      path: "notes.txt",
      kind: "text",
      start: 7,
    }).input,
    { path: "notes.txt", offset: 7, limit: 1 },
  );
  assert.equal(
    attachmentSelection(workspace, { path: "notes.txt", kind: "text" }).input
      .limit,
    2000,
  );
  const pdfText = attachmentSelection(workspace, {
    path: "paper.pdf",
    kind: "pdf-text",
    page: 2,
    start: 7,
    end: 7,
  });
  assert.deepEqual(pdfText.input, {
    path: "paper.pdf",
    page: 2,
    offset: 7,
    limit: 1,
  });
  assert.equal(pdfText.visual, false);
  const pdfImage = attachmentSelection(workspace, {
    path: "paper.pdf",
    kind: "pdf-image",
  });
  assert.deepEqual(pdfImage.input, { path: "paper.pdf", page: 1 });
  assert.equal(pdfImage.visual, true);
  assert.deepEqual(
    attachmentSelection(workspace, { path: ".", kind: "directory" }).input,
    { path: "." },
  );
});

test("terminal attachments reject control paths, escape components and unsupported ranges", () => {
  for (const path of [
    "../outside.txt",
    "a/../outside.txt",
    ".GiT/config",
    "a\nfile",
    "a\x1bfile",
    "/tmp/harmony/test",
  ]) {
    assert.throws(() => attachmentSelection(workspace, { path, kind: "text" }));
  }
  assert.throws(() =>
    attachmentSelection(workspace, {
      path: "1.txt",
      kind: "text",
      start: 2,
      end: 1,
    }),
  );
  assert.throws(() =>
    attachmentSelection(workspace, { path: "1.txt", kind: "text", end: 2001 }),
  );
  assert.throws(() =>
    attachmentSelection(workspace, { path: "1.txt", kind: "text", page: 1 }),
  );
  assert.throws(() =>
    attachmentSelection(workspace, { path: "1.png", kind: "image", end: 20 }),
  );
  assert.throws(() =>
    attachmentSelection(workspace, { path: "dir/", kind: "text" }),
  );
});

test("terminal attachments distinguish scoped absolute paths from exact external text and raster", () => {
  const inScope = attachmentSelection(workspace, {
    path: workspace + "/nested/text.md",
    kind: "text",
  });
  assert.deepEqual(inScope.input, {
    path: "nested/text.md",
    offset: 1,
    limit: 2000,
  });
  assert.equal(inScope.external, false);
  assert.equal(
    attachmentSelection(workspace, { path: "/external/notes.md", kind: "text" })
      .external,
    true,
  );
  assert.equal(
    attachmentSelection(workspace, {
      path: "/external/photo.png",
      kind: "image",
    }).external,
    true,
  );
  for (const kind of ["pdf-image", "pdf-text", "directory"] as const) {
    assert.throws(
      () => attachmentSelection(workspace, { path: "/external/content", kind }),
      /outside the project/,
    );
  }
  assert.throws(
    () =>
      attachmentSelection(workspace, {
        path: "/external/notes.md",
        kind: "text",
        start: 1,
      }),
    /outside the project/,
  );
});
