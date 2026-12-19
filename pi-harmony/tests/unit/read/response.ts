import assert from "node:assert/strict";
import { test } from "bun:test";
import { parseReadReview } from "../../../src/read/approval.ts";
import { assembleImage } from "../../../src/read/image.ts";
import {
  IMAGE_CHUNK,
  parseImagePage,
  parseTextPage,
} from "../../../src/read/schema.ts";

test("text replies must match requested lines, byte offsets and PDF page", () => {
  const text = {
    kind: "text",
    offset: 2,
    content: "line\r\n",
    next: 3,
    oversized: null,
  };
  assert.equal(
    parseTextPage(text, { offset: 2, limit: 1 }).content,
    "line\r\n",
  );
  assert.equal(
    parseTextPage({ ...text, kind: "docx_text" }, { offset: -1 }).kind,
    "docx_text",
  );
  assert.throws(
    () =>
      parseTextPage({ ...text, raw: "not a response field" }, { offset: 2 }),
    /Invalid/,
  );
  assert.throws(() => parseTextPage(text, { offset: 1 }), /Invalid/);
  assert.throws(
    () => parseTextPage({ ...text, next: 4 }, { offset: 2 }),
    /Invalid/,
  );
  assert.throws(
    () => parseTextPage(text, { offset: 2, line_byte_offset: 3 }),
    /Invalid/,
  );
  const fragment = {
    kind: "text",
    offset: 2,
    content: "",
    next: 3,
    oversized: {
      line: 2,
      bytes: 12,
      excerpt: "🦀",
      line_byte_offset: 4,
      next_line_byte_offset: 8,
    },
  };
  assert.deepEqual(
    parseTextPage(fragment, { offset: 2, line_byte_offset: 4 }),
    fragment,
  );
  assert.throws(
    () => parseTextPage(fragment, { offset: 2, line_byte_offset: 3 }),
    /fragment/,
  );
  assert.throws(
    () =>
      parseTextPage(
        {
          ...fragment,
          oversized: { ...fragment.oversized, next_line_byte_offset: 7 },
        },
        { offset: 2, line_byte_offset: 4 },
      ),
    /fragment/,
  );
  const pdf = {
    ...text,
    kind: "pdf_text",
    page: 2,
    page_count: 2,
    next_page: null,
  };
  assert.equal(parseTextPage(pdf, { offset: 2, page: 2 }).kind, "pdf_text");
  assert.throws(
    () => parseTextPage(pdf, { offset: 2, page: 1 }),
    /different PDF page/,
  );
  assert.throws(
    () => parseTextPage({ ...pdf, next_page: 3 }, { offset: 2, page: 2 }),
    /different PDF page/,
  );
});

test("a file review fails before approval when a binding or shape does not match", () => {
  const input = {
    path: "./docs/note",
    view: "text" as const,
    offset: 2,
    limit: 1,
  };
  const result = {
    path: "docs/note",
    workspace: "/work",
    review_id: "d-a-1",
    view: "text",
    offset: 2,
    limit: 1,
    line_byte_offset: null,
    page: null,
  };
  assert.deepEqual(parseReadReview(result, input, "/work"), result);
  for (const wrong of [
    { workspace: "/elsewhere" },
    { path: "docs/other" },
    { offset: 1 },
    { limit: 2 },
    { view: "image" },
    { page: 2 },
    { content: "not allowed in a review" },
  ]) {
    assert.throws(
      () => parseReadReview({ ...result, ...wrong }, input, "/work"),
      /did not match/,
    );
  }
});

test("multipart images bind canonical bytes, cursor, revision and PDF metadata", async () => {
  const bytes = Buffer.alloc(IMAGE_CHUNK + 1, 0x61);
  const raw = {
    kind: "image",
    mime: "image/png",
    source_mime: "application/pdf",
    page: 2,
    page_count: 3,
    next_page: 3,
    revision: "1:2:3:4:5:6:7",
    total_bytes: bytes.length,
    byte_offset: 0,
    next_byte_offset: IMAGE_CHUNK,
    data: bytes.subarray(0, IMAGE_CHUNK).toString("base64"),
  };
  const first = parseImagePage(raw, 2);
  const tail = {
    ...raw,
    byte_offset: IMAGE_CHUNK,
    next_byte_offset: null,
    data: "YQ==",
  };
  const verified = await assembleImage(
    first,
    {
      async request(operation, params) {
        assert.equal(operation, "read.continue");
        assert.deepEqual(params, { review_id: "d-a-1", offset: IMAGE_CHUNK });
        return tail;
      },
    },
    "report.pdf",
    undefined,
    "d-a-1",
  );
  assert.equal(verified.data, bytes.toString("base64"));

  for (const wrong of [
    { revision: "1:2:3:4:5:6:8" },
    { byte_offset: 0 },
    { page: 1 },
    { page_count: 4, next_page: 3 },
    { data: "YR==" },
    { next_byte_offset: 1 },
  ]) {
    await assert.rejects(
      assembleImage(
        first,
        {
          async request() {
            return { ...tail, ...wrong };
          },
        },
        "report.pdf",
      ),
    );
  }
  assert.throws(
    () => parseImagePage({ ...raw, mime: "image/jpeg" }, 2),
    /Invalid/,
  );
  assert.throws(
    () => parseImagePage({ ...raw, source_mime: "image/svg+xml" }),
    /Invalid/,
  );
});

test("the raster frame must describe the exact requested detail and prepared format", () => {
  const raw = {
    kind: "image",
    mime: "image/png",
    source_mime: "image/webp",
    total_bytes: 3,
    byte_offset: 0,
    next_byte_offset: null,
    data: "AAAA",
    revision: "1:2:3:4:5:6:7:" + "a".repeat(64),
    raster: {
      source_width: 1600,
      source_height: 900,
      width: 960,
      height: 540,
      detail: "standard",
    },
  };
  assert.deepEqual(parseImagePage(raw), raw);
  const embedded = {
    ...raw,
    embedded: {
      format: "docx",
      name: "word/media/approved.webp",
      count: 2,
      index: 1,
    },
  };
  assert.deepEqual(
    parseImagePage(
      embedded,
      undefined,
      undefined,
      1,
      "word/media/approved.webp",
    ),
    embedded,
  );
  assert.throws(
    () =>
      parseImagePage(
        embedded,
        undefined,
        undefined,
        1,
        "word/media/different.webp",
      ),
    /different embedded image/,
  );
  assert.throws(
    () => parseImagePage(raw, undefined, "high"),
    /raster preparation/,
  );
  assert.throws(
    () => parseImagePage({ ...raw, mime: "image/jpeg" }),
    /raster preparation/,
  );
  assert.throws(
    () => parseImagePage({ ...raw, raster: { ...raw.raster, width: 961 } }),
    /raster preparation/,
  );
  const { raster: _, ...unprepared } = raw;
  assert.throws(() => parseImagePage(unprepared), /Invalid Harmony image page/);
});
