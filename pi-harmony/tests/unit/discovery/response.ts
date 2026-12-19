import assert from "node:assert/strict";
import { test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request } from "../../../src/transport/request.ts";
import { harmonyBin } from "../../fixtures/paths.ts";
import {
  parseListing,
  parseListReview,
  parseSearch,
} from "../../../src/discovery/schema.ts";

test("listings use bytewise ordering and stay within the exact approved page", () => {
  const input = { path: "./docs", after: "A", limit: 2 };
  const review = {
    path: "docs",
    workspace: "/work",
    review_id: "d-a-1",
    after: "A",
    limit: 2,
  };
  assert.deepEqual(parseListReview(review, input, "/work"), review);
  assert.throws(
    () => parseListReview({ ...review, entries: [] }, input, "/work"),
    /did not match/,
  );
  assert.throws(
    () => parseListReview({ ...review, after: "B" }, input, "/work"),
    /did not match/,
  );
  const entries = [
    { name: "\uE000", kind: "file" },
    { name: "🦀", kind: "directory" },
  ];
  const page = { path: "docs", entries, next_after: "🦀", skipped_non_utf8: 0 };
  assert.deepEqual(parseListing(page, input), page);
  assert.throws(
    () => parseListing({ ...page, entries: [...entries].reverse() }, input),
    /order/,
  );
  assert.throws(
    () => parseListing({ ...page, next_after: "Z" }, input),
    /cursor/,
  );
  assert.throws(
    () =>
      parseListing(
        { ...page, entries: [{ name: "../other", kind: "file" }] },
        input,
      ),
    /order/,
  );
  assert.throws(
    () => parseListing(page, { ...input, limit: 1 }),
    /different directory page/,
  );
});

test("find and grep reject paths outside their requested subtree and invalid excerpts", () => {
  const scope = { path: "docs", limit: 3, context: 1 };
  assert.deepEqual(
    parseSearch(
      "fs.find",
      { paths: ["docs/a", "docs/b"], truncated: false },
      scope,
    ),
    { paths: ["docs/a", "docs/b"], truncated: false },
  );
  assert.throws(
    () =>
      parseSearch(
        "fs.find",
        { paths: ["docs/../elsewhere"], truncated: false },
        scope,
      ),
    /Invalid/,
  );
  const partial = {
    paths: ["docs/a"],
    truncated: true,
    truncation_reason: "result_limit",
  };
  assert.deepEqual(parseSearch("fs.find", partial, scope), partial);
  assert.throws(
    () => parseSearch("fs.find", { ...partial, truncated: false }, scope),
    /Invalid/,
  );
  assert.throws(
    () =>
      parseSearch(
        "fs.find",
        { ...partial, truncation_reason: "unexpected" },
        scope,
      ),
    /Invalid/,
  );
  const match = {
    text: "excerpt",
    line_truncated: true,
    excerpt_byte_offset: 4,
    match_start_byte: 5,
    match_end_byte: 8,
  };
  const row = {
    path: "docs/a",
    line: 1,
    match,
    before: [],
    after: [{ text: "context", line_truncated: false }],
  };
  const result = { matches: [row], skipped_files: 0, truncated: false };
  assert.deepEqual(parseSearch("fs.grep", result, scope), result);
  assert.throws(
    () =>
      parseSearch(
        "fs.grep",
        { ...result, matches: [{ ...row, path: "docs-other/a" }] },
        scope,
      ),
    /Invalid/,
  );
  assert.throws(
    () =>
      parseSearch(
        "fs.grep",
        {
          ...result,
          matches: [{ ...row, match: { ...match, match_end_byte: 3 } }],
        },
        scope,
      ),
    /Invalid/,
  );
  assert.throws(
    () => parseSearch("fs.grep", result, { ...scope, context: 0 }),
    /Invalid/,
  );
  const excerpt = (start: number, end: number) => ({
    ...result,
    matches: [
      {
        ...row,
        match: {
          ...match,
          text: "a🦀b",
          match_start_byte: start,
          match_end_byte: end,
        },
      },
    ],
  });
  assert.deepEqual(
    parseSearch("fs.grep", excerpt(9, 30), scope),
    excerpt(9, 30),
  ); // End can be outside.
  assert.deepEqual(
    parseSearch("fs.grep", excerpt(10, 10), scope),
    excerpt(10, 10),
  ); // Empty match at EOF.
  for (const [start, end] of [
    [6, 9],
    [10, 11],
    [11, 12],
  ] as const) {
    assert.throws(
      () => parseSearch("fs.grep", excerpt(start, end), scope),
      /Invalid/,
    );
  }
});

test.skipIf(process.platform !== "linux")(
  "find and grep validate results from the real Rust backend",
  async () => {
    const cwd = await mkdtemp(join(tmpdir(), "harmony-discovery-schema-"));
    const previous = process.env.HARMONY_BIN;
    try {
      process.env.HARMONY_BIN = harmonyBin;
      await mkdir(join(cwd, "docs"));
      await writeFile(join(cwd, "docs", "note.txt"), "before\nhello\nafter\n");
      const find = { path: "docs", pattern: "*.txt" };
      const paths: unknown = await request("fs.find", cwd, undefined, {
        params: find,
      });
      assert.deepEqual(parseSearch("fs.find", paths, find), {
        paths: ["docs/note.txt"],
        truncated: false,
      });
      const grep = { path: "docs", pattern: "hello", context: 1 };
      const matches: unknown = await request("fs.grep", cwd, undefined, {
        params: grep,
      });
      assert.deepEqual(parseSearch("fs.grep", matches, grep), {
        matches: [
          {
            path: "docs/note.txt",
            line: 2,
            match: { text: "hello", line_truncated: false },
            before: [{ text: "before", line_truncated: false }],
            after: [{ text: "after", line_truncated: false }],
          },
        ],
        skipped_files: 0,
        truncated: false,
      });
      await writeFile(join(cwd, "docs", "second.txt"), "hello");
      for (const operation of ["fs.find", "fs.grep"] as const) {
        const params = { ...(operation === "fs.find" ? find : grep), limit: 1 };
        const partial = parseSearch(
          operation,
          await request(operation, cwd, undefined, { params }),
          params,
        );
        assert.equal(partial.truncated, true);
        assert.equal(partial.truncation_reason, "result_limit");
      }
      await writeFile(
        join(cwd, "docs", "long.txt"),
        "🦀".repeat(3000) + "target:" + "é".repeat(3000),
      );
      const clipped = { path: "docs/long.txt", pattern: "target:.+" };
      const backend: unknown = await request("fs.grep", cwd, undefined, {
        params: clipped,
      });
      const result = parseSearch("fs.grep", backend, clipped);
      assert.ok("matches" in result);
      assert.equal(result.matches[0]?.match.line_truncated, true);
    } finally {
      if (previous === undefined) delete process.env.HARMONY_BIN;
      else process.env.HARMONY_BIN = previous;
      await rm(cwd, { recursive: true, force: true });
    }
  },
);
