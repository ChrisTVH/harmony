import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

/** Require a positive action after every page has been shown. */
export async function reviewPages(
	ctx: ExtensionContext,
	title: string,
	body: string,
	accept: string,
	signal?: AbortSignal,
	timeoutMs = 90_000,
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
	const deadline = performance.now() + timeoutMs;
	const expiry = AbortSignal.timeout(timeoutMs);
	const review = signal ? AbortSignal.any([signal, expiry]) : expiry;
	let page = 0;
	for (;;) {
		const remaining = Math.ceil(deadline - performance.now());
		if (review.aborted || remaining <= 0) return false;
		const last = page === pageCount - 1;
		const next = last ? accept : "Next page";
		const options = ["Cancel", ...(page > 0 ? ["Previous page"] : []), next];
		const choice = await cancellable(() => ctx.ui.select(
			`${title} (${page + 1}/${pageCount})\n${rows.slice(page * perPage, (page + 1) * perPage).join("\n")}`,
			options,
			{ signal: review, timeout: remaining, blockedKind: "permission" },
		), review);
		if (choice === "Previous page" && page > 0) page--;
		else if (choice === next && !last) page++;
		else return last && choice === next && !review.aborted && performance.now() < deadline;
	}
}

async function cancellable(
	choose: () => Promise<string | undefined>,
	signal: AbortSignal,
): Promise<string | undefined> {
	if (signal.aborted) return undefined;
	let cancel!: () => void;
	const stopped = new Promise<undefined>(resolve => { cancel = () => resolve(undefined); });
	signal.addEventListener("abort", cancel, { once: true });
	try {
		return await Promise.race([stopped, choose()]);
	} finally {
		signal.removeEventListener("abort", cancel);
	}
}
