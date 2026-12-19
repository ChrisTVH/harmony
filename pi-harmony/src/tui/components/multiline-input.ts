import { customComponent, inputText } from "../host/operator.ts";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  Editor,
  getKeybindings,
  truncateToWidth,
} from "@earendil-works/pi-tui";

const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";

export async function readMultiline(
  ctx: Pick<ExtensionContext, "ui">,
  signal: AbortSignal,
  options: {
    title: string;
    help: string;
    rejected: string;
    fallback: string;
    acceptPaste: (value: string, existingBytes: number) => string | undefined;
  },
): Promise<string | undefined> {
  let opened = false;
  const result = await customComponent(ctx.ui)<string | undefined>(
    (tui, theme, _keys, done) => {
      opened = true;
      const accent = (value: string) => theme.fg("accent", value);
      const muted = (value: string) => theme.fg("muted", value);
      const cancel = () => done(undefined);
      let droppingPaste = false;
      let pasteRejected = false;
      const editor = new (class extends Editor {
        handleInput(data: string): void {
          // Pi's terminal delivers a complete bracketed paste as one event.
          // Never forward a partial frame to the general editor's paste buffer.
          if (droppingPaste) {
            droppingPaste = !data.includes(PASTE_END);
            return;
          }
          if (data.startsWith(PASTE_START)) {
            droppingPaste = !data.includes(PASTE_END);
            const paste = data.endsWith(PASTE_END)
              ? options.acceptPaste(
                  data.slice(PASTE_START.length, -PASTE_END.length),
                  Buffer.byteLength(this.getText()),
                )
              : undefined;
            pasteRejected = paste === undefined;
            if (paste !== undefined) this.insertTextAtCursor(paste);
            tui.requestRender();
            return;
          }
          const keys = getKeybindings();
          if (keys.matches(data, "tui.select.cancel")) {
            cancel();
            return;
          }
          if (keys.matches(data, "tui.input.submit")) {
            // Do not trim: indentation distinguishes drafts from quoted/code examples.
            done(this.getText());
            return;
          }
          super.handleInput(data);
        }
        render(width: number): string[] {
          return [
            truncateToWidth(accent(options.title), width),
            truncateToWidth(muted(options.help), width),
            ...(pasteRejected
              ? [truncateToWidth(theme.fg("warning", options.rejected), width)]
              : []),
            ...super.render(width),
          ];
        }
        dispose(): void {
          signal.removeEventListener("abort", cancel);
          this.setText("");
        }
      })(tui, {
        borderColor: muted,
        selectList: {
          selectedPrefix: accent,
          selectedText: accent,
          description: muted,
          scrollInfo: muted,
          noMatch: muted,
        },
      });
      editor.disableSubmit = true;
      signal.addEventListener("abort", cancel, { once: true });
      if (signal.aborted) queueMicrotask(cancel);
      return editor;
    },
    { blocked: { kind: "question", message: options.title } },
  );
  // RPC has no custom component; its trusted operator host can provide the value directly.
  if (!opened && !signal.aborted)
    return inputText(ctx.ui, options.title, options.fallback, { signal });
  return result;
}
