import assert from "node:assert/strict";
import { test } from "bun:test";
import {
  centerWelcomeBlock,
  compactWelcomeResources,
  formatWelcomeNotice,
  renderNamedStartupResources,
} from "../../../src/tui/components/welcome-resources.ts";
import { visibleWidth } from "@earendil-works/pi-tui";
import {
  insetWelcomeRows,
  welcomeDetails,
  welcomeGeometry,
  welcomeVersionRow,
} from "../../../src/tui/components/welcome.ts";
import {
  welcomeBanner,
  welcomeBannerHeight,
} from "../../../src/tui/components/welcome-wordmark.ts";

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  harmonyWelcomeVersion,
  parseHarmonyReleaseVersion,
} from "../../../src/tui/host/startup.ts";

const theme = {
  fg: (_role: string, text: string) => text,
  bold: (text: string) => text,
};

test("welcome balances a 75-column editor in a 115 × 35 window and falls back below its minimum", () => {
  assert.deepEqual(welcomeGeometry(115, 35), { width: 75, left: 20 });
  assert.equal(welcomeGeometry(35, 35), undefined);
  assert.equal(welcomeGeometry(115, 19), undefined);
  const banner = welcomeBanner(theme, 115, 35);
  assert.equal(banner.length, welcomeBannerHeight(115, 35));
  assert.ok(banner.every((row) => visibleWidth(row) <= 115));
  assert.match(banner[1] ?? "", /█▄█/u);
});

test("Palette builds every letter on the compact H's two-row grid and keeps seven tones below", () => {
  const paints: Array<[string, string]> = [];
  const styled = {
    ...theme,
    fg: (role: string, text: string) => {
      paints.push([role, text]);
      return text;
    },
  };
  const rows = welcomeBanner(styled, 115, 35);
  const left = " ".repeat(42);
  const top = "█▄█ ▄▀▄ █▀▀█ █▄ ▄█ █▀█ █▄ █ █ █";
  const bottom = "█ █ █▀█ █▀▀▄ █ ▀ █ █▄█ █ ▀█  █ ";
  assert.deepEqual(rows, [
    "",
    left + top,
    left + bottom,
    left + "▔".repeat(31),
  ]);
  assert.deepEqual(paints.slice(0, 2), [
    ["text", top],
    ["text", bottom],
  ]);
  assert.match(top, /^█▄█ /u);
  assert.match(bottom, /^█ █ /u);
  assert.ok(rows.slice(1).every((row) => visibleWidth(row) === 42 + 31));
  assert.deepEqual(
    paints.slice(2).map(([role]) => role),
    [
      "accent",
      "border",
      "mdLink",
      "success",
      "toolDiffAdded",
      "thinkingXhigh",
      "mdHeading",
    ],
  );
  assert.ok(paints.slice(2).every(([, text]) => visibleWidth(text) >= 4));
});

test("Palette uses readable plain text and the same colors when there is no room for the block title", () => {
  for (const [columns, height] of [
    [34, 35],
    [115, 22],
    [25, 24],
    [7, 20],
    [3, 20],
  ] as const) {
    const banner = welcomeBanner(theme, columns, height);
    const fits = columns >= 7;
    assert.deepEqual(
      banner.map((row) => row.trim()),
      fits ? ["", "harmony", "▔".repeat(7)] : ["", "h"],
    );
    assert.equal(
      banner[1]?.search(/\S/u),
      Math.floor((columns - (fits ? 7 : 1)) / 2),
    );
    assert.ok(banner.every((row) => visibleWidth(row) <= columns));
    assert.equal(banner.length, welcomeBannerHeight(columns, height));
  }
});

test("compact welcome uses real bold styling only on the small wordmark", () => {
  const ansi = {
    ...theme,
    bold: (text: string) => "\x1b[1m" + text + "\x1b[22m",
  };
  const banner = welcomeBanner(ansi, 115, 21);
  const left = " ".repeat(54);
  assert.deepEqual(banner, [
    "",
    left + "\x1b[1mharmony\x1b[22m",
    left + "▔".repeat(7),
  ]);
  assert.equal(visibleWidth(banner[1]!), visibleWidth(banner[2]!));
  assert.ok(
    welcomeBanner(ansi, 115, 23).every((row) => !row.includes("\x1b[1m")),
  );
});

