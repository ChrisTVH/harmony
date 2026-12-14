import { JsonlSessionClient } from "../transport/session.ts";
import { UNTRUSTED_WEB } from "../web/evidence.ts";

const MAX_BYTES = 256 * 1024;
const MAX_PAGES = 64;
const supported = new Set(["text/plain", "text/markdown", "text/html", "application/xhtml+xml"]);

type Page = { url: string; content_type: string; trust: string; text: string; offset: number; next_offset: number | null; total_bytes: number };
export type Fetched = Pick<Page, "url" | "content_type" | "text">;

export interface FetchStream {
	request(operation: string, params: unknown, signal?: AbortSignal): Promise<unknown>;
	close(force?: boolean): Promise<void>;
}

function invalid(): Error { return new Error("Invalid Harmony web fetch page."); }

export async function readPages(stream: FetchStream, url: string, signal: AbortSignal): Promise<Fetched> {
	let offset = 0;
	let kind: string | undefined;
	let total: number | undefined;
	const pieces: string[] = [];
	try {
		for (let i = 0; i < MAX_PAGES; i++) {
			signal.throwIfAborted();
			const raw = i === 0
				? await stream.request("webfetch.get", { url, complete: true }, signal)
				: await stream.request("webfetch.next", { offset }, signal);
			signal.throwIfAborted();
			if (!raw || typeof raw !== "object") throw invalid();
			const page = raw as Page;
			if (page.url !== url || page.trust !== UNTRUSTED_WEB || !supported.has(page.content_type) ||
				typeof page.text !== "string" || page.offset !== offset ||
				!Number.isSafeInteger(page.total_bytes) || page.total_bytes < 0 || page.total_bytes > MAX_BYTES ||
				(kind !== undefined && kind !== page.content_type) ||
				(total !== undefined && total !== page.total_bytes)) throw invalid();
			kind = page.content_type;
			total = page.total_bytes;
			const end = offset + Buffer.byteLength(page.text, "utf8");
			if (end > total || page.next_offset !== (end < total ? end : null) || (end === offset && end < total)) throw invalid();
			pieces.push(page.text);
			if (page.next_offset === null) return { url, content_type: kind, text: pieces.join("") };
			offset = end;
		}
		throw invalid();
	} finally {
		await stream.close(true);
	}
}

export function fetchDocument(url: string, cwd: string, signal?: AbortSignal): Promise<Fetched> {
	const deadline = AbortSignal.timeout(12_000);
	const active = signal ? AbortSignal.any([signal, deadline]) : deadline;
	return readPages(new JsonlSessionClient(cwd, {}, "Harmony web fetch", true, 10_000), url, active);
}
