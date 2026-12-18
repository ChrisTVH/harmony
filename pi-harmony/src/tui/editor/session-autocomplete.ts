import type { AutocompleteProvider } from "@earendil-works/pi-tui";

const actions = [
	{ value: "stats", label: "stats", description: "Show Pi’s detailed session metrics" },
	{ value: "children", label: "children", description: "Browse child session history" },
	{ value: "delete ", label: "delete", description: "Review deletion by session ID" },
	{ value: "archive ", label: "archive", description: "Archive a saved session by ID" },
	{ value: "restore ", label: "restore", description: "Restore an archived session by ID" },
];

function sessionPrefix(lines: string[], row: number, column: number): string | undefined {
	if (lines.length !== 1 || row !== 0) return;
	return /^[ \t]*\/session ([^\r\n]*)$/u.exec(lines[0]?.slice(0, column) ?? "")?.[1];
}

export function sessionAutocomplete(base: AutocompleteProvider, ids: (prefix: string) => Promise<readonly string[]>,
	activeId: () => string, restoreIds?: (prefix: string) => Promise<readonly string[]>): AutocompleteProvider {
	return {
		shouldTriggerFileCompletion(lines, row, column) {
			return sessionPrefix(lines, row, column) !== undefined ||
				(base.shouldTriggerFileCompletion?.(lines, row, column) ?? true);
		},
		async getSuggestions(lines, row, column, options) {
			const argument = sessionPrefix(lines, row, column);
			if (argument === undefined) return base.getSuggestions(lines, row, column, options);
			const match = /^(delete|archive|restore) +([A-Za-z0-9._-]*)$/u.exec(argument);
			const idPrefix = match?.[2];
			if (idPrefix !== undefined) {
				const current = activeId();
				const lookup = match?.[1] === "restore" ? restoreIds : ids;
				const matches = await lookup?.(idPrefix).catch((): readonly string[] => []) ?? [];
				if (options.signal.aborted || activeId() !== current || !matches.length || matches.includes(idPrefix)) return null;
				return { prefix: idPrefix, items: matches.map(id => ({
					value: id, label: id, ...(id === current ? { description: "Current session" } : {}),
				})) };
			}
			const items = actions.filter(item => item.label.startsWith(argument) && item.label !== argument);
			return items.length ? { prefix: argument, items } : null;
		},
		applyCompletion: (...args) => base.applyCompletion(...args),
	};
}
