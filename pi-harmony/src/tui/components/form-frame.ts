import {
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";

interface Palette {
  fg(
    color: "accent" | "text" | "muted" | "dim" | "warning" | "borderMuted",
    value: string,
  ): string;
}

export interface FormField {
  label: string;
  value: string;
}

export const centeredOverlay = {
  anchor: "center",
  width: 86,
  margin: 1,
} as const;
export const overlayGutterRows = 2;

export interface FormFrame {
  section: string;
  title: string;
  kind: "Review" | "Private input";
  body: readonly string[];
  hints: string;
  page?: string;
}

export function formWidth(columns: number): number {
  return Math.max(1, Math.min(columns, 86));
}

export function formBody(message: string, width: number): string[] {
  return message
    .split("\n")
    .flatMap((line) => wrapTextWithAnsi(line, Math.max(1, width - 4)));
}

export function formFields(
  theme: Palette,
  fields: readonly FormField[],
  width: number,
): string[] {
  const usable = Math.max(1, width - 4);
  return fields.flatMap(({ label, value }) => {
    if (!label) return formBody(value, width);
    const labelWidth = Math.min(13, Math.max(8, Math.floor(usable / 3)));
    const labelText = truncateToWidth(label, labelWidth);
    const padding = " ".repeat(
      Math.max(1, labelWidth + 1 - visibleWidth(labelText)),
    );
    const indent = " ".repeat(labelWidth + 1);
    return wrapTextWithAnsi(
      value,
      Math.max(1, usable - visibleWidth(indent)),
    ).map((line, index) =>
      index === 0
        ? theme.fg("muted", labelText) + padding + line
        : indent + line,
    );
  });
}

export function renderForm(
  theme: Palette,
  width: number,
  form: FormFrame,
): string[] {
  const border = (char: string): string => theme.fg("borderMuted", char);
  const rail = (text: string): string => {
    const available = Math.max(1, width - 4);
    const shown = truncateToWidth(text, available);
    return (
      border("│") +
      " " +
      shown +
      " ".repeat(Math.max(0, available - visibleWidth(shown))) +
      " " +
      border("│")
    );
  };
  return [
    border("╭" + "─".repeat(Math.max(0, width - 2)) + "╮"),
    rail(theme.fg("accent", form.title)),
    rail(
      theme.fg(
        "muted",
        form.section + " · " + form.kind + (form.page ? " · " + form.page : ""),
      ),
    ),
    rail(""),
    ...form.body.map(rail),
    rail(""),
    ...formBody(form.hints, width).map((line) => rail(theme.fg("dim", line))),
    border("╰" + "─".repeat(Math.max(0, width - 2)) + "╯"),
  ];
}
