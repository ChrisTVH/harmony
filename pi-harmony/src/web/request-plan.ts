import { request, HarmonyError } from "../transport/request.ts";
import { parseFetchPreview } from "./fetch/schema.ts";
import { parseProviders } from "./search/schema.ts";

export interface FetchPlan {
  kind: "fetch";
  url: string;
}

export interface SearchPlan {
  kind: "search";
  query: string;
  providers: readonly string[];
}

export type WebPlan = FetchPlan | SearchPlan;

export function exactSearchQuery(query: string): string {
  const exact = query.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "");
  if (!exact || Buffer.byteLength(exact, "utf8") > 2000)
    throw new Error("Enter a query of 1–2000 UTF-8 bytes.");
  return exact;
}

export async function prepareFetch(
  url: string,
  id: string,
  cwd: string,
  signal?: AbortSignal,
  invoke: typeof request = request,
): Promise<FetchPlan> {
  const result = await invoke("webfetch.prepare", cwd, signal, {
    id,
    params: { url },
  });
  return { kind: "fetch", url: parseFetchPreview(result, url) };
}

export async function prepareSearch(
  query: string,
  id: string,
  cwd: string,
  signal?: AbortSignal,
  allowCodex = false,
  invoke: typeof request = request,
): Promise<SearchPlan> {
  const exact = exactSearchQuery(query);
  const state = parseProviders(
    await invoke("websearch.providers", cwd, signal),
  );
  const providers = state.providers
    .filter((p) => p.state === "available" && (allowCodex || p.id !== "codex"))
    .map((p) => p.id);
  if (!providers.length) {
    const code = state.providers.some((p) => p.state === "not_configured")
      ? "provider_not_available"
      : "search_disabled";
    throw new HarmonyError(
      id,
      code,
      "No Harmony web search provider is available.",
    );
  }
  return { kind: "search", query: exact, providers };
}
