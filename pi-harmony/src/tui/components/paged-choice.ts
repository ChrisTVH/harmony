import { matchesKey, truncateToWidth } from "@earendil-works/pi-tui";
import {
  centeredOverlay,
  formBody,
  formWidth,
  overlayGutterRows,
  renderForm,
} from "./form-frame.ts";
import { selectOption } from "../host/operator.ts";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

/** Walk every page and return only the operator's explicit last-page choice. */
export async function pagedChoice(
  ui: ReviewUI,
  title: string,
  body: string,
  accept: string,
  review: AbortSignal,
  always?: string,
  adaptive = false,
): Promise<"once" | "remember" | undefined> {
  const actions: Choice<"once" | "remember">[] = [
    { key: "once", label: accept },
  ];
  if (always) actions.push({ key: "remember", label: always });
  return pagedActions(ui, title, body, actions, review, adaptive);
}

export interface Choice<Key extends string> {
  key: Key;
  label: string;
}
type ReviewUI = Pick<ExtensionContext["ui"], "select"> &
  Partial<Pick<ExtensionContext["ui"], "custom">>;

export async function pagedActions<Key extends string>(
  ui: ReviewUI,
  title: string,
  body: string,
  actions: readonly Choice<Key>[],
  review: AbortSignal,
  adaptive = false,
): Promise<Key | undefined> {
  if (review.aborted) return undefined;
  if (adaptive && ui.custom)
    return adaptiveActions(
      { custom: ui.custom.bind(ui) },
      title,
      body,
      actions,
      review,
    );
  const rows = body.split("\n").flatMap((line) => {
    const chars = Array.from(line);
    const pieces: string[] = [];
    for (let start = 0; start < chars.length; start += 64) {
      pieces.push(
        (start > 0 ? "↪ " : "") + chars.slice(start, start + 64).join(""),
      );
    }
    return pieces.length ? pieces : [""];
  });
  const perPage = 7;
  const pageCount = Math.max(1, Math.ceil(rows.length / perPage));
  let page = 0;
  for (;;) {
    if (review.aborted) return undefined;
    const last = page === pageCount - 1;
    const next = "Next page";
    const options = [
      "Cancel",
      ...(page > 0 ? ["Previous page"] : []),
      ...(last ? actions.map((action) => action.label) : [next]),
    ];
    const choice = await selectOption(
      ui,
      `${title} (${page + 1}/${pageCount})\n${rows.slice(page * perPage, (page + 1) * perPage).join("\n")}`,
      options,
      { signal: review, blockedKind: "permission" },
    );
    if (review.aborted) return undefined;
    if (choice === "Previous page" && page > 0) page--;
    else if (choice === next && !last) page++;
    else {
      return last && !review.aborted
        ? actions.find((action) => action.label === choice)?.key
        : undefined;
    }
  }
}

function adaptiveActions<Key extends string>(
  ui: Pick<ExtensionContext["ui"], "custom">,
  title: string,
  body: string,
  choices: readonly Choice<Key>[],
  signal: AbortSignal,
): Promise<Key | undefined> {
  return ui.custom<Key | undefined>(
    (tui, theme, keys, done) => {
      let page = 0,
        selection = 0,
        geometry = "",
        shown = false,
        complete = false;
      let actions: { label: string; run: () => void }[] = [];
      const finish = (value?: Key) => {
        if (complete) return;
        complete = true;
        signal.removeEventListener("abort", cancel);
        done(signal.aborted ? undefined : value);
      };
      const cancel = () => finish();
      signal.addEventListener("abort", cancel, { once: true });
      if (signal.aborted) queueMicrotask(cancel);
      const go = (step: number) => () => {
        page += step;
        selection = 0;
        shown = false;
      };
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
          if (complete || signal.aborted) return;
          if (keys.matches(input, "tui.select.cancel") || input === "\x03") {
            cancel();
            return;
          }
          if (!shown) return;
          if (matchesKey(input, "up")) selection = Math.max(0, selection - 1);
          else if (matchesKey(input, "down"))
            selection = Math.min(actions.length - 1, selection + 1);
          else if (keys.matches(input, "tui.select.confirm"))
            actions[selection]?.run();
          tui.requestRender();
        },
        render(width) {
          shown = false;
          if (width < 1) return [];
          const span = formWidth(width);
          const height = tui.terminal.rows - overlayGutterRows;
          const hints = "↑↓ Choose · Enter · Esc cancels";
          // Reserve all possible navigation/confirmation rows and the
          // frame. A resize restarts review so no newly wrapped page is skipped.
          const capacity =
            height -
            8 -
            formBody(hints, span).length -
            Math.max(3, choices.length + 2);
          if (span < 24 || capacity < 1)
            return [
              truncateToWidth(
                "Enlarge terminal to review · Esc cancels",
                width,
              ),
            ];
          const key = span + ":" + capacity;
          if (geometry !== key) {
            geometry = key;
            page = 0;
            selection = 0;
          }
          const rows = formBody(body, span);
          const count = Math.max(1, Math.ceil(rows.length / capacity));
          const last = page + 1 === count;
          actions = [
            { label: "Cancel", run: cancel },
            ...(page > 0 ? [{ label: "Previous page", run: go(-1) }] : []),
            ...(last
              ? choices.map((choice) => ({
                  label: choice.label,
                  run: () => finish(choice.key),
                }))
              : [{ label: "Next page", run: go(1) }]),
          ];
          const lines = renderForm(theme, span, {
            section: "Harmony",
            title,
            kind: "Review",
            page: page + 1 + "/" + count,
            body: [
              ...rows.slice(page * capacity, (page + 1) * capacity),
              "",
              ...actions.map((action, i) =>
                theme.fg(
                  i === selection ? "accent" : "dim",
                  (i === selection ? "› " : "  ") + action.label,
                ),
              ),
            ],
            hints,
          });
          if (lines.length > height)
            return [
              truncateToWidth(
                "Enlarge terminal to review · Esc cancels",
                width,
              ),
            ];
          shown = true;
          return lines;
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
