import { JsonlSessionClient } from "../../transport/session.ts";
import type { FetchFormat } from "./text.ts";
import {
  parseFetchPage,
  parseRedirect,
  type FetchReply,
  type WebPage,
} from "./schema.ts";

const MAX_PAGES = 64;

export interface FetchStream {
  request(
    operation: string,
    params: unknown,
    signal?: AbortSignal,
  ): Promise<unknown>;
  close(force?: boolean): Promise<void>;
}

function invalid(): Error {
  return new Error("Invalid Harmony web fetch page.");
}

export interface FetchOptions {
  format?: FetchFormat;
  timeout?: number;
  reportRedirect?: boolean;
}

export async function readPages(
  stream: FetchStream,
  url: string,
  signal: AbortSignal,
  options: FetchOptions = {},
): Promise<FetchReply> {
  let offset = 0;
  let previous: WebPage | undefined;
  const pieces: string[] = [];
  try {
    for (let i = 0; i < MAX_PAGES; i++) {
      signal.throwIfAborted();
      const raw =
        i === 0
          ? await stream.request(
              "webfetch.get",
              {
                url,
                complete: true,
                ...(options.format && { format: options.format }),
                ...(options.timeout !== undefined && {
                  timeout: options.timeout,
                }),
                ...(options.reportRedirect && { report_redirect: true }),
              },
              signal,
            )
          : await stream.request("webfetch.next", { offset }, signal);
      signal.throwIfAborted();
      const redirect =
        options.reportRedirect && i === 0 ? parseRedirect(raw, url) : undefined;
      if (redirect) return redirect;
      const page = parseFetchPage(raw, url, offset, previous);
      pieces.push(page.text);
      if (page.next_offset === null)
        return { url, content_type: page.content_type, text: pieces.join("") };
      previous = page;
      offset = page.next_offset;
    }
    throw invalid();
  } finally {
    await stream.close(true);
  }
}

export function fetchDocument(
  url: string,
  cwd: string,
  signal?: AbortSignal,
  options: FetchOptions = {},
): Promise<FetchReply> {
  const milliseconds = (options.timeout ?? 30) * 1000;
  const deadline = AbortSignal.timeout(milliseconds + 4000);
  const active = signal ? AbortSignal.any([signal, deadline]) : deadline;
  return readPages(
    new JsonlSessionClient(
      cwd,
      {},
      "Harmony web fetch",
      true,
      milliseconds + 2000,
    ),
    url,
    active,
    options,
  );
}
