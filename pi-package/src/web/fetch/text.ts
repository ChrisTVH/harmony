const basicEntities: Record<string, string> = {
	amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ",
};

function decode(text: string): string {
	return text.replace(/&(#(?:[0-9]{1,7}|x[0-9a-f]{1,6})|amp|lt|gt|quot|apos|nbsp);/giu, (full, key: string) => {
		const lower = key.toLowerCase();
		if (!lower.startsWith("#")) return basicEntities[lower] ?? full;
		const hexadecimal = lower.startsWith("#x");
		const scalar = Number.parseInt(lower.slice(hexadecimal ? 2 : 1), hexadecimal ? 16 : 10);
		return scalar > 0 && scalar <= 0x10ffff && !(scalar >= 0xd800 && scalar <= 0xdfff)
			? String.fromCodePoint(scalar) : "\uFFFD";
	});
}

export type FetchFormat = "text" | "markdown" | "html";

function convertHtml(source: string, markdownBase?: string): string {
	if (typeof HTMLRewriter !== "function") throw new Error("Reading HTML requires Pi running on Bun. Raw HTML was not returned.");
	try {
		const cleaned = new HTMLRewriter()
			.on("title,script,style,template,noscript,iframe,object,embed,svg,[hidden],[aria-hidden=true]", {
				element(node) { node.remove(); },
			})
			.on("[style]", {
				element(node) {
					const style = node.getAttribute("style") ?? "";
					if (/(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*(?:hidden|collapse)|opacity\s*:\s*0(?:\.0+)?)\s*(?:!\s*important\s*)?(?:;|$)/iu.test(style)) node.remove();
				},
			})
			.on("h1,h2,h3,h4,h5,h6,p,li,br,pre,section,article,main,div,tr,td,th", {
				element(node) { node.before("\n"); node.after("\n"); },
			})
			.transform(source);
		let formatted = cleaned;
		if (markdownBase) {
			formatted = new HTMLRewriter().on("h1,h2,h3,h4,h5,h6", { element(node) {
				node.prepend("#".repeat(Number(node.tagName[1])) + " ");
			} }).on("li", { element(node) { node.prepend("- "); } })
				.on("a[href]", { element(node) {
					const raw = node.getAttribute("href");
					if (!raw || raw.startsWith("#") || raw.length > 2048) return;
					try {
						const url = new URL(decode(raw), markdownBase);
						if (!["http:", "https:"].includes(url.protocol) || url.username || url.password ||
							url.href.length > 2048) return;
						node.append(" <" + url.href + ">");
					} catch { /* Malformed links leave only their visible label. */ }
				} }).transform(cleaned);
		}
		const chunks: string[] = [];
		new HTMLRewriter().onDocument({ text(chunk) { chunks.push(chunk.text); } }).transform(formatted);
		return decode(chunks.join(""))
			.replace(/[^\S\n]+/gu, " ")
			.split("\n").map(line => line.trim()).filter(Boolean).join("\n");
	} catch {
		throw new Error("Could not extract readable HTML. Raw HTML was not returned.");
	}
}

export function readableText(contentType: string, source: string): { text: string; mode: "text" } {
	return { text: isHtml(contentType) ? convertHtml(source) : source, mode: "text" };
}

function isHtml(contentType: string): boolean {
	return contentType === "text/html" || contentType === "application/xhtml+xml";
}

export function formatFetched(contentType: string, source: string, format: FetchFormat, url: string):
	{ text: string; mode: FetchFormat } {
	if (format === "text") return readableText(contentType, source);
	if (isHtml(contentType)) return { text: format === "html" ? source : convertHtml(source, url), mode: format };
	return { text: source, mode: contentType === "text/markdown" && format === "markdown" ? "markdown" : "text" };
}
