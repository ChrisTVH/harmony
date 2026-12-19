import { writeFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Component, TUI, TuiAltScreen } from "@earendil-works/pi-tui";
import { registerHarmonyAside } from "../../../extensions/host/aside.ts";
import { registerHarmonyStartupHeader } from "../../../extensions/host/startup-header.ts";
import { registerHarmonyWelcome } from "../../../extensions/host/welcome.ts";
import { ASIDE_WIDTH, asideFits } from "../../../src/tui/aside/render.ts";
import type { SessionChromeHost } from "../../../src/tui/host/welcome-banner.ts";

type Parent = Component & { children: Component[] };
const parent = (component: Component | undefined): component is Parent =>
  Boolean(
    component && "children" in component && Array.isArray(component.children),
  );

export default function (pi: ExtensionAPI) {
  const chrome: SessionChromeHost = {};
  const welcome = registerHarmonyWelcome(pi, chrome);
  registerHarmonyStartupHeader(pi, welcome, chrome);
  registerHarmonyAside(
    pi,
    () => [{ label: "OUTPUT_ASIDE", rows: ["Fixture"] }],
    () => true,
  );
  pi.registerProvider("output-fixture", {
    api: "openai-completions",
    baseUrl: "http://127.0.0.1:1",
    apiKey: "fixture",
    models: [
      {
        id: "fixture",
        name: "Fixture",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 8192,
        maxTokens: 1024,
      },
    ],
  });
  pi.on("session_start", (_event, ctx) =>
    ctx.ui.notify("OUTPUT_READY", "info"),
  );
  pi.registerCommand("output-fixture", {
    description: "Capture native command output",
    async handler(tag, ctx) {
      if (tag === "notices") {
        ctx.ui.notify("STATUS_WITNESS", "info");
        ctx.ui.notify("WARNING_WITNESS\n  WARNING_CONTINUATION", "warning");
        ctx.ui.notify("ERROR_WITNESS\n  ERROR_CONTINUATION", "error");
      }
      let surface: TUI | undefined;
      ctx.ui.setWidget("output.fixture.probe", (tui) => {
        surface = tui;
        return { render: () => [], invalidate() {} };
      });
      ctx.ui.setWidget("output.fixture.probe", undefined);
      const tui = surface as TUI | undefined;
      if (!tui) return;
      tui.renderNow(true);
      const doc = tui.children.find(
        (node) =>
          parent(node) &&
          node.children.length === 3 &&
          node.children.every(parent),
      );
      const transcript = doc && parent(doc) ? doc.children[2] : undefined;
      const { columns, rows } = tui.terminal;
      const width =
        columns -
        (tui.mode === "fullscreen" && asideFits(columns, rows)
          ? ASIDE_WIDTH
          : 0);
      const viewport =
        tui.mode === "fullscreen" ? (tui as TuiAltScreen).getScreenLines() : [];
      writeFileSync(
        process.env.OUTPUT_FIXTURE_FILE!,
        JSON.stringify({
          tag,
          width,
          welcome: welcome(),
          viewport,
          lines: transcript?.render(width) ?? [],
        }),
      );
    },
  });
}
