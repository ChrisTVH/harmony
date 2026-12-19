import assert from "node:assert/strict";
import { test } from "bun:test";
import {
  bindDraft,
  inlineAttachmentSize,
  type DraftAttachment,
} from "../../../src/attachments/draft.ts";
import { pastedAttachmentPath } from "../../../src/attachments/candidates.ts";

test("attachment draft accepts only exact live chips and never reconstructs a file from copied text", () => {
  const text = "⟦Text nonce · notes.md⟧";
  const reference = "⟦Ref distinct · other.md⟧";
  const item: DraftAttachment = {
    selection: {
      path: "notes.md",
      kind: "file",
      mode: "attach",
      media: "text",
    },
  };
  const draft = new Map<string, DraftAttachment>([
    [text, item],
    [
      reference,
      {
        selection: { path: "nested/other.md", kind: "file", mode: "reference" },
      },
    ],
  ]);
  assert.equal(bindDraft("⟦Text bogus · notes.md⟧", draft), undefined);
  assert.equal(bindDraft(text, new Map()), undefined);
  const turn = bindDraft(text + " " + text + " " + reference, draft);
  assert.deepEqual(turn?.attachments, [item]);
  assert.equal(turn?.titleProse, "");
  assert.equal(
    bindDraft("Consulta " + reference + " para el resumen", draft)
      ?.titleProse.trim()
      .replace(/ +/g, " "),
    "Consulta para el resumen",
  );
  assert.match(turn?.text ?? "", /Reference: "nested\/other\.md"/u);
  assert.equal(
    inlineAttachmentSize([
      { type: "text", text: "á" },
      { type: "image", mimeType: "image/png", data: "ABCD" },
    ]),
    6,
  );
});

test("drag and paste use only a single explicit local path spelling", () => {
  assert.equal(
    pastedAttachmentPath("'/project/photo name.png'"),
    "/project/photo name.png",
  );
  assert.equal(
    pastedAttachmentPath("/project/photo\\ name.png"),
    "/project/photo name.png",
  );
  assert.equal(
    pastedAttachmentPath("file:///project/photo%20name.png"),
    "/project/photo name.png",
  );
  for (const input of [
    "A normal sentence",
    "/path and more",
    "https://example.com/image.png",
    "file://remote/photo.png",
    "file:///project/photo.png?download=1",
    "/project/../external",
    "/project/.git/config",
    "/a\nb",
  ]) {
    assert.equal(pastedAttachmentPath(input), undefined);
  }
});
