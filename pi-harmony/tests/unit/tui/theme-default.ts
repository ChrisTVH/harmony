import assert from "node:assert/strict";
import { test } from "bun:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { applyHarmonyThemeDefault } from "../../../src/tui/themes/default.ts";

type Theme = NonNullable<ReturnType<ExtensionContext["ui"]["getTheme"]>>;
const resource = { name: "aquarelle-cymbidum" } as Theme;

test("Harmony applies the packaged theme instance without saving a name", () => {
  const checked: string[] = [];
  const applied: unknown[] = [];
  applyHarmonyThemeDefault(
    {
      getTheme(name) {
        checked.push(name);
        return resource;
      },
      setTheme(theme) {
        applied.push(theme);
        return { success: true };
      },
    },
    undefined,
  );
  assert.deepEqual(checked, ["aquarelle-cymbidum"]);
  assert.deepEqual(applied, [resource]);
});

test("Saved themes and missing resources leave Pi's active theme alone", () => {
  const setTheme = () => {
    throw new Error("unexpected theme override");
  };
  const getTheme = () => {
    throw new Error("unexpected theme lookup");
  };
  for (const chosen of ["system", "dark", "light/dark"]) {
    applyHarmonyThemeDefault({ getTheme, setTheme }, chosen);
  }
  applyHarmonyThemeDefault({ getTheme: () => undefined, setTheme }, undefined);
});
