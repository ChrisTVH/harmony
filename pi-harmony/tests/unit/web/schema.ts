import assert from "node:assert/strict";
import { test } from "bun:test";
import {
  parseProviders,
  parseSearchResult,
} from "../../../src/web/search/schema.ts";
import {
  parseFetched,
  parseFetchPage,
  parseFetchPreview,
} from "../../../src/web/fetch/schema.ts";

test("search results use only providers included in the review and validated links", () => {
  const providers = {
    providers: [{ id: "fixture", name: "Fixture", state: "available" }],
  };
  assert.deepEqual(parseProviders(providers), providers);
  assert.throws(
    () =>
      parseProviders({
        providers: [{ ...providers.providers[0], state: "unknown" }],
      }),
    /No query was sent/,
  );
  const result = {
    provider: "fixture",
    results: [{ url: "https://example.org/guide", title: "Guide" }],
  };
  assert.deepEqual(parseSearchResult(result, ["fixture"]), result);
  assert.throws(
    () => parseSearchResult(result, ["elsewhere"]),
    /Invalid Harmony web search result/,
  );
  for (const url of [
    "file:///example",
    "https://user@example.org/",
    "https://example.org/x\u202By",
  ]) {
    assert.throws(
      () => parseSearchResult({ ...result, results: [{ url }] }, ["fixture"]),
      /Invalid Harmony web search result/,
    );
  }
});

test("fetch pages preserve exact reviewed URL, media type, provenance and UTF-8 cursor", () => {
  const url = "https://example.org/guide";
  assert.equal(parseFetchPreview({ url }, url + "#title"), url);
  assert.throws(
    () => parseFetchPreview({ url: url + "?other" }, url),
    /did not match/,
  );
  const document = { url, content_type: "text/plain", text: "🦀help" };
  assert.deepEqual(parseFetched(document, url), document);
  assert.throws(
    () => parseFetched({ ...document, content_type: "application/pdf" }, url),
    /did not match/,
  );
  const raw = {
    ...document,
    text: "🦀",
    trust: "untrusted_external",
    offset: 0,
    next_offset: 4,
    total_bytes: 8,
  };
  const first = parseFetchPage(raw, url, 0);
  assert.throws(
    () => parseFetchPage({ ...raw, next_offset: 2 }, url, 0),
    /Invalid Harmony web fetch page/,
  );
  for (const change of [
    { url: url + "2" },
    { trust: "trusted" },
    { content_type: "text/html" },
    { total_bytes: 10 },
  ]) {
    assert.throws(
      () =>
        parseFetchPage(
          { ...raw, text: "help", offset: 4, next_offset: null, ...change },
          url,
          4,
          first,
        ),
      /Invalid Harmony web fetch page/,
    );
  }
});
