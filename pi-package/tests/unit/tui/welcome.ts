import assert from "node:assert/strict";
import { test } from "bun:test";
import { centerWelcomeBlock, compactWelcomeResources, formatWelcomeNotice, renderNamedStartupResources } from "../../../src/tui/components/welcome-resources.ts";
import { visibleWidth } from "@earendil-works/pi-tui";
import { insetWelcomeRows, welcomeDetails, welcomeGeometry } from "../../../src/tui/components/welcome.ts";
import { welcomeBanner, welcomeBannerHeight } from "../../../src/tui/components/welcome-wordmark.ts";

const theme = { fg: (_role: string, text: string) => text };

test("welcome balances a 75-column editor in a 115 × 35 window and falls back below its minimum", () => {
	assert.deepEqual(welcomeGeometry(115, 35), { width: 75, left: 20 });
	assert.equal(welcomeGeometry(35, 35), undefined);
	assert.equal(welcomeGeometry(115, 19), undefined);
	const banner = welcomeBanner(theme, 115, 35);
	assert.equal(banner.length, welcomeBannerHeight(115, 35));
	assert.ok(banner.every(row => visibleWidth(row) <= 115));
	assert.match(banner.join("\n"), /[▀▄]/u);
});

test("Resonance paints all seven Aquarelle letter roles and aligns the wordmark", () => {
	const roles = new Set<string>();
	const branded = { fg: (role: string, text: string) => { roles.add(role); return text; } };
	const rows = welcomeBanner(branded, 115, 35);
	assert.deepEqual([...roles].sort(), ["accent", "border", "mdHeading", "mdLink", "success", "thinkingXhigh", "toolDiffAdded"]);
	assert.ok(rows.slice(1).every(row => row.startsWith(" ".repeat(28)) && visibleWidth(row) <= 87));
	// Keep the H bridge level and the last half-row of the y descender intact.
	assert.deepEqual(rows.slice(1, 6).map(row => row.slice(28, 36)),
		["██    ██", "██    ██", "████████", "██    ██", "▀█    █▀"]);
	assert.match(rows[6]!, /^ {52}🬭{11} {17}▄▄█▀$/u);
	assert.match(rows[7]!, /^ {49}🬋{16} {15}▀▀$/u);
	assert.match(rows[8]!, /^ {52}🬂{11}$/u);
});

test("narrow and short terminals use a centered tricolor H instead of cropping the wordmark", () => {
	assert.deepEqual(welcomeGeometry(48, 35), { width: 44, left: 2 });
	for (const [columns, height] of [[48, 35], [115, 23]] as const) {
		const roles = new Set<string>();
		const compact = welcomeBanner({ fg: (role, text) => { roles.add(role); return text; } }, columns, height);
		assert.deepEqual(compact.map(row => row.trim()), ["", "█▄█", "█ █"]);
		assert.deepEqual([...roles], ["accent", "border", "success"]);
		assert.equal(compact[1]?.search(/\S/u), Math.floor((columns - 3) / 2));
		assert.equal(compact.length, welcomeBannerHeight(columns, height));
	}
});

test("welcome metadata is display-only and cannot inject controls or widen the editor", () => {
	const rows = welcomeDetails(theme, { agent: "harmony", model: "Luna", path: "\x1b]danger\x07" + "x".repeat(100) }, 60, 72);
	assert.equal(rows[0]?.trim(), "harmony · Luna");
	assert.ok(rows.every(row => !/[\p{Cc}\p{Cf}]/u.test(row.replaceAll("\x1b[0m", "")) && visibleWidth(row) <= 72));
});

test("welcome distinguishes the project from an agent with the same name", () => {
	const rows = welcomeDetails(theme, { agent: "harmony", model: "Luna", path: "harmony", shortcuts: "/ commands" }, 75, 115);
	assert.deepEqual(rows.map(row => row.trim()), ["harmony · Luna", "Project: harmony  ·  / commands"]);
});

