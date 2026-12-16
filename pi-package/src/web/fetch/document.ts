import { JsonlSessionClient } from "../../transport/session.ts";
import { parseFetchPage, type Fetched, type WebPage } from "./schema.ts";

const MAX_PAGES = 64;

export interface FetchStream {
	request(operation: string, params: unknown, signal?: AbortSignal): Promise<unknown>;
	close(force?: boolean): Promise<void>;
}

function invalid(): Error { return new Error("Invalid Harmony web fetch page."); }

export async function readPages(stream: FetchStream, url: string, signal: AbortSignal): Promise<Fetched> {
	let offset = 0;
	let previous: WebPage | undefined;
	const pieces: string[] = [];
	try {
		for (let i = 0; i < MAX_PAGES; i++) {
			signal.throwIfAborted();
			const raw = i === 0
				? await stream.request("webfetch.get", { url, complete: true }, signal)
				: await stream.request("webfetch.next", { offset }, signal);
			signal.throwIfAborted();
			const page = parseFetchPage(raw, url, offset, previous);
			pieces.push(page.text);
			if (page.next_offset === null) return { url, content_type: page.content_type, text: pieces.join("") };
			previous = page;
			offset = page.next_offset;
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
