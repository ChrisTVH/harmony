import type { AutocompleteProvider } from "@earendil-works/pi-tui";

function isOperatorArgument(
  lines: string[],
  row: number,
  column: number,
): boolean {
  return /^\s*\/(?:harmony|goal) /u.test((lines[row] ?? "").slice(0, column));
}

// Pi sends forced file completion when Tab starts a new menu after a slash
// command's name. Route Harmony's argument prefix back to slash completion.
export function harmonyAutocomplete(
  current: AutocompleteProvider,
): AutocompleteProvider {
  return {
    shouldTriggerFileCompletion(lines, row, column) {
      return (
        (lines.length === 1 &&
          row === 0 &&
          isOperatorArgument(lines, row, column)) ||
        (current.shouldTriggerFileCompletion?.(lines, row, column) ?? true)
      );
    },
    getSuggestions(lines, row, column, options) {
      if (!isOperatorArgument(lines, row, column))
        return current.getSuggestions(lines, row, column, options);
      // An operator command goes on its own line. Never suggest private
      // local IDs in a multiline prompt that could go to the model.
      if (lines.length !== 1 || row !== 0) {
        return options.force
          ? current.getSuggestions(lines, row, column, options)
          : Promise.resolve(null);
      }
      return current.getSuggestions(
        lines,
        row,
        column,
        options.force ? { ...options, force: false } : options,
      );
    },
    applyCompletion(lines, row, column, item, prefix) {
      return current.applyCompletion(lines, row, column, item, prefix);
    },
  };
}

// Hide individual Pi skill commands only in the root command menu. Native
// discovery, automatic use, and expansion remain owned by Pi.
export function skillsAutocomplete(
  current: AutocompleteProvider,
): AutocompleteProvider {
  const routed: AutocompleteProvider = {
    shouldTriggerFileCompletion(lines, row, column) {
      return (
        (lines.length === 1 &&
          row === 0 &&
          /^\s*\/skills /u.test((lines[0] ?? "").slice(0, column))) ||
        (current.shouldTriggerFileCompletion?.(lines, row, column) ?? true)
      );
    },
    async getSuggestions(lines, row, column, options) {
      const prefix = (lines[row] ?? "").slice(0, column).trimStart();
      if (lines.length !== 1 || row !== 0) {
        if (prefix.startsWith("/skills ") && !options.force) return null;
        return current.getSuggestions(lines, row, column, options);
      }
      if (prefix.startsWith("/skills ")) {
        return current.getSuggestions(lines, row, column, {
          ...options,
          force: false,
        });
      }
      const result = await current.getSuggestions(lines, row, column, options);
      if (
        options.force ||
        !result ||
        !/^\/[^\s]*$/u.test(prefix) ||
        result.prefix !== prefix
      )
        return result;
      const items = result.items.filter(
        (item) => !item.value.startsWith("skill:"),
      );
      return items.length ? { ...result, items } : null;
    },
    applyCompletion: (...args) => current.applyCompletion(...args),
  };
  return routed;
}