test("welcome metadata is display-only and cannot inject controls or widen the editor", () => {
  const rows = welcomeDetails(
    theme,
    {
      agent: "harmony",
      model: "Luna",
      path: "\x1b]danger\x07" + "x".repeat(100),
    },
    60,
    72,
  );
  assert.equal(rows[0]?.trim(), "harmony · Luna");
  assert.ok(
    rows.every(
      (row) =>
        !/[\p{Cc}\p{Cf}]/u.test(row.replaceAll("\x1b[0m", "")) &&
        visibleWidth(row) <= 72,
    ),
  );
});

test("welcome distinguishes the project from an agent with the same name", () => {
  const rows = welcomeDetails(
    theme,
    {
      agent: "harmony",
      model: "Luna",
      path: "harmony",
      shortcuts: "/ commands",
    },
    75,
    115,
  );
  assert.deepEqual(
    rows.map((row) => row.trim()),
    ["harmony · Luna", "Project: harmony  ·  / commands"],
  );
});

test("startup resources share a row and native warnings are still displayed verbatim", () => {
  const data = [
    "",
    "[Context]",
    "  AGENTS.md",
    "",
    "[Skills]",
    "  catalog-docs, commit-standard, documentation-writer, managing-gitignores",
    "",
    "[Extensions]",
    "  pi-harmony",
    "",
    "[Skill warnings]",
    "  Fixture warning",
  ];
  const compact = compactWelcomeResources(data, 75, 115, theme);
  assert.equal(
    compact[0]?.trim(),
    "Context: AGENTS.md  ·  Skills: 4  ·  Extensions: pi-harmony",
  );
  assert.equal(
    compact[0]?.search(/\S/u),
    Math.floor((115 - visibleWidth(compact[0]!.trimStart())) / 2),
  );
  assert.deepEqual(
    compact.slice(1).map((row) => row.trim()),
    ["", "[Skill warnings]", "Fixture warning"],
  );
  const block = centerWelcomeBlock(
    ["[Skills]", "  user", "    fixture-skill"],
    75,
    115,
  );
  assert.equal(block[2]!.search(/\S/u) - block[0]!.search(/\S/u), 4);
  const unknown = ["[Unexpected widget]", "Value"];
  assert.equal(compactWelcomeResources(unknown, 75, 115, theme), unknown);
});

test("expanded sections share the centered editor's left edge at different widths", () => {
  for (const columns of [63, 115, 200]) {
    const { left } = welcomeGeometry(columns, 35)!;
    const rows = insetWelcomeRows(
      [
        "[Global Guidance]",
        "  AGENTS.md",
        "",
        "[Skills]",
        "  fixture",
        "Tool output: expanded",
      ],
      left,
    );
    assert.deepEqual(
      rows.map((row) => row.search(/\S/u)),
      [left, left + 2, -1, left, left + 2, left],
    );
  }
});

test("expanded inventory is flush left and uses short names", () => {
  const prefix = "/a-very-long-path/".repeat(12);
  const lines = [
    "[Context]",
    "  " + prefix + "AGENTS.md",
    "",
    "[Skills]",
    "  project",
    "    " + prefix + "catalog-docs/SKILL.md",
    "    " + prefix + "documentation-writer/SKILL.md",
    "",
    "[Extensions]",
    "  user",
    "    git:https://example.test/owner/package",
    "      " + prefix + "pi-harmony/index.ts",
    "",
    "[Prompts]",
    "  user",
    "    /review",
  ];
  const rows = renderNamedStartupResources(lines, 75, theme, true, 115);
  assert.deepEqual(
    rows.filter((row) => row.trimStart().startsWith("[")),
    ["[Context]", "[Skills]", "[Extensions]", "[Prompts]"],
  );
  assert.ok(
    rows
      .filter((row) => row.trim() && !row.startsWith("["))
      .every((row) => row.search(/\S/u) === 2),
  );
  const named = rows.join("\n");
  assert.match(named, /AGENTS\.md/u);
  assert.match(named, /catalog-docs {2}· {2}documentation-writer/u);
  assert.match(named, /pi-harmony/u);
  assert.match(named, /review/u);
  assert.doesNotMatch(named, /a-very-long-path|SKILL\.md|https:|index\.ts/u);
  assert.ok(named.split("\n").every((row) => visibleWidth(row) <= 115));
});

