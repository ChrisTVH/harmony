import { customComponent } from "../host/operator.ts";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth } from "@earendil-works/pi-tui";
import {
  formBody,
  formFields,
  formWidth,
  overlayGutterRows,
  renderForm,
  centeredOverlay,
  type FormField,
} from "./form-frame.ts";

export type OverlayChoice = "once" | "session" | "cancel";

export function showReviewOverlay(
  ctx: Pick<ExtensionContext, "ui">,
  title: string,
  message: string | readonly FormField[],
  signal: AbortSignal,
  allowSession: boolean,
  section: string,
): Promise<OverlayChoice> {
  if (signal.aborted) return Promise.resolve("cancel");
  return customComponent(ctx.ui)<OverlayChoice>(
    (tui, theme, keys, done) => {
      let page = 0;
      let count = 0;
      let layout = "";
      let rendered = false;
      let finished = false;
      const finish = (approval: OverlayChoice): void => {
        if (finished) return;
        finished = true;
        signal.removeEventListener("abort", cancel);
        done(signal.aborted ? "cancel" : approval);
      };
      const cancel = (): void => finish("cancel");
      signal.addEventListener("abort", cancel, { once: true });
      if (signal.aborted) queueMicrotask(cancel);
      return {
        invalidate(): void {
          rendered = false;
        },
        dispose(): void {
          signal.removeEventListener("abort", cancel);
          queueMicrotask(cancel);
        },
        handleInput(input: string): void {
          if (keys.matches(input, "tui.select.cancel") || input === "\x03") {
            cancel();
            return;
          }
          if (!rendered || finished || signal.aborted || !count) return;
          if (matchesKey(input, "left") && page > 0) {
            page--;
            rendered = false;
            return;
          }
          if (keys.matches(input, "tui.select.confirm") && page + 1 < count) {
            page++;
            rendered = false;
            return;
          }
          if (page + 1 !== count) return;
          if (input === "a") finish("once");
          if (input === "s" && allowSession) finish("session");
        },
        render(width: number): string[] {
          const rows = tui.terminal.rows;
          if (width < 28 || rows < 9) {
            count = 0;
            rendered = false;
            layout = "";
            return [
              truncateToWidth(
                "Enlarge terminal to review · Esc cancels",
                width,
              ),
            ];
          }
          const usableWidth = formWidth(width);
          const token = usableWidth + ":" + rows;
          if (token !== layout) {
            layout = token;
            page = 0;
          }
          const finalHints =
            "a  Once" +
            (allowSession ? " · s  This session" : "") +
            " · ← Back · Esc  Cancel";
          const hintRows = Math.max(
            formBody("Enter  Next · ← Back · Esc  Cancel", usableWidth).length,
            formBody(finalHints, usableWidth).length,
          );
          const size = Math.min(14, rows - overlayGutterRows - 6 - hintRows);
          if (size < 1) {
            rendered = false;
            count = 0;
            return [
              truncateToWidth(
                "Enlarge terminal to review · Esc cancels",
                width,
              ),
            ];
          }
          const lines =
            typeof message === "string"
              ? formBody(message, usableWidth)
              : formFields(theme, message, usableWidth);
          count = Math.max(1, Math.ceil(lines.length / size));
          rendered = true;
          const back = page > 0 ? " · ← Back" : "";
          const hints =
            page + 1 < count
              ? "Enter  Next" + back + " · Esc  Cancel"
              : (allowSession ? "a  Once · s  This session" : "a  Approve") +
                back +
                " · Esc  Cancel";
          return renderForm(theme, usableWidth, {
            section,
            title,
            kind: "Review",
            body: lines.slice(page * size, (page + 1) * size),
            page: count > 1 ? "Page " + (page + 1) + "/" + count : undefined,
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
