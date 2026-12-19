import { truncateToWidth } from "@earendil-works/pi-tui";
import { customComponent } from "../host/operator.ts";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  formBody,
  formWidth,
  overlayGutterRows,
  renderForm,
  centeredOverlay,
} from "./form-frame.ts";

export interface MaskedInput {
  section: string;
  title: string;
  lines: string[];
  limit: number;
  placeholder?: string;
  submitLabel?: string;
}

function labelFor(key: string | undefined, fallback: string): string {
  if (!key) return fallback;
  return key.charAt(0).toUpperCase() + key.slice(1);
}

export async function readMaskedInput(
  ctx: Pick<ExtensionContext, "ui">,
  signal: AbortSignal,
  dialog: MaskedInput,
): Promise<Uint8Array | undefined> {
  if (signal.aborted) return;
  return customComponent(ctx.ui)<Uint8Array | undefined>(
    (tui, theme, keys, done) => {
      const data = new Uint8Array(dialog.limit);
      let length = 0;
      let closed = false;
      let pasting = false;
      let overflow = false;
      let invalid = false;
      let visible = false;
      const clear = (): void => {
        data.fill(0);
        length = 0;
        pasting = false;
        overflow = false;
        invalid = false;
      };
      const finish = (accepted: boolean): void => {
        if (closed) return;
        closed = true;
        signal.removeEventListener("abort", cancel);
        const result =
          accepted && !signal.aborted ? data.slice(0, length) : undefined;
        clear();
        done(result);
      };
      const cancel = (): void => finish(false);
      function add(text: string): void {
        if (/[\p{Cc}\p{Cs}]/u.test(text)) {
          invalid = true;
          return;
        }
        if (text.length > dialog.limit) {
          overflow = true;
          return;
        }
        const result = new TextEncoder().encodeInto(
          text,
          data.subarray(length),
        );
        length += result.written;
        if (result.read !== text.length) overflow = true;
      }
      function backspace(): void {
        if (overflow || invalid) {
          clear();
          return;
        }
        while (length) {
          const byte = data[--length];
          data[length] = 0;
          if (byte === undefined || (byte & 0xc0) !== 0x80) break;
        }
      }
      signal.addEventListener("abort", cancel, { once: true });
      if (signal.aborted) cancel();
      const component = {
        focused: false,
        invalidate(): void {
          visible = false;
        },
        dispose(): void {
          visible = false;
          clear();
          signal.removeEventListener("abort", cancel);
          // Pi may be clearing its dialog stack; settle after it finishes.
          queueMicrotask(cancel);
        },
        handleInput(key: string): void {
          if (closed || signal.aborted) return;
          if (keys.matches(key, "tui.select.cancel") || key === "\x03") {
            cancel();
            return;
          }
          if (!visible) return;
          const start = "\x1b[200~",
            end = "\x1b[201~";
          if (key.startsWith(start)) {
            pasting = true;
            key = key.slice(start.length);
          }
          if (pasting) {
            const at = key.indexOf(end);
            if (at === -1) add(key);
            else {
              add(key.slice(0, at));
              pasting = false;
            }
            return;
          }
          if (keys.matches(key, "tui.input.submit")) {
            if (length && !overflow && !invalid) finish(true);
          } else if (keys.matches(key, "tui.editor.deleteCharBackward")) {
            backspace();
          } else if (!/[\p{Cc}\p{Cs}]/u.test(key)) add(key);
        },
        render(width: number): string[] {
          visible = false;
          if (width < 1) return [];
          const resize = () => [
            truncateToWidth("Enlarge terminal · Esc cancels", width),
          ];
          if (width < 28) return resize();
          const span = formWidth(width);
          const available = span - 4;
          const enter = labelFor(keys.getKeys("tui.input.submit")[0], "Enter");
          const esc = labelFor(keys.getKeys("tui.select.cancel")[0], "Esc");
          let characters = 0;
          for (const byte of data.subarray(0, length)) {
            if ((byte & 0xc0) !== 0x80) characters++;
          }
          const prefix = available >= 3 ? "› " : "";
          const fieldWidth = Math.min(52, available - prefix.length);
          const clipped = characters >= fieldWidth;
          const left = clipped && fieldWidth >= 3 ? "…" : "";
          const count = Math.min(characters, fieldWidth - 1 - left.length);
          const cursor = component.focused
            ? theme.bg("selectedBg", theme.fg("text", "_"))
            : theme.fg("borderMuted", "_");
          const field =
            theme.fg("accent", prefix + left + "•".repeat(count)) +
            cursor +
            theme.fg(
              "borderMuted",
              "_".repeat(fieldWidth - count - left.length - 1),
            );
          const help =
            overflow || invalid
              ? "Invalid input · Backspace to clear"
              : (dialog.placeholder ?? "Type or paste");
          const body = dialog.lines
            .flatMap((line) => formBody(line, span))
            .map((line) => theme.fg("text", line));
          const lines = renderForm(theme, span, {
            section: dialog.section,
            title: dialog.title,
            kind: "Private input",
            body: [
              ...body,
              "",
              field,
              ...formBody(help, span).map((line) =>
                theme.fg(overflow || invalid ? "warning" : "muted", line),
              ),
            ],
            hints:
              enter +
              "  " +
              (dialog.submitLabel ?? "Submit") +
              " · " +
              esc +
              "  Cancel",
          });
          if (lines.length + overlayGutterRows > tui.terminal.rows)
            return resize();
          visible = true;
          return lines;
        },
      };
      return component;
    },
    {
      overlay: true,
      overlayOptions: centeredOverlay,
      blocked: { kind: "auth", message: dialog.title },
    },
  );
}
