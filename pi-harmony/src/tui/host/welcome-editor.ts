import {
  CustomEditor,
  type KeybindingsManager,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import {
  visibleWidth,
  type EditorTheme,
  type TUI,
  type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import {
  welcomeDetails,
  welcomeGeometry,
  type WelcomeContext,
} from "../components/welcome.ts";

/** Keep Pi's logical editor, IME marker, history and autocomplete. Translate
 * coordinates only while this alternate presentation is active. */
export class WelcomeEditor extends CustomEditor {
  private hit?: { width: number; left: number; top: number; height: number };
  public decorationRows = 0;

  constructor(
    tui: TUI,
    editorTheme: EditorTheme,
    keys: KeybindingsManager,
    private readonly surface: TUI,
    private readonly palette: Theme,
    private readonly context: () => WelcomeContext,
    private readonly enabled: () => boolean,
  ) {
    super(tui, editorTheme, keys, { paddingX: 2, embedWorkingStatus: true });
  }

  override render(columns: number): string[] {
    const layout = this.enabled()
      ? welcomeGeometry(columns, this.surface.terminal.rows)
      : undefined;
    if (!layout) {
      this.hit = undefined;
      this.decorationRows = 0;
      return super.render(columns);
    }
    const pad = " ".repeat(layout.left);
    const editor = super.render(layout.width);
    if (this.getText().length === 0 && editor.length === 3 && editor[1]) {
      // Keep the real hardware-cursor marker and fake cursor, replacing
      // only the editor's trailing padding, never its stored text.
      const hint = "Ask anything…";
      const tail = / +$/u.exec(editor[1]);
      if (tail && tail[0].length >= visibleWidth(hint)) {
        editor[1] =
          editor[1].slice(0, tail.index) +
          this.palette.fg("dim", hint) +
          " ".repeat(tail[0].length - visibleWidth(hint));
      }
    }
    const top = 0;
    this.hit = { ...layout, top, height: editor.length };
    const details = welcomeDetails(
      this.palette,
      this.context(),
      layout.width,
      columns,
    );
    const painted = [...editor.map((row) => pad + row), "", ...details];
    this.decorationRows = painted.length;
    return painted;
  }

  override handleMouse(
    event: TuiMouseEvent,
  ): ReturnType<CustomEditor["handleMouse"]> {
    const hit = this.hit;
    if (!hit) return super.handleMouse(event);
    if (
      event.x < hit.left ||
      event.x >= hit.left + hit.width ||
      event.y < hit.top ||
      event.y >= hit.top + hit.height
    )
      return undefined;
    return super.handleMouse({
      ...event,
      x: event.x - hit.left,
      y: event.y - hit.top,
      width: hit.width,
      height: hit.height,
    });
  }
}
