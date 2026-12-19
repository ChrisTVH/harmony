import { readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { stripVTControlCharacters } from "node:util";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { pastedAttachmentPath } from "../../attachments/candidates.ts";
import { replaceMethod } from "./presentation-binding.ts";
import type { ProcessClipboardImage } from "../../attachments/clipboard-types.ts";

const ESC = "\x1b";
const CONTROL_NEWLINE = new RegExp(String.raw`${ESC}\[(\d+);5u`, "gu");

interface VisualPosition {
  logicalLine: number;
  startCol: number;
  length: number;
}
interface EditorFrame {
  lastWidth?: number;
  buildVisualLineMap?(width: number): VisualPosition[];
  scrollOffset?: number;
  renderedVisibleLineCount?: number;
  pastes?: { has(id: number): boolean };
}
type PaintDraft = (
  row: string,
  visual: Omit<VisualPosition, "length"> & { text: string },
  lines: readonly string[],
  pastes?: EditorFrame["pastes"],
  hardwareCursor?: boolean,
) => string;

interface Host {
  sessionManager: ExtensionContext["sessionManager"];
  editor?: {
    render(width: number): readonly string[];
    getText(): string;
    getCursor?(): { line: number; col: number };
    insertTextAtCursor?(text: string): void;
    handlePaste?(text: string): void;
  };
  ui?: {
    requestRender(): void;
    getFocusedComponent(): unknown;
    getShowHardwareCursor?(): boolean;
  };
  isBashMode?: boolean;
  showError?(message: string): void;
  handleClipboardPaste(): Promise<void>;
  createExtensionUIContext(): ExtensionContext["ui"];
}
type Capture = (
  value: { bytes: Uint8Array; mimeType: string } | { paths: string[] },
) => string | undefined;
const MAX_INLINE_PASTE = 128 * 1024;

function plainPaste(text: string, terminal = false): string {
  // Match Pi's CSI-u newline handling for bracketed paste from terminals.
  const decoded = terminal
    ? text.replace(CONTROL_NEWLINE, (sequence, value) => {
        const cp = Number(value);
        return cp >= 97 && cp <= 122
          ? String.fromCharCode(cp - 96)
          : cp >= 65 && cp <= 90
            ? String.fromCharCode(cp - 64)
            : sequence;
      })
    : text;
  return stripVTControlCharacters(stripTerminalSequences(decoded)).replace(
    /(?![\t\r\n])\p{Cc}/gu,
    "",
  );
}

const binding = Symbol.for("harmony.attachments.clipboard.1.10.0");

export interface ClipboardHost {
  captures: WeakMap<Host["sessionManager"], Capture>;
  process: ProcessClipboardImage;
  draftHasFocus(manager: Host["sessionManager"]): boolean;
  pasteFromTerminal(manager: Host["sessionManager"], text: string): boolean;
  styleDraft(
    manager: Host["sessionManager"],
    paint: PaintDraft,
  ): { sync(): void; dispose(): void };
}

export async function bindAttachmentClipboard(
  entry = process.argv[1],
): Promise<ClipboardHost | undefined> {
  try {
    if (!entry) return undefined;
    const cli = realpathSync(entry);
    const dist = dirname(cli);
    const manifest = JSON.parse(
      readFileSync(join(dirname(dist), "package.json"), "utf8"),
    );
    if (
      basename(cli) !== "cli.js" ||
      basename(dist) !== "dist" ||
      manifest.name !== "@earendil-works/pi-coding-agent" ||
      manifest.version !== "1.10.0"
    )
      return undefined;
    const load = (file: string) => import(pathToFileURL(join(dist, file)).href);
    const { InteractiveMode } = await load(
      "modes/interactive/interactive-mode.js",
    );
    const prototype: Host = InteractiveMode.prototype;
    const original = prototype.handleClipboardPaste;
    if (typeof original !== "function") return undefined;
    const prior = Reflect.get(original, binding) as ClipboardHost | undefined;
    if (prior) return prior;
    const captures: ClipboardHost["captures"] = new WeakMap();
    const hosts = new WeakMap<Host["sessionManager"], Host>();
    const createUi = prototype.createExtensionUIContext;
    if (typeof createUi === "function")
      replaceMethod(
        prototype,
        "createExtensionUIContext",
        function (this: Host) {
          const ui = createUi.call(this);
          try {
            if (this.sessionManager) hosts.set(this.sessionManager, this);
          } catch {
            /* Pi may not expose a session manager during UI initialization. */
          }
          return ui;
        },
      );
    const host: ClipboardHost = {
      captures,
      draftHasFocus(manager) {
        const instance = hosts.get(manager);
        return Boolean(
          instance?.editor &&
          instance.sessionManager === manager &&
          !instance.isBashMode &&
          instance.ui?.getFocusedComponent() === instance.editor,
        );
      },
      pasteFromTerminal(manager, text) {
        const instance = hosts.get(manager);
        const editor = instance?.editor;
        // Very large pastes still use Pi's compact fallback to keep the editor responsive.
        if (
          text.length > MAX_INLINE_PASTE ||
          !host.draftHasFocus(manager) ||
          !editor?.insertTextAtCursor ||
          /^\s*[!/]/u.test(editor.getText())
        )
          return false;
        const clean = plainPaste(text, true);
        if (clean) editor.insertTextAtCursor(clean);
        instance?.ui?.requestRender();
        return true;
      },
      styleDraft(manager, paint) {
        let bound: Host["editor"];
        let restore: (() => void) | undefined;
        const dispose = () => {
          restore?.();
          restore = undefined;
          bound = undefined;
        };
        return {
          sync() {
            const host = hosts.get(manager);
            const editor =
              host?.sessionManager === manager ? host.editor : undefined;
            if (editor === bound) return;
            dispose();
            if (!editor) return;
            const original = editor.render;
            let frame:
              | {
                  text: string;
                  width: number;
                  lines: string[];
                  map: VisualPosition[];
                }
              | undefined;
            restore = replaceMethod(
              editor,
              "render",
              function (this: NonNullable<Host["editor"]>, width) {
                const rows = original.call(this, width);
                if (hosts.get(manager)?.editor !== this || host?.isBashMode)
                  return rows;
                const native = this as EditorFrame;
                const { lastWidth, scrollOffset, renderedVisibleLineCount } =
                  native;
                if (
                  !lastWidth ||
                  scrollOffset === undefined ||
                  renderedVisibleLineCount === undefined ||
                  typeof native.buildVisualLineMap !== "function"
                )
                  return rows;
                const text = this.getText();
                if (!text) return rows;
                if (frame?.text !== text || frame.width !== lastWidth) {
                  frame = {
                    text,
                    width: lastWidth,
                    lines: text.split("\n"),
                    map: native.buildVisualLineMap(lastWidth),
                  };
                }
                const { lines, map } = frame;
                // Pi returns top border, visible text, bottom border, then completions.
                return rows.map((row, index) => {
                  const visual =
                    index > 0 && index <= renderedVisibleLineCount
                      ? map[scrollOffset + index - 1]
                      : undefined;
                  return visual
                    ? paint(
                        row,
                        {
                          ...visual,
                          text:
                            lines[visual.logicalLine]?.slice(
                              visual.startCol,
                              visual.startCol + visual.length,
                            ) ?? "",
                        },
                        lines,
                        native.pastes,
                        host?.ui?.getShowHardwareCursor?.(),
                      )
                    : row;
                });
              },
            );
            if (restore) bound = editor;
          },
          dispose,
        };
      },
      process: async (bytes, mimeType, options) => {
        const { processImage } = await load("utils/image-process.js");
        return processImage(bytes, mimeType, options);
      },
    };
    async function paste(this: Host): Promise<void> {
      const capture = captures.get(this.sessionManager);
      const editor = this.editor;
      if (
        !capture ||
        this.isBashMode ||
        !editor?.insertTextAtCursor ||
        this.ui?.getFocusedComponent() !== editor ||
        /^\s*[!/]/u.test(editor.getText())
      )
        return original.call(this);
      const owner = this.sessionManager;
      const id = owner.getSessionId();
      const text = editor.getText();
      const cursor = editor.getCursor?.();
      const current = () => {
        const now = editor.getCursor?.();
        return (
          captures.get(owner) === capture &&
          this.sessionManager === owner &&
          owner.getSessionId() === id &&
          this.editor === editor &&
          this.ui?.getFocusedComponent() === editor &&
          !this.isBashMode &&
          editor.getText() === text &&
          now?.line === cursor?.line &&
          now?.col === cursor?.col
        );
      };
      try {
        const { readClipboardFilePaths, readClipboardText } =
          await load("utils/clipboard.js");
        const paths: string[] | null = await readClipboardFilePaths();
        if (!current()) return;
        let inserted: string | undefined;
        let plainText = false;
        if (paths?.length) {
          inserted = capture({ paths });
        } else {
          const { readClipboardImage } = await load("utils/clipboard-image.js");
          const image = await readClipboardImage();
          if (!current()) return;
          if (image) inserted = capture(image);
          else {
            const text = await readClipboardText();
            if (!current()) return;
            const path = text && pastedAttachmentPath(text);
            inserted = path ? capture({ paths: [path] }) : undefined;
            if (!path && text) {
              plainText = true;
              inserted = plainPaste(text);
            }
          }
        }
        if (!inserted || !current()) return;
        if (plainText) {
          // Keep the native collapse threshold and undo semantics for Ctrl+V.
          if (typeof editor.handlePaste === "function")
            editor.handlePaste(inserted);
          else editor.insertTextAtCursor(inserted);
          this.ui?.requestRender();
          return;
        }
        const line = cursor ? (text.split("\n")[cursor.line] ?? "") : "";
        const before =
          cursor && cursor.col > 0 ? line[cursor.col - 1] : undefined;
        const after = cursor ? line[cursor.col] : undefined;
        editor.insertTextAtCursor(
          (before && !/\s/u.test(before) ? " " : "") +
            inserted +
            (after && !/\s/u.test(after) ? " " : ""),
        );
        this.ui?.requestRender();
      } catch {
        // A captured paste must never fall back to Pi’s unmanaged temporary image file.
        if (current())
          this.showError?.("Clipboard paste failed. Nothing was inserted.");
      }
    }
    Object.defineProperty(paste, binding, { value: host });
    if (replaceMethod(prototype, "handleClipboardPaste", paste)) return host;
  } catch {
    /* Unsupported native builds retain Pi's clipboard behavior. */
  }
}
