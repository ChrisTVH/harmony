import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import {
  getSelectPageIndex,
  Input,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
  type Component,
  type KeybindingsManager,
} from "@earendil-works/pi-tui";

type RowLabel = { label: string; detail?: string; search?: string };
export type SessionMenuRow<T> = RowLabel &
  (
    | { branch: SessionMenu<T> }
    | { load(signal: AbortSignal): Promise<SessionMenu<T>> }
    | { value: T }
  );
export interface SessionMenu<T> {
  title: string;
  rows: readonly SessionMenuRow<T>[];
  empty?: string;
  body?: readonly string[];
}

function clean(value: string): string {
  return value
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ")
    .replace(/ +/gu, " ")
    .trim();
}

export function sessionLastOpened(value: number | undefined): string {
  if (value === undefined || !Number.isFinite(value))
    return "Last opened: unknown";
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? "Last opened: unknown"
    : "Last opened: " +
        date.toISOString().slice(0, 16).replace("T", " ") +
        " UTC";
}

export function sessionMenuRows<T>(
  menu: SessionMenu<T>,
  query: string,
): readonly SessionMenuRow<T>[] {
  const normalize = (value: string) =>
    clean(value).normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
  const terms = normalize(query).split(/\s+/u).filter(Boolean);
  if (!terms.length) return menu.rows;
  return menu.rows.filter((row) => {
    const searchable = normalize(
      [row.label, row.detail ?? "", row.search ?? ""].join(" "),
    );
    return terms.every((term) => searchable.includes(term));
  });
}

type Color = "accent" | "muted" | "dim" | "text" | "border";
type Styles = { fg(color: Color, text: string): string };
type State<T> = { menu: SessionMenu<T>; input: Input; selected: number };
const PAGE = 8;

class SessionLibrary<T> implements Component {
  readonly capturesViewportInput = true;
  private readonly levels: State<T>[];
  private finishDone = false;
  private loading?: AbortController;
  private readonly cancel = () => this.finish(undefined);
  focused = false;

  constructor(
    root: SessionMenu<T>,
    private readonly theme: Styles,
    private readonly keys: KeybindingsManager,
    private readonly redraw: () => void,
    private readonly done: (value: T | undefined) => void,
    private readonly signal?: AbortSignal,
    initialBranch?: SessionMenu<T>,
    initialRow?: string,
  ) {
    const parent = this.state(root);
    this.levels = [parent];
    if (initialBranch) {
      parent.selected = Math.max(
        0,
        root.rows.findIndex(
          (row) => "branch" in row && row.branch === initialBranch,
        ),
      );
      const child = this.state(initialBranch);
      child.selected = Math.max(
        0,
        initialBranch.rows.findIndex((row) => row.label === initialRow),
      );
      this.levels.push(child);
    }
    signal?.addEventListener("abort", this.cancel, { once: true });
    if (signal?.aborted) queueMicrotask(this.cancel);
  }

  private get top(): State<T> {
    return this.levels[this.levels.length - 1]!;
  }

  private state(menu: SessionMenu<T>): State<T> {
    return {
      menu,
      selected: 0,
      input: new Input({
        prompt: "> ",
        placeholder: "Type to search",
        placeholderStyle: (str) => this.theme.fg("dim", str),
      }),
    };
  }

  private finish(value: T | undefined): void {
    if (this.finishDone) return;
    this.finishDone = true;
    this.loading?.abort();
    this.signal?.removeEventListener("abort", this.cancel);
    this.done(value);
  }

  dispose(): void {
    this.signal?.removeEventListener("abort", this.cancel);
    // Pi resets inline components before it finishes removing them from the editor.
    if (!this.finishDone) queueMicrotask(this.cancel);
  }

  invalidate(): void {}