test("welcome notices center in compact mode and share the editor margin when expanded", () => {
  const frame = welcomeGeometry(115, 35)!;
  const short = "New session started. Session deleted.";
  const data = ["", " " + short + " ".repeat(34)];
  const [blank, centered] = formatWelcomeNotice(data, frame, 115, 1, false);
  assert.equal(blank, "");
  assert.equal(
    centered,
    " ".repeat(Math.floor((115 - short.length) / 2)) + short,
  );
  assert.equal(
    formatWelcomeNotice(data, frame, 115, 1, true)[1],
    " ".repeat(frame.left) + short,
  );
  const detail = [" \x1b[33mWarning: first line\x1b[0m  ", "   Details"];
  const [warning, continuation] = formatWelcomeNotice(
    detail,
    frame,
    115,
    1,
    false,
  );
  assert.ok(warning?.startsWith(" ".repeat(frame.left) + "\x1b[33mWarning"));
  assert.equal(continuation, " ".repeat(frame.left + 2) + "Details");
});

test("welcome uses H for Harmony on the left and keeps Pi aligned to the original right inset", () => {
  const pi = "Pi v1.10.0";
  const full = welcomeVersionRow(theme, "v26.12.203", "1.10.0", 115);
  assert.ok(full.startsWith("  H v26.12.203"));
  assert.ok(full.endsWith(pi));
  assert.equal(visibleWidth(full), 113);
  const narrow = welcomeVersionRow(theme, "v26.12.203", "1.10.0", 36);
  assert.equal(narrow.trim(), "H v26.12.203" + " ".repeat(10) + pi);
  assert.equal(visibleWidth(narrow), 34);
  assert.equal(welcomeVersionRow(theme, "v1.2.3", undefined, 36), "  H v1.2.3");
  assert.ok(visibleWidth(welcomeVersionRow(theme, "dev", "1.10.0", 8)) <= 8);
});

test("Harmony displays only the validated project release version, not a hash or placeholder", () => {
  assert.equal(parseHarmonyReleaseVersion("26.12.203\n"), "v26.12.203");
  assert.equal(parseHarmonyReleaseVersion("26.1.0"), "v26.1.0");
  assert.equal(parseHarmonyReleaseVersion("26.01.5"), undefined);
  assert.equal(parseHarmonyReleaseVersion("0.0.0"), undefined);
  assert.equal(parseHarmonyReleaseVersion("71763995b3-dirty"), undefined);
  assert.equal(parseHarmonyReleaseVersion("26.12.203\x1b[2J"), undefined);
});

test("a stamped package uses its own version inside an unrelated checkout", async () => {
  const root = await mkdtemp(join(tmpdir(), "harmony-stamped-welcome-"));
  try {
    const pkg = join(root, "package");
    await Promise.all([
      mkdir(join(root, ".git")),
      mkdir(join(root, "tools", "utils"), { recursive: true }),
      mkdir(pkg),
    ]);
    const manifest = join(pkg, "package.json");
    await writeFile(
      manifest,
      JSON.stringify({ name: "harmony-pi", version: "26.12.17" }),
    );
    assert.equal(await harmonyWelcomeVersion(pkg), "v26.12.17");
    const script = join(root, "tools", "utils", "release-version.sh");
    await writeFile(script, "exit 1\n");
    assert.equal(await harmonyWelcomeVersion(pkg), "v26.12.17");
    await writeFile(script, "printf '26.12.203\\n'\n");
    assert.equal(await harmonyWelcomeVersion(pkg), "v26.12.203");
    await writeFile(script, "exit 1\n");
    await writeFile(
      manifest,
      JSON.stringify({ name: "harmony-pi", version: "0.0.0" }),
    );
    assert.equal(await harmonyWelcomeVersion(pkg), "dev");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
