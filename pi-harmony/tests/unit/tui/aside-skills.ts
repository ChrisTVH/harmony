import assert from "node:assert/strict";
import { test } from "bun:test";
import type {
  ExtensionAPI,
  ExtensionContext,
  SlashCommandInfo,
} from "@earendil-works/pi-coding-agent";
import {
  bindSkillsAside,
  nativeAsideSkills,
  noteAsideSkillUse,
} from "../../../src/skills/aside.ts";
import {
  readAsideSources,
  setAsideVisible,
} from "../../../src/tui/aside/sources.ts";

function row(
  name: string,
  source: SlashCommandInfo["source"] = "skill",
): SlashCommandInfo {
  return { name, source } as SlashCommandInfo;
}

test("skills summary counts the loaded catalog, not aliases or non-skill commands", () => {
  assert.deepEqual(
    nativeAsideSkills([
      row("skill:zeta"),
      row("skill:alpha"),
      row("skill:alpha"),
      row("skill:bad name"),
      row("skill:fake", "extension"),
      row("skill:bad\x07"),
    ]),
    ["alpha", "zeta"],
  );
});

test("skills summary records authorized Harmony deliveries only for the current visible context", () => {
  const handlers = new Map<
    string,
    (event: object, ctx: ExtensionContext) => void
  >();
  const pi = {
    on(name: string, callback: (event: object, ctx: ExtensionContext) => void) {
      handlers.set(name, callback);
    },
    getCommands: () => [row("skill:alpha")],
    getActiveTools: () => ["harmony_skill"],
  } as unknown as ExtensionAPI;
  const ctx = {
    mode: "tui",
    hasUI: true,
    cwd: "/fixture",
    sessionManager: { getSessionId: () => "one" },
  } as unknown as ExtensionContext;
  bindSkillsAside(pi);
  assert.deepEqual(readAsideSources(pi, ctx), []);
  setAsideVisible(pi, ctx, true);
  noteAsideSkillUse(pi, ctx, "fixture");
  noteAsideSkillUse(pi, ctx, "fixture");
  assert.deepEqual(readAsideSources(pi, ctx), [
    { label: "Skills", rows: ["1 loaded by Pi", "1 Harmony used", "alpha"] },
  ]);
  assert.deepEqual(readAsideSources(pi, { ...ctx, cwd: "/other" }), []);
  handlers.get("session_tree")?.({}, ctx);
  assert.deepEqual(readAsideSources(pi, ctx), [
    { label: "Skills", rows: ["1 loaded by Pi", "alpha"] },
  ]);
  setAsideVisible(pi, ctx, false);
  assert.deepEqual(readAsideSources(pi, ctx), []);
});
