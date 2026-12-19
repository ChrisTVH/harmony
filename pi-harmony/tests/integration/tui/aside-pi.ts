import { writeFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { TUI, TuiAltScreen } from "@earendil-works/pi-tui";
import { centeredOverlay } from "../../../src/tui/components/form-frame.ts";
import { registerHarmonyAside } from "../../../extensions/host/aside.ts";

export default function (pi: ExtensionAPI) {
  let active = true;
  let enabled = true;
  let many = false;
  let tree = false;
  const eligibility: boolean[] = [];
  const { repaint } = registerHarmonyAside(
    pi,
    () =>
      !active
        ? []
        : [
            { label: "ASIDE_WITNESS", rows: ["Running synthetic job"] },
            ...(many
              ? [
                  {
                    label: "Knowledge",
                    rows: ["2 plans", "3 tasks", "4 notes", "1 draft"],
                  },
                  ...Array.from({ length: 5 }, (_, index) => ({
                    label: "Other " + index,
                    rows: Array.from(
                      { length: 4 },
                      (_, offset) => "Value " + index + ":" + offset,
                    ),
                  })),
                ]
              : []),
            ...(tree
              ? [
                  {
                    label: "Skills",
                    rows: ["photon-edit", "photon-vector-design"],
                  },
                  {
                    label: "Secondary sessions",
                    rows: [
                      "1 secondary session",
                      "Pyramidal",
                      "├─ lead",
                      "│  └─ followup",
                      "└─ sibling",
                    ],
                  },
                ]
              : []),
          ],
    () => enabled,
    (_ctx, eligible) => eligibility.push(eligible),
  );
  pi.registerProvider("aside-fixture", {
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
    ctx.ui.notify("ASIDE_FIXTURE_READY", "info"),
  );
  pi.registerCommand("aside-fixture", {
    description: "Record the native live viewport after a change",
    async handler(command, ctx) {
      if (command === "many") many = true;
      if (command === "tree") {
        many = false;
        tree = true;
      }
      if (command === "off") enabled = false;
      if (command === "on") enabled = true;
      if (command === "empty") active = false;
      if (command === "wake") active = true;
      if (command === "later")
        setTimeout(() => {
          active = true;
        }, 250).unref();
      if (command === "modal" || command === "edge-modal") {
        let surface: TUI;
        let timer: ReturnType<typeof setInterval> | undefined;
        try {
          await ctx.ui.custom<void>(
            (tui, _theme, _keys, done) => {
              surface = tui;
              return {
                render: () => ["ASIDE_MODAL_WITNESS"],
                invalidate() {},
                handleInput: () => done(),
              };
            },
            {
              overlay: true,
              overlayOptions:
                command === "modal"
                  ? centeredOverlay
                  : { ...centeredOverlay, col: 3 },
              onHandle(handle) {
                let last = "";
                timer = setInterval(() => {
                  const bounds = handle.getBounds();
                  if (!bounds) return;
                  const content = JSON.stringify({
                    command,
                    columns: surface.terminal.columns,
                    bounds,
                  });
                  if (last === content) return;
                  last = content;
                  writeFileSync(process.env.ASIDE_FIXTURE_FILE!, content);
                }, 30);
              },
            },
          );
        } finally {
          if (timer !== undefined) clearInterval(timer);
        }
        return;
      }
      repaint();
      let surface: TUI | undefined;
      ctx.ui.setWidget("aside.fixture.probe", (tui) => {
        surface = tui;
        return { render: () => [], invalidate() {} };
      });
      ctx.ui.setWidget("aside.fixture.probe", undefined);
      const tui = surface as TUI | undefined;
      if (!tui) return;
      tui.renderNow(true);
      await Promise.resolve();
      const rows =
        tui.mode === "fullscreen"
          ? (tui as TuiAltScreen).getScreenLines()
          : tui.render(tui.terminal.columns);
      writeFileSync(
        process.env.ASIDE_FIXTURE_FILE!,
        JSON.stringify({
          command,
          columns: tui.terminal.columns,
          rows,
          eligibility,
        }),
      );
    },
  });
}
