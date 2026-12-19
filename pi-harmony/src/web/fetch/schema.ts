import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { UNTRUSTED_WEB } from "../shared/evidence.ts";

export const MAX_DOCUMENT_BYTES = 256 * 1024;
const closed = { additionalProperties: false } as const;
const URLText = Type.String({ pattern: "^[\\x21-\\x7e]{1,2048}$" });
const Offset = Type.Integer({ minimum: 0, maximum: MAX_DOCUMENT_BYTES });
const MediaType = Type.Union([
  Type.Literal("text/plain"),
  Type.Literal("text/markdown"),
  Type.Literal("text/html"),
  Type.Literal("application/xhtml+xml"),
]);
const Preview = Type.Object({ url: URLText }, closed);
const Content = { url: URLText, content_type: MediaType, text: Type.String() };
const Document = Type.Object(Content, closed);
const Redirect = Type.Object({ url: URLText, redirect_url: URLText }, closed);
export type FetchReply = Fetched | Static<typeof Redirect>;
const Page = Type.Object(
  {
    ...Content,
    trust: Type.Literal(UNTRUSTED_WEB),
    offset: Offset,
    next_offset: Type.Union([Offset, Type.Null()]),
    total_bytes: Offset,
  },
  closed,
);

export type Fetched = Static<typeof Document>;
export type WebPage = Static<typeof Page>;
export type MediaType = Static<typeof MediaType>;

export function parseFetchPreview(value: unknown, input: string): string {
  if (!Value.Check(Preview, value))
    throw new Error("Invalid Harmony fetch preview.");
  const expected = new URL(input);
  expected.hash = "";
  if (
    expected.protocol !== "https:" ||
    expected.username ||
    expected.password ||
    expected.port ||
    value.url !== expected.href
  ) {
    throw new Error("The fetch preview did not match the requested URL.");
  }
  return value.url;
}

export function parseFetchPage(
  value: unknown,
  url: string,
  offset: number,
  previous?: WebPage,
): WebPage {
  if (
    !Value.Check(Page, value) ||
    value.url !== url ||
    value.offset !== offset ||
    (previous &&
      (value.total_bytes !== previous.total_bytes ||
        value.content_type !== previous.content_type))
  ) {
    throw new Error("Invalid Harmony web fetch page.");
  }
  const end = offset + Buffer.byteLength(value.text, "utf8");
  const next = end < value.total_bytes ? end : null;
  if (
    end > value.total_bytes ||
    value.next_offset !== next ||
    (end === offset && next !== null)
  ) {
    throw new Error("Invalid Harmony web fetch page.");
  }
  return value;
}

export function parseFetched(value: unknown, url: string): Fetched {
  if (
    !Value.Check(Document, value) ||
    value.url !== url ||
    Buffer.byteLength(value.text, "utf8") > MAX_DOCUMENT_BYTES
  ) {
    throw new Error(
      "The fetched document did not match the approval or exceeded its size limit.",
    );
  }
  return value;
}

export function parseRedirect(
  value: unknown,
  from: string,
): Static<typeof Redirect> | undefined {
  if (!value || typeof value !== "object" || !("redirect_url" in value)) return;
  if (!Value.Check(Redirect, value) || value.url !== from)
    throw new Error("Invalid Harmony web redirect.");
  parseFetchPreview({ url: value.redirect_url }, value.redirect_url);
  return value;
}
