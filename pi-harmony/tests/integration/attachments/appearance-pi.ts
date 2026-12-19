import { writeFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { TuiAltScreen } from "@earendil-works/pi-tui";

export default function (pi: ExtensionAPI) {
  let tick: ReturnType<typeof setInterval> | undefined;
  pi.on("session_start", (_event, ctx) => {
    const filename = process.env.ATTACHMENT_APPEARANCE_FIXTURE;
    if (!filename || ctx.mode !== "tui") return;
    ctx.ui.setWidget("attachment.appearance.probe", (tui, theme) => {
      clearInterval(tick);
      if (tui.mode === "fullscreen") {
        tick = setInterval(() => {
          const rows = (tui as TuiAltScreen).getScreenLines();
          writeFileSync(
            filename,
            JSON.stringify({
              rows,
              columns: tui.terminal.columns,
              attach: theme.fg("borderAccent", "⟦photo.png⟧"),
              heading: theme.fg("mdHeading", theme.bold("# Heading fixture")),
              inline: theme.fg("mdCode", "`inline`"),
              paste: theme.fg("mdLink", "[paste #1 +11 lines]"),
              reference: theme.fg("accent", "⟦photo.png⟧"),
            }),
          );
        }, 70);
        tick.unref();
      }
      return { render: () => [], invalidate() {} };
    });
  });
  pi.on("session_shutdown", () => clearInterval(tick));
}