  render(width: number): string[] {
    if (width < 1) return [];
    const { menu, input, selected } = this.top;
    const rows = sessionMenuRows(menu, input.getValue());
    const first = Math.max(
      0,
      Math.min(selected - Math.floor(PAGE / 2), rows.length - PAGE),
    );
    const fit = (value: string, cells = width) =>
      truncateToWidth(value, Math.max(0, cells), "…");
    const color = (shade: Color, value: string) =>
      this.theme.fg(shade, fit(value));
    input.focused = this.focused;
    // Match Pi's SettingsSelector: a dynamic themed rule on either side
    // of the search input, menu and help, using the actual editor width.
    const border = this.theme.fg("border", "─".repeat(width));
    const lines = [
      border,
      ...input.render(width),
      color(
        "accent",
        this.levels.map((level) => clean(level.menu.title)).join(" › "),
      ),
      "",
    ];
    // Align details just after the widest label in this filtered branch.
    // A long label must not take most of the space from every description.
    const prefixWidth = 2;
    const gap = 2;
    const columns = width >= 26;
    const shown = rows.slice(first, first + PAGE);
    const available = width - prefixWidth - gap;
    let widestLabel = 1;
    let widestDetail = 0;
    for (const row of shown) {
      if (!row.detail) continue;
      widestLabel = Math.max(widestLabel, visibleWidth(clean(row.label)));
      widestDetail = Math.max(widestDetail, visibleWidth(clean(row.detail)));
    }
    const labelWidth = Math.max(
      1,
      Math.min(
        widestLabel,
        Math.max(Math.floor(available / 3), available - widestDetail),
      ),
    );
    const detailStart = prefixWidth + labelWidth + gap;
    const appendDetail = (
      detail: string,
      cells: number,
      active: boolean,
    ): string[] => {
      if (!active || visibleWidth(detail) <= cells) return [fit(detail, cells)];
      // For narrow windows show the selected description over additional
      // lines, not every row's long description or path at once.
      const wrapped = wrapTextWithAnsi(detail, cells);
      const limit = 5;
      if (wrapped.length <= limit)
        return wrapped.map((line) => fit(line, cells));
      return [
        ...wrapped.slice(0, limit - 1).map((line) => fit(line, cells)),
        truncateToWidth(wrapped[limit - 1]!, cells - 1, "") + "…",
      ];
    };
    for (const [index, row] of shown.entries()) {
      const active = first + index === selected;
      const prefix = active ? "› " : "  ";
      const label = clean(row.label);
      const detail = row.detail && clean(row.detail);
      const shade = active ? "accent" : "text";
      if (!detail || !columns) {
        lines.push(color(shade, prefix + label));
        if (detail && active && width >= 8) {
          for (const part of appendDetail(detail, width - prefixWidth, true)) {
            lines.push(" ".repeat(prefixWidth) + this.theme.fg("muted", part));
          }
        }
        continue;
      }
      const primary = fit(label, labelWidth);
      const [head, ...tail] = appendDetail(detail, width - detailStart, active);
      const padding = " ".repeat(labelWidth - visibleWidth(primary) + gap);
      lines.push(
        color(shade, prefix + primary) +
          padding +
          this.theme.fg("muted", head!),
      );
      for (const part of tail)
        lines.push(" ".repeat(detailStart) + this.theme.fg("muted", part));
    }
    if (menu.body?.length && !input.getValue()) {
      for (const part of menu.body) {
        const safe = part.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ");
        lines.push(
          ...wrapTextWithAnsi(safe, width).map((line) => color("muted", line)),
        );
      }
    }
    if (!rows.length && (input.getValue() || !menu.body?.length)) {
      lines.push(
        color(
          "muted",
          input.getValue()
            ? "No matching entries."
            : clean(menu.empty ?? "Nothing here yet."),
        ),
      );
    }
    if (rows.length > PAGE)
      lines.push(color("dim", `(${selected + 1}/${rows.length})`));
    lines.push(
      "",
      color(
        "dim",
        "↑↓ Navigate · Enter Select · Esc " +
          (this.levels.length > 1 ? "Back" : "Close"),
      ),
      border,
    );
    return lines;
  }

  private open(
    row: RowLabel & { load(signal: AbortSignal): Promise<SessionMenu<T>> },
  ): void {
    const controller = new AbortController();
    const loading = this.state({
      title: row.label,
      rows: [],
      empty: "Loading…",
    });
    this.loading = controller;
    this.levels.push(loading);
    const show = (menu: SessionMenu<T>) => {
      if (controller.signal.aborted || this.finishDone || this.top !== loading)
        return;
      this.loading = undefined;
      this.levels[this.levels.length - 1] = this.state(menu);
      this.redraw();
    };
    void Promise.resolve()
      .then(() => {
        controller.signal.throwIfAborted();
        return row.load(controller.signal);
      })
      .then(show, () =>
        show({
          title: row.label,
          rows: [],
          empty: "This session could not be verified.",
        }),
      );
  }

  handleInput(data: string): void {
    if (this.finishDone || this.signal?.aborted) return;
    const state = this.top;
    const before = state.input.getValue();
    const rows = sessionMenuRows(state.menu, before);
    const page = getSelectPageIndex(
      this.keys,
      data,
      state.selected,
      rows.length,
      PAGE,
    );
    if (this.keys.matches(data, "tui.select.cancel")) {
      if (this.levels.length === 1) return this.finish(undefined);
      this.loading?.abort();
      this.loading = undefined;
      this.levels.pop();
    } else if (this.loading) {
      return;
    } else if (this.keys.matches(data, "tui.select.confirm")) {
      const row = rows[state.selected];
      if (!row) return;
      if ("branch" in row) this.levels.push(this.state(row.branch));
      else if ("load" in row) this.open(row);
      else return this.finish(row.value);
    } else if (this.keys.matches(data, "tui.select.up")) {
      if (rows.length)
        state.selected = (state.selected + rows.length - 1) % rows.length;
    } else if (this.keys.matches(data, "tui.select.down")) {
      if (rows.length) state.selected = (state.selected + 1) % rows.length;
    } else if (page !== undefined) {
      state.selected = page;
    } else if (data.length <= 4096) {
      state.input.handleInput(data);
      const after = state.input.getValue();
      const safe = clean(after).slice(0, 160);
      // Preserve ordinary spaces while typing multi-word queries; remove only unsafe controls.
      if (after.length > 160 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(after))
        state.input.setValue(safe);
      if (before !== state.input.getValue()) state.selected = 0;
    }
    this.redraw();
  }
}

/** Use Pi's inline extension dialog slot, the same region occupied by /settings. */
export async function showSessionLibrary<T>(
  ui: Pick<ExtensionUIContext, "custom">,
  root: SessionMenu<T>,
  signal?: AbortSignal,
  initialBranch?: SessionMenu<T>,
  initialRow?: string,
): Promise<T | undefined> {
  if (signal?.aborted) return undefined;
  return ui.custom<T | undefined>(
    (tui, theme, keys, done) =>
      new SessionLibrary(
        root,
        theme,
        keys,
        () => tui.requestRender(),
        done,
        signal,
        initialBranch,
        initialRow,
      ),
    { overlay: false },
  );
}
