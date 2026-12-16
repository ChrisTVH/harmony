import type { AutocompleteProvider } from "@earendil-works/pi-tui";

function isHarmonyArgument(lines: string[], row: number, column: number): boolean {
	return /^\s*\/harmony /u.test((lines[row] ?? "").slice(0, column));
}

// Pi sends forced file completion when Tab starts a new menu after a slash
// command's name. Route Harmony's argument prefix back to slash completion.
export function harmonyAutocomplete(current: AutocompleteProvider): AutocompleteProvider {
	return {
		shouldTriggerFileCompletion(lines, row, column) {
			return (lines.length === 1 && row === 0 && isHarmonyArgument(lines, row, column)) ||
				(current.shouldTriggerFileCompletion?.(lines, row, column) ?? true);
		},
		getSuggestions(lines, row, column, options) {
			if (!isHarmonyArgument(lines, row, column)) return current.getSuggestions(lines, row, column, options);
			// An operator command goes on its own line. Never suggest private
			// local IDs in a multiline prompt that could go to the model.
			if (lines.length !== 1 || row !== 0) {
				return options.force ? current.getSuggestions(lines, row, column, options) : Promise.resolve(null);
			}
			return current.getSuggestions(lines, row, column, options.force ? { ...options, force: false } : options);
		},
		applyCompletion(lines, row, column, item, prefix) {
			return current.applyCompletion(lines, row, column, item, prefix);
		},
	};
}
