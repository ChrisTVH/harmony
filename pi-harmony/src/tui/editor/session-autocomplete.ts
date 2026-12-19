import type { AutocompleteProvider } from "@earendil-works/pi-tui";

type SessionCompletion = { id: string; title?: string };
const safeTitle = (title: string | undefined) =>
  title
    ?.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ")
    .trim()
    .slice(0, 100);

const actions = [
  {
    value: "stats",
    label: "stats",
    description: "Show Pi’s detailed session metrics",
  },
  {
    value: "children",
    label: "children",
    description: "Browse child session history",
  },
  {
    value: "delete ",
    label: "delete",
    description: "Review deletion by session ID",
  },
  {
    value: "archive ",
    label: "archive",
    description: "Archive a saved session by ID",
  },
  {
    value: "restore ",
    label: "restore",
    description: "Restore an archived session by ID",
  },
];

function sessionPrefix(
  lines: string[],
  row: number,
  column: number,
): string | undefined {
  if (lines.length !== 1 || row !== 0) return;
  return /^[ \t]*\/session ([^\r\n]*)$/u.exec(
    lines[0]?.slice(0, column) ?? "",
  )?.[1];
}

export function sessionAutocomplete(
  base: AutocompleteProvider,
  ids: (prefix: string) => Promise<readonly SessionCompletion[]>,
  activeId: () => string,
  restoreIds?: (prefix: string) => Promise<readonly SessionCompletion[]>,
): AutocompleteProvider {
  return {
    shouldTriggerFileCompletion(lines, row, column) {
      return (
        sessionPrefix(lines, row, column) !== undefined ||
        (base.shouldTriggerFileCompletion?.(lines, row, column) ?? true)
      );
    },
    async getSuggestions(lines, row, column, options) {
      const argument = sessionPrefix(lines, row, column);
      if (argument === undefined) {
        const result = await base.getSuggestions(lines, row, column, options);
        if (!result || !result.prefix.startsWith("/")) return result;
        return {
          ...result,
          items: result.items.map((item) =>
            item.value === "session" && item.label === "session"
              ? { ...item, description: "Open Harmony’s session browser" }
              : item,
          ),
        };
      }
      const match = /^(delete|archive|restore) +([A-Za-z0-9._-]*)$/u.exec(
        argument,
      );
      const idPrefix = match?.[2];
      if (idPrefix !== undefined) {
        const current = activeId();
        const lookup = match?.[1] === "restore" ? restoreIds : ids;
        const matches =
          (await lookup?.(idPrefix).catch(
            (): readonly SessionCompletion[] => [],
          )) ?? [];
        if (
          options.signal.aborted ||
          activeId() !== current ||
          !matches.length ||
          matches.some((item) => item.id === idPrefix)
        )
          return null;
        return {
          prefix: idPrefix,
          items: matches.map(({ id, title }) => ({
            value: id,
            label: safeTitle(title) || id,
            description: id === current ? "Current session · " + id : id,
          })),
        };
      }
      const items = actions.filter(
        (item) => item.label.startsWith(argument) && item.label !== argument,
      );
      return items.length ? { prefix: argument, items } : null;
    },
    applyCompletion: (...args) => base.applyCompletion(...args),
  };
}
