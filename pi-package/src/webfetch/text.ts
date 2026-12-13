type Element = { getAttribute(name: string): string | null; remove(): void; before(value: string): void; after(value: string): void };
type Rewriter = {
	on(selector: string, handlers: { element(value: Element): void }): Rewriter;
	onDocument(handlers: { text(chunk: { text: string }): void }): Rewriter;
	transform(value: string): string;
};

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

export function readableText(contentType: string, source: string): { text: string; mode: "text" } {
	if (contentType !== "text/html" && contentType !== "application/xhtml+xml") return { text: source, mode: "text" };
	const HTMLRewriter = (globalThis as unknown as { HTMLRewriter?: new () => Rewriter }).HTMLRewriter;
	if (!HTMLRewriter) throw new Error("Reading HTML requires Pi running on Bun. Raw HTML was not returned.");
	try {
		const cleaned = new HTMLRewriter()
			.on("title,script,style,template,noscript,iframe,object,embed,svg,[hidden],[aria-hidden=true]", {
				element: node => node.remove(),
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
		const chunks: string[] = [];
		new HTMLRewriter().onDocument({ text: chunk => chunks.push(chunk.text) }).transform(cleaned);
		const text = decode(chunks.join(""))
			.replace(/[^\S\n]+/gu, " ")
			.split("\n").map(line => line.trim()).filter(Boolean).join("\n");
		return { text, mode: "text" };
	} catch {
		throw new Error("Could not extract readable HTML. Raw HTML was not returned.");
	}
}