test("startup resources share a row and native warnings are still displayed verbatim", () => {
	const data = ["", "[Context]", "  AGENTS.md", "", "[Skills]", "  catalog-docs, commit-standard, documentation-writer, managing-gitignores", "",
		"[Extensions]", "  pi-package", "", "[Skill warnings]", "  Fixture warning"];
	const compact = compactWelcomeResources(data, 75, 115, theme);
	assert.equal(compact[0]?.trim(), "Context: AGENTS.md  ·  Skills: 4  ·  Extensions: pi-package");
	assert.equal(compact[0]?.search(/\S/u), Math.floor((115 - visibleWidth(compact[0]!.trimStart())) / 2));
	assert.deepEqual(compact.slice(1).map(row => row.trim()), ["", "[Skill warnings]", "Fixture warning"]);
	const block = centerWelcomeBlock(["[Skills]", "  user", "    fixture-skill"], 75, 115);
	assert.equal(block[2]!.search(/\S/u) - block[0]!.search(/\S/u), 4);
	const unknown = ["[Unexpected widget]", "Value"];
	assert.equal(compactWelcomeResources(unknown, 75, 115, theme), unknown);
});

test("expanded sections share the centered editor's left edge at different widths", () => {
	for (const columns of [63, 115, 200]) {
		const { left } = welcomeGeometry(columns, 35)!;
		const rows = insetWelcomeRows(["[Global Guidance]", "  AGENTS.md", "", "[Skills]", "  fixture", "Tool output: expanded"], left);
		assert.deepEqual(rows.map(row => row.search(/\S/u)), [left, left + 2, -1, left, left + 2, left]);
	}
});

test("expanded inventory is flush left and uses short names", () => {
	const prefix = "/a-very-long-path/".repeat(12);
	const lines = ["[Context]", "  " + prefix + "AGENTS.md", "", "[Skills]", "  project",
		"    " + prefix + "catalog-docs/SKILL.md", "    " + prefix + "documentation-writer/SKILL.md", "",
		"[Extensions]", "  user", "    git:https://example.test/owner/package",
		"      " + prefix + "pi-package/index.ts", "", "[Prompts]", "  user", "    /review"];
	const rows = renderNamedStartupResources(lines, 75, theme, true, 115);
	assert.deepEqual(rows.filter(row => row.trimStart().startsWith("[")), ["[Context]", "[Skills]", "[Extensions]", "[Prompts]"]);
	assert.ok(rows.filter(row => row.trim() && !row.startsWith("[")).every(row => row.search(/\S/u) === 2));
	const named = rows.join("\n");
	assert.match(named, /AGENTS\.md/u);
	assert.match(named, /catalog-docs  ·  documentation-writer/u);
	assert.match(named, /pi-package/u);
	assert.match(named, /review/u);
	assert.doesNotMatch(named, /a-very-long-path|SKILL\.md|https:|index\.ts/u);
	assert.ok(named.split("\n").every(row => visibleWidth(row) <= 115));
});

test("welcome notices center in compact mode and share the editor margin when expanded", () => {
	const frame = welcomeGeometry(115, 35)!;
	const short = "New session started. Session deleted.";
	const data = ["", " " + short + " ".repeat(34)];
	const [blank, centered] = formatWelcomeNotice(data, frame, 115, 1, false);
	assert.equal(blank, "");
	assert.equal(centered, " ".repeat(Math.floor((115 - short.length) / 2)) + short);
	assert.equal(formatWelcomeNotice(data, frame, 115, 1, true)[1], " ".repeat(frame.left) + short);
	const detail = [" \x1b[33mWarning: first line\x1b[0m  ", "   Details"];
	const [warning, continuation] = formatWelcomeNotice(detail, frame, 115, 1, false);
	assert.ok(warning?.startsWith(" ".repeat(frame.left) + "\x1b[33mWarning"));
	assert.equal(continuation, " ".repeat(frame.left + 2) + "Details");
});
