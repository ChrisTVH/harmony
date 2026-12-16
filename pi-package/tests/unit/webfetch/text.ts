import assert from "node:assert/strict";
import { test } from "bun:test";
import { readableText } from "../../../src/web/fetch/text.ts";

test("HTML reading keeps text without executable or hidden content", () => {
	const result = readableText("text/html", '<head><title>hidden title</title></head><article><h1>Guide &amp; reference</h1><p>First <a href="https://example.org/">link</a>.</p><script>hidden script</script><div hidden>hidden div</div></article>');
	assert.deepEqual(result, { mode: "text", text: "Guide & reference\nFirst link." });
});

test("HTML permits an omitted closing head tag without losing the first heading", () => {
	const markup = "<!doctype html><html><head><title>Document title</title><style>p {color: red}</style><body><h1>Visible heading</h1><p>Visible text</p>";
	assert.deepEqual(readableText("text/html", markup), { mode: "text", text: "Visible heading\nVisible text" });
});

test("HTML strips simple inline hidden nodes and never substitutes source for text", () => {
	const result = readableText("text/html", '<article><p>Visible</p><p style="display: none !important">Archived draft</p></article>');
	assert.equal(result.text, "Visible");
	const previous = Object.getOwnPropertyDescriptor(globalThis, "HTMLRewriter");
	assert.ok(previous);
	Object.defineProperty(globalThis, "HTMLRewriter", { configurable: true, value: undefined });
	try {
		assert.throws(() => readableText("text/html", "<p>Source</p>"), /Raw HTML was not returned/);
	} finally {
		Object.defineProperty(globalThis, "HTMLRewriter", previous);
	}
});
