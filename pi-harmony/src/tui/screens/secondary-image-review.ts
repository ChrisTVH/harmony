import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  deleteKittyImage,
  getCapabilities,
  Image,
  truncateToWidth,
} from "@earendil-works/pi-tui";
import { customComponent } from "../host/operator.ts";

type ReviewContext = Pick<ExtensionContext, "hasUI" | "mode" | "ui">;

export function canReviewSecondaryImage(ctx: ReviewContext): boolean {
  return (
    ctx.hasUI && ctx.mode === "tui" && getCapabilities().images === "kitty"
  );
}

/** Confirm only after an actual graphic was rendered. No RPC or text fallback. */
export async function reviewSecondaryImage(
  ctx: ReviewContext,
  png: string,
  details: readonly string[],
  signal: AbortSignal,
): Promise<boolean> {
  if (!canReviewSecondaryImage(ctx) || signal.aborted) return false;
  const accepted = await customComponent(ctx.ui)<boolean>(
    (tui, theme, keys, done) => {
      const image = new Image(
        png,
        "image/png",
        { fallbackColor: (value) => value },
        { maxWidthCells: 58, maxHeightCells: 10 },
      );
      let visible = false;
      let renderedSize = "";
      const terminalSize = () => `${tui.terminal.columns}x${tui.terminal.rows}`;
      let settled = false;
      let deleted = false;
      const clear = () => {
        const id = image.getImageId();
        if (!deleted && id !== undefined) {
          deleted = true;
          tui.terminal.write(deleteKittyImage(id));
        }
      };
      const finish = (approved: boolean) => {
        if (settled) return;
        settled = true;
        visible = false;
        signal.removeEventListener("abort", cancel);
        clear();
        done(approved && !signal.aborted);
      };
      const cancel = () => finish(false);
      signal.addEventListener("abort", cancel, { once: true });
      if (signal.aborted) queueMicrotask(cancel);
      return {
        render(width: number): readonly string[] {
          visible = false;
          if (settled || signal.aborted) return [];
          const fit =
            width >= 32 &&
            tui.terminal.rows >= details.length + 15 &&
            details.every((line) => truncateToWidth(line, width) === line);
          const graphic =
            fit && getCapabilities().images === "kitty"
              ? image.render(width)
              : [];
          visible = graphic.some((line) => line.startsWith("\x1b_Ga=T,"));
          renderedSize = terminalSize();
          const text = (value: string) =>
            truncateToWidth(theme.fg("muted", value), width);
          return [
            text("Review image for the secondary"),
            ...details.map(text),
            ...(visible
              ? graphic
              : [
                  text("Preview or recipient does not fit; approval disabled."),
                ]),
            text(
              visible
                ? "Enter: approve this preview · Esc: cancel"
                : "Esc: cancel",
            ),
          ];
        },
        handleInput(data: string): void {
          if (keys.matches(data, "tui.select.cancel")) cancel();
          else if (
            keys.matches(data, "tui.select.confirm") &&
            visible &&
            renderedSize === terminalSize() &&
            canReviewSecondaryImage(ctx)
          )
            finish(true);
        },
        invalidate(): void {
          visible = false;
          image.invalidate();
        },
        dispose(): void {
          settled = true;
          visible = false;
          signal.removeEventListener("abort", cancel);
          clear();
        },
      };
    },
    {
      blocked: { kind: "permission", message: "Review secondary PNG preview" },
    },
  );
  return accepted === true && !signal.aborted;
}
