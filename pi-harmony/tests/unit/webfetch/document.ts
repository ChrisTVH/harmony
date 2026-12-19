import assert from "node:assert/strict";
import { test } from "bun:test";
import {
  readPages,
  type FetchStream,
} from "../../../src/web/fetch/document.ts";
import { readableText } from "../../../src/web/fetch/text.ts";
import {
  literalWeb,
  visibleWebField,
} from "../../../src/web/shared/evidence.ts";

const url = "https://example.org/";
const first = "<style>/* " + "stylesheet ".repeat(4000) + "*/";
const second = "</style><main><h1>Guide</h1><p>Reference details.</p></main>";
const total = Buffer.byteLength(first + second);
const base = {
  url,
  content_type: "text/html",
  trust: "untrusted_external",
  total_bytes: total,
};
const cursor = Buffer.byteLength(first);

test("gets all pages before extracting a late article, without refetching", async () => {
  const calls: unknown[] = [];
  let closed = false;
  const stream: FetchStream = {
    async request(operation, params) {
      calls.push([operation, params]);
      return operation === "webfetch.get"
        ? { ...base, text: first, offset: 0, next_offset: cursor }
        : { ...base, text: second, offset: cursor, next_offset: null };
    },
    async close() {
      closed = true;
    },
  };
  const result = await readPages(stream, url, new AbortController().signal);
  assert.ok("content_type" in result);
  assert.equal(
    readableText(result.content_type, result.text).text,
    "Guide\nReference details.",
  );
  assert.deepEqual(calls, [
    ["webfetch.get", { url, complete: true }],
    ["webfetch.next", { offset: cursor }],
  ]);
  assert.ok(closed);
});

test("invalid continuation does not expose partial content", async () => {
  let closed = false;
  const stream: FetchStream = {
    async request(operation) {
      return operation === "webfetch.get"
        ? { ...base, text: first, offset: 0, next_offset: cursor }
        : { ...base, text: second, offset: 0, next_offset: null };
    },
    async close() {
      closed = true;
    },
  };
  await assert.rejects(
    readPages(stream, url, new AbortController().signal),
    /Invalid Harmony web fetch page/,
  );
  assert.ok(closed);
});

test("external evidence shows directional controls and caps rendered bytes", () => {
  assert.equal(visibleWebField("A\u202BB"), "A\\u{202b}B");
  const shown = literalWeb("Line 🦀\n".repeat(6000));
  assert.ok(shown.truncated);
  assert.ok(Buffer.byteLength(shown.body, "utf8") <= 36 * 1024);
  assert.ok(!shown.body.includes("�"));
});

test("Webfetch reports a redirect without issuing a second request or opening a cursor", async () => {
  const start = "https://example.org/guide";
  const destination = "https://docs.example.net/guide";
  let closed = false;
  let calls = 0;
  const reply = await readPages(
    {
      async request(operation, params) {
        assert.equal(++calls, 1);
        assert.equal(operation, "webfetch.get");
        assert.deepEqual(params, {
          url: start,
          complete: true,
          report_redirect: true,
        });
        return { url: start, redirect_url: destination };
      },
      async close() {
        closed = true;
      },
    },
    start,
    new AbortController().signal,
    { reportRedirect: true },
  );
  assert.deepEqual(reply, { url: start, redirect_url: destination });
  assert.ok(closed);
});
