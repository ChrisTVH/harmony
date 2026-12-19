import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import {
  matchesKey,
  truncateToWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { centeredOverlay, overlayGutterRows } from "./form-frame.ts";
import { selectOption } from "../host/operator.ts";

export function selectChildOption(
  ctx: Pick<ExtensionCommandContext, "mode" | "ui">,
  title: string,
  choices: string[],
  signal: AbortSignal,
): Promise<string | undefined> {
  if (signal.aborted || !choices.length) return Promise.resolve(undefined);
  if (ctx.mode !== "tui")
    return selectOption(ctx.ui, title, choices, { signal });
  const [heading = "Child sessions", ...details] = title.split("\n");
  return ctx.ui.custom<string | undefined>(
    (tui, theme, keys, done) => {
      let selected = 0,
        page = 0,
        count = 0,
        geometry = "",
        shown = false,
        finished = false;
      const finish = (choice?: string) => {
        if (finished) return;
        finished = true;
        signal.removeEventListener("abort", cancel);
        done(signal.aborted ? undefined : choice);
      };
      const cancel = () => finish();
      signal.addEventListener("abort", cancel, { once: true });
      if (signal.aborted) queueMicrotask(cancel);
      return {
        invalidate() {
          shown = false;
        },
        dispose() {
          shown = false;
          signal.removeEventListener("abort", cancel);
          queueMicrotask(cancel);
        },
        handleInput(input) {
          if (finished || signal.aborted) return;
          if (keys.matches(input, "tui.select.cancel") || input === "\x03") {
            cancel();
            return;
          }
          if (!shown) return;
          if (matchesKey(input, "up")) selected = Math.max(0, selected - 1);
          else if (matchesKey(input, "down"))
            selected = Math.min(choices.length - 1, selected + 1);
          else if (matchesKey(input, "left")) page = Math.max(0, page - 1);
          else if (matchesKey(input, "right"))
            page = Math.min(count - 1, page + 1);
          else if (keys.matches(input, "tui.select.confirm")) {
            finish(choices[selected]);
            return;
          } else return;
          tui.requestRender();
        },
        render(width) {
          shown = false;
          const height = tui.terminal.rows - overlayGutterRows;
          if (width < 1 || height < 1) return [];
          const hasBody = details.length > 0;
          if (width < 20 || height < (hasBody ? 5 : 3)) {
            return [truncateToWidth("Enlarge terminal · Esc", width)];
          }
          const token = width + ":" + height;
          if (token !== geometry) {
            geometry = token;
            page = 0;
          }
          const body = details.flatMap((line) => wrapTextWithAnsi(line, width));
          const optionRows = Math.min(
            choices.length,
            hasBody ? Math.max(1, Math.floor((height - 2) / 2)) : height - 2,
          );
          const capacity = height - 2 - optionRows;
          count = hasBody ? Math.max(1, Math.ceil(body.length / capacity)) : 1;
          page = Math.min(page, count - 1);
          const offset = Math.max(
            0,
            Math.min(
              selected - Math.floor(optionRows / 2),
              choices.length - optionRows,
            ),
          );
          shown = true;
          const hint =
            count > 1
              ? page + 1 + "/" + count + " ←→ · ↑↓ Enter Esc"
              : "↑↓ Choose · Enter · Esc";
          return [
            theme.fg("accent", truncateToWidth(heading, width)),
            ...(hasBody
              ? body.slice(page * capacity, (page + 1) * capacity)
              : []),
            ...choices
              .slice(offset, offset + optionRows)
              .map((choice, index) => {
                const active = selected === offset + index;
                return theme.fg(
                  active ? "accent" : "text",
                  truncateToWidth((active ? "› " : "  ") + choice, width),
                );
              }),
            theme.fg("dim", truncateToWidth(hint, width)),
          ];
        },
      };
    },
    {
      overlay: true,
      overlayOptions: centeredOverlay,
      blocked: { kind: "question", message: heading },
    },
  );
}
