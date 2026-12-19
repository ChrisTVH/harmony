import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

type Ui = ExtensionContext["ui"];

/** Keep Pi's caller, options, and cancellation semantics intact across TUI and RPC. */
export function selectOption(
  ui: Pick<Ui, "select">,
  ...args: Parameters<Ui["select"]>
): ReturnType<Ui["select"]> {
  return ui.select(...args);
}

export function inputText(
  ui: Pick<Ui, "input">,
  ...args: Parameters<Ui["input"]>
): ReturnType<Ui["input"]> {
  return ui.input(...args);
}

export function editText(
  ui: Pick<Ui, "editor">,
  ...args: Parameters<Ui["editor"]>
): ReturnType<Ui["editor"]> {
  return ui.editor(...args);
}

export function confirmChoice(
  ui: Pick<Ui, "confirm">,
  ...args: Parameters<Ui["confirm"]>
): ReturnType<Ui["confirm"]> {
  return ui.confirm(...args);
}

export function notifyOperator(
  ui: Pick<Ui, "notify"> | undefined,
  ...args: Parameters<Ui["notify"]>
): void {
  ui?.notify(...args);
}

export function setTextWidget(
  ui: Pick<Ui, "setWidget">,
  key: string,
  lines: string[] | undefined,
): void {
  ui.setWidget(key, lines);
}

export function addAutocomplete(
  ui: Pick<Ui, "addAutocompleteProvider">,
  ...args: Parameters<Ui["addAutocompleteProvider"]>
): void {
  ui.addAutocompleteProvider(...args);
}

export function customComponent(ui: Pick<Ui, "custom">): Ui["custom"] {
  return ui.custom.bind(ui);
}
