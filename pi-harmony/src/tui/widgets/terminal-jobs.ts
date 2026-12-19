import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { TuiMouseEvent } from "@earendil-works/pi-tui";

const WIDGET = "harmony-terminal-jobs";
const MAX_BUTTONS = 3;
const SUFFIX = "  Harmony Terminal";
const FALLBACK = "/harmony terminal stop";

export function hideTerminalJobs(ui: ExtensionContext["ui"]): void {
  ui.setWidget(WIDGET, undefined);
}

export function showTerminalJobs(
  ui: ExtensionContext["ui"],
  labels: readonly number[],
  stop: (label: number) => Promise<void>,
): void {
  ui.setWidget(WIDGET, (_tui, theme) => {
    let disposed = false;
    const buttons = labels
      .slice(0, MAX_BUTTONS)
      .map((label) => ({ label, text: `[Stop #${label}]` }));
    const visible = (width: number) =>
      buttons.filter((button) => button.text.length <= width);
    return {
      render(width: number) {
        const shown = visible(width);
        const lines = shown.map(
          (button) =>
            theme.fg("accent", button.text) +
            (button.text.length + SUFFIX.length <= width
              ? theme.fg("muted", SUFFIX)
              : ""),
        );
        if (shown.length < labels.length && width >= FALLBACK.length)
          lines.push(theme.fg("muted", FALLBACK));
        return lines;
      },
      invalidate() {},
      dispose() {
        disposed = true;
      },
      handleMouse(event: TuiMouseEvent) {
        if (disposed || (event.type !== "press" && event.type !== "click"))
          return;
        const button =
          event.y < event.height ? visible(event.width)[event.y] : undefined;
        const label =
          event.button === "left" &&
          !event.shift &&
          !event.alt &&
          !event.ctrl &&
          button &&
          event.x >= 0 &&
          event.x < button.text.length
            ? button.label
            : undefined;
        if (label === undefined) return;
        // Pi captures the press and emits click only for a completed mouse gesture.
        if (event.type === "press") return { handled: true, render: false };
        void stop(label).catch(() => {});
        return { handled: true };
      },
    };
  });
}
