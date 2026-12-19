import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth } from "@earendil-works/pi-tui";
import {
  centeredOverlay,
  formBody,
  formFields,
  formWidth,
  renderForm,
  type FormField,
} from "./form-frame.ts";

export function confirmYesNo(
  ui: Pick<ExtensionContext["ui"], "custom">,
  title: string,
  fields: readonly FormField[],
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  return ui.custom<boolean>(
    (tui, theme, keys, done) => {
      let yes = false,
        shown = false,
        finished = false;
      const finish = (answer: boolean) => {
        if (finished) return;
        finished = true;
        signal?.removeEventListener("abort", cancel);
        done(answer && !signal?.aborted);
      };
      const cancel = () => finish(false);
      signal?.addEventListener("abort", cancel, { once: true });
      if (signal?.aborted) queueMicrotask(cancel);
      return {
        invalidate() {
          shown = false;
        },
        dispose() {
          shown = false;
          signal?.removeEventListener("abort", cancel);
          // Pi can tear down the overlay on reload without resolving its
          // promise. Settle after the host finishes removing the overlay.
          queueMicrotask(cancel);
        },
        handleInput(input) {
          if (finished || signal?.aborted) return;
          if (keys.matches(input, "tui.select.cancel") || input === "\x03") {
            cancel();
            return;
          }
          if (!shown) return;
          if (matchesKey(input, "left") || matchesKey(input, "up")) yes = false;
          else if (matchesKey(input, "right") || matchesKey(input, "down"))
            yes = true;
          else if (keys.matches(input, "tui.select.confirm")) {
            finish(yes);
            return;
          }
          tui.requestRender();
        },
        render(width) {
          const usable = formWidth(width);
          const hints = "Arrow keys to choose · Enter to confirm · Esc cancels";
          const body = formFields(theme, fields, usable);
          if (
            usable < 26 ||
            body.length + formBody(hints, usable).length + 9 > tui.terminal.rows
          ) {
            shown = false;
            return [
              truncateToWidth(
                "Enlarge terminal to confirm · Esc cancels",
                width,
              ),
            ];
          }
          shown = true;
          const option = (label: string, selected: boolean) =>
            selected
              ? theme.fg("accent", "[ " + label + " ]")
              : theme.fg("dim", "  " + label + "  ");
          return renderForm(theme, usable, {
            section: "Harmony",
            title,
            kind: "Review",
            body: [
              ...body,
              "",
              option("No", !yes) + "   " + option("Yes", yes),
            ],
            hints,
          });
        },
      };
    },
    {
      overlay: true,
      overlayOptions: centeredOverlay,
      blocked: { kind: "permission", message: title },
    },
  );
}
