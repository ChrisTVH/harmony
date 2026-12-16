import { selectOption } from "../host/operator.ts";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

/** Walk every page and return only the operator's explicit last-page choice. */
export async function pagedChoice(
	ui: Pick<ExtensionContext["ui"], "select">,
	title: string,
	body: string,
	accept: string,
	review: AbortSignal,
	always?: string,
): Promise<"once" | "remember" | undefined> {
	const actions: Choice<"once" | "remember">[] = [{ key: "once", label: accept }];
	if (always) actions.push({ key: "remember", label: always });
	return pagedActions(ui, title, body, actions, review);
}

export interface Choice<Key extends string> { key: Key; label: string }

export async function pagedActions<Key extends string>(
	ui: Pick<ExtensionContext["ui"], "select">,
	title: string,
	body: string,
	actions: readonly Choice<Key>[],
	review: AbortSignal,
): Promise<Key | undefined> {
	const rows = body.split("\n").flatMap((line) => {
		const chars = Array.from(line);
		const pieces: string[] = [];
		for (let start = 0; start < chars.length; start += 64) {
			pieces.push((start > 0 ? "↪ " : "") + chars.slice(start, start + 64).join(""));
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
		const options = ["Cancel", ...(page > 0 ? ["Previous page"] : []),
			...(last ? actions.map(action => action.label) : [next])];
		const choice = await selectOption(ui,
			`${title} (${page + 1}/${pageCount})\n${rows.slice(page * perPage, (page + 1) * perPage).join("\n")}`,
			options,
			{ signal: review, blockedKind: "permission" },
		);
		if (review.aborted) return undefined;
		if (choice === "Previous page" && page > 0) page--;
		else if (choice === next && !last) page++;
		else {
			return last && !review.aborted ? actions.find(action => action.label === choice)?.key : undefined;
		}
	}
}
