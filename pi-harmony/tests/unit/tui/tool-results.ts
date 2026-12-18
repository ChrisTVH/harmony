import assert from "node:assert/strict";
import { test } from "bun:test";
import type { AgentToolResult, Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { harmonyResultRenderer } from "../../../src/tui/renderers/tool-results.ts";

const theme = { fg: (_tone: string, text: string) => text } as Theme;
function rows(tool: string, text: string, expanded = false, details: unknown = {}, isError = false, width = 100): string[] {
	const context = { isError, keyHint: (_key: string, label: string) => "Ctrl+O " + label } as Parameters<NonNullable<ReturnType<typeof harmonyResultRenderer>>>[3];
	const result: AgentToolResult<unknown> = { content: [{ type: "text", text }], details };
	const render = harmonyResultRenderer(tool);
	assert.ok(render);
	const displayed = render(result, { expanded, isPartial: false }, theme, context).render(width);
	assert.equal(result.content[0]?.type === "text" && result.content[0].text, text);
	assert.equal(result.details, details);
	assert.ok(displayed.every(line => visibleWidth(line) <= width));
	return displayed.map(line => line.trimEnd());
}

test("directory result previews names, types and pagination, without changing the payload", () => {
	const dirs = ["dir", ...Array.from({ length: 12 }, (_, index) => "file-" + index)];
	const packet = JSON.stringify({ path: "docs", entries: [
		{ kind: "directory", name: dirs[0] },
		...dirs.slice(1).map(name => ({ kind: "file", name })),
		{ kind: "symlink", name: "alias" },
	], next_after: "alias", skipped_non_utf8: 1 });
	const preview = rows("harmony_ls", packet);
	assert.deepEqual(preview.slice(0, 3), ["docs · 14 entries", "dir/", "file-0"]);
	assert.ok(preview.includes('Next page after: "alias"'));
	assert.ok(preview.includes("1 non-UTF-8 name skipped"));
	assert.ok(preview.at(-1)?.includes("Ctrl+O to expand"));
	assert.ok(!preview.includes("file-11"));
	const expanded = rows("harmony_ls", packet, true);
	assert.ok(expanded.includes("file-11"));
	assert.ok(expanded.includes("alias  (symlink)"));
	assert.ok(!expanded.join("\n").includes("Ctrl+O"));
});

test("grep previews the location, preserves expanded context and escapes terminal controls", () => {
	const packet = JSON.stringify({ matches: [{ path: "docs/file", line: 12,
		match: { text: "\u001b]52;data\u0007", line_truncated: true },
		before: [{ text: "earlier", line_truncated: false }], after: [{ text: "later", line_truncated: false }],
	}], skipped_files: 2, truncated: true });
	const result = rows("harmony_grep", packet, true);
	assert.ok(result.includes("1 match"));
	assert.ok(result.some(row => row.includes("docs/file:12") && row.includes("\\u{1b}") && row.includes("[excerpt]")));
	assert.ok(result.includes("  Before │ earlier"));
	assert.ok(result.includes("  After  │ later"));
	assert.ok(result.includes("2 files skipped"));
	assert.ok(!rows("harmony_grep", packet).includes("  Before │ earlier"));
	assert.ok(result.every(line => !line.includes("\u001b")));
});

test("protected details never become visible, and ordinary text, errors and wrapping survive", () => {
	const receipt = "[Harmony: file output not retained.]";
	assert.deepEqual(rows("harmony_read", receipt, false, { text: "Never render this" }), [receipt]);
	assert.deepEqual(rows("harmony_read", "1: example"), ["1: example"]);
	assert.deepEqual(rows("harmony_ls", "Permission denied", false, {}, true), ["Permission denied"]);
	assert.deepEqual(rows("harmony_status", '{"ready":true,"protocol_version":1}'),
		["Harmony backend ready", "Protocol version: 1"]);
	assert.ok(rows("harmony_find", '{"paths":["docs/very-long-filename.md"],"truncated":false}', true, {}, false, 9).length > 2);
	const long = "1: " + "x".repeat(2000);
	const compact = rows("harmony_read", long, false, {}, false, 115);
	assert.equal(compact.length, 2);
	assert.ok(compact[1]?.includes("Ctrl+O"));
	assert.ok(rows("harmony_read", long, true, {}, false, 115).length > 10);
	assert.equal(harmonyResultRenderer("harmony_view"), undefined);
	assert.equal(harmonyResultRenderer("harmony_secret"), undefined);
	assert.equal(harmonyResultRenderer("read"), undefined);
});
