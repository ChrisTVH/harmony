import { Type } from "typebox";
import { exactSearchQuery } from "../../web/request-plan.ts";

export const SECONDARY_FETCH_TOOL = "harmony_webfetch";
export const SECONDARY_SEARCH_TOOL = "harmony_websearch";
export const SecondaryFetchParameters = Type.Object(
  {
    url: Type.String({ minLength: 1, maxLength: 2048 }),
  },
  { additionalProperties: false },
);
export const SecondarySearchParameters = Type.Object(
  {
    query: Type.String({ minLength: 1, maxLength: 2000 }),
  },
  { additionalProperties: false },
);
export type SecondaryWebAction = "web.fetch" | "web.search";
export const SECONDARY_WEB_EVIDENCE_TOOL = "harmony_read_web_evidence";
export const SecondaryWebEvidenceParameters = Type.Object(
  {
    action: Type.Union([Type.Literal("web.fetch"), Type.Literal("web.search")]),
    resource: Type.String({ minLength: 1, maxLength: 2048 }),
  },
  { additionalProperties: false },
);
export interface ApprovedWebInput {
  readonly action: SecondaryWebAction;
  readonly resource: string;
  read(signal: AbortSignal): Promise<string>;
}

const unsafe = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

export function secondaryWebResource(
  action: SecondaryWebAction,
  text: string,
): string | undefined {
  if (unsafe.test(text)) return;
  try {
    if (action === "web.search") return exactSearchQuery(text);
    if (
      !text.startsWith("https://") ||
      Buffer.byteLength(text) > 2048 ||
      /[\s\\]/u.test(text)
    )
      return;
    const url = new URL(text);
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.port ||
      url.hash ||
      url.href.length > 2048
    )
      return;
    return url.href;
  } catch {
    return;
  }
}
