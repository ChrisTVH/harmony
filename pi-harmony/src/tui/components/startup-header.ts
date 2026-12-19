import type {
  KeybindingsManager,
  Theme,
} from "@earendil-works/pi-coding-agent";
import { truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

import { renderStartupInventory } from "./startup-inventory.ts";
import type { StartupInventory } from "../host/startup-inventory.ts";

type Keys = Pick<KeybindingsManager, "getKeys">;
type Colors = Pick<Theme, "fg" | "bold">;

export function harmonyStartupHeader(
  theme: Colors,
  mark: Colors,
  keys: Keys,
  version: string,
  showDetails: boolean,
  inventory?: StartupInventory,
) {
  let expanded = false;
  const key = (...bindings: Parameters<Keys["getKeys"]>[0][]) =>
    [...new Set(bindings.flatMap((binding) => keys.getKeys(binding)))].join(
      "/",
    );
  const hint = (shortcut: string, label: string) =>
    shortcut ? theme.fg("dim", shortcut) + " " + theme.fg("muted", label) : "";
  return {
    setExpanded(value: boolean) {
      expanded = value;
    },
    invalidate() {},
    renderCompactBody(
      width: number,
      introPinned: boolean,
      showInventory: boolean,
    ): string[] {
      const intro = introPinned
        ? []
        : this.render(width, { showVersion: false, compactIntro: true });
      const details =
        showInventory && inventory
          ? renderStartupInventory(theme, inventory, width, true).map((line) =>
              truncateToWidth(line, width),
            )
          : [];
      return [...intro, ...details];
    },
    render(
      width: number,
      {
        showVersion = true,
        compactIntro = false,
      }: { showVersion?: boolean; compactIntro?: boolean } = {},
    ): string[] {
      if (width < 1) return [];
      const title =
        theme.bold(theme.fg("text", "Harmony")) +
        (showVersion ? " " + theme.fg("dim", "· Pi v" + version) : "");
      if (width < 12) return [truncateToWidth(title, width)];
      const upper =
        mark.fg("accent", "█") +
        mark.fg("border", "▄") +
        mark.fg("success", "█");
      const lower = mark.fg("accent", "█") + " " + mark.fg("success", "█");
      const more = key("app.tools.expand");
      const shortcuts = [
        hint(key("app.interrupt"), "interrupt"),
        hint(key("app.clear", "app.exit"), "clear/exit"),
        hint("/", "commands"),
        hint("!", "bash"),
        hint(more, expanded ? "less" : "more"),
      ];
      if (expanded)
        shortcuts.push(
          hint(key("app.suspend"), "suspend"),
          hint(key("app.thinking.cycle"), "thinking level"),
          hint(key("app.model.select"), "select model"),
          hint(
            key("app.model.cycleForward", "app.model.cycleBackward"),
            "cycle models",
          ),
          hint(key("app.thinking.toggle"), "expand thinking"),
          hint(key("app.editor.external"), "external editor"),
          hint("!!", "bash without context"),
        );
      const hints = shortcuts.filter(Boolean).join(theme.fg("muted", " · "));
      const wrapped = compactIntro
        ? [truncateToWidth(hints, width - 6)]
        : wrapTextWithAnsi(hints, width - 6);
      const lines = [
        " " + upper + "  " + title,
        ...wrapped.map(
          (line, index) => (index === 0 ? " " + lower + "  " : "      ") + line,
        ),
      ];
      if ((!expanded || compactIntro) && more) {
        const details = showDetails ? " and loaded resources" : "";
        const help = theme.fg(
          "dim",
          `Press ${more} for startup help${compactIntro ? "" : details}.`,
        );
        const helpRows = compactIntro
          ? [truncateToWidth(help, width - 2)]
          : wrapTextWithAnsi(help, width - 2);
        lines.push(...helpRows.map((line) => " " + line));
      }
      if (!compactIntro && inventory && (showDetails || expanded))
        lines.push(
          ...renderStartupInventory(theme, inventory, width, expanded),
        );
      return lines.map((line) => truncateToWidth(line, width));
    },
  };
}
