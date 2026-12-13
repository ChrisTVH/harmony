import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

/** Require a positive action after every page has been shown. */
export async function reviewPages(
	ctx: ExtensionContext,
	title: string,
	body: string,
	accept: string,
	signal?: AbortSignal,
): Promise<boolean> {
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
		if (signal?.aborted) return false;
		const last = page === pageCount - 1;
		const next = last ? accept : "Next page";
		const options = ["Cancel", ...(page > 0 ? ["Previous page"] : []), next];
		const choice = await ctx.ui.select(
			`${title} (${page + 1}/${pageCount})\n${rows.slice(page * perPage, (page + 1) * perPage).join("\n")}`,
			options,
			{ signal, blockedKind: "permission" },
		);
		if (choice === "Previous page" && page > 0) page--;
		else if (choice === next && !last) page++;
		else return last && choice === next && !signal?.aborted;
	}
}
