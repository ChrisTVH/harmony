import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isAbsolute } from "node:path";
import { withScriptScope } from "../../codemode/authority.ts";
import { pinBackend } from "../../codemode/native-backend.ts";
import { quotedField } from "../../interaction/quote.ts";
import { reviewChoice } from "../../interaction/review.ts";
import { HarmonyError, request } from "../../transport/request.ts";
import { readableText } from "../../web/fetch/text.ts";
import { parseFetchPage, parseRedirect } from "../../web/fetch/schema.ts";
import { prepareFetch, prepareSearch } from "../../web/request-plan.ts";
import { parseSearchResult } from "../../web/search/schema.ts";
import { visibleWebField } from "../../web/shared/evidence.ts";
import type { ReviewRead } from "./job.ts";
import {
  secondaryWebResource,
  type ApprovedWebInput,
  type SecondaryWebAction,
} from "./web-contract.ts";

const MAX_REVIEWS = 2;
const DIRECT_PROVIDERS = new Set([
  "exa",
  "firecrawl",
  "parallel",
  "tavily",
  "tinyfish",
]);
const MAX_TEXT_BYTES = 4096;
const ordinaryFailures: Record<SecondaryWebAction, ReadonlySet<string>> = {
  "web.fetch": new Set([
    "http_status",
    "fetch_failed",
    "fetch_timeout",
    "dns_failed",
  ]),
  "web.search": new Set([
    "providers_exhausted",
    "rate_limited",
    "quota_exhausted",
    "timeout",
    "transport_error",
  ]),
};
export function secondaryWebSearchEnabled(): boolean {
  const mode = process.env.HARMONY_WEBSEARCH_MODE;
  return mode !== undefined && (mode === "auto" || DIRECT_PROVIDERS.has(mode));
}
type Resource = {
  action: SecondaryWebAction;
  resource: string;
  provider?: string;
};
type Verify = (
  action: SecondaryWebAction,
  resource: string,
  signal: AbortSignal,
) => Promise<void>;

function bounded(text: string): { text: string; truncated: boolean } {
  const bytes = Buffer.from(text, "utf8");
  return bytes.length <= MAX_TEXT_BYTES
    ? { text, truncated: false }
    : {
        text: new TextDecoder().decode(bytes.subarray(0, MAX_TEXT_BYTES), {
          stream: true,
        }),
        truncated: true,
      };
}

export function scopedSecondaryWeb(
  urls: readonly string[],
  queries: readonly string[],
  invokeBackend = request,
  keepCodeInputs = false,
) {
  const binary = process.env.HARMONY_BIN;
  if (!binary || !isAbsolute(binary)) return;
  const currentBinary = pinBackend(binary);
  const resources = {
    "web.fetch": new Set(urls),
    "web.search": new Set(queries),
  };
  const reviewed = new Set<string>();
  const dispatched: Resource[] = [];
  const shared = new Map<string, string>();
  const settings = () =>
    JSON.stringify([
      process.env.HARMONY_WEBSEARCH_MODE,
      process.env.HARMONY_WEBSEARCH_ORDER,
      process.env.HARMONY_WEBSEARCH_ALLOW_TINYFISH_COST,
    ]);
  const searchSettings = settings();

  const assertCurrent = (
    action: SecondaryWebAction,
    resource: string,
    signal?: AbortSignal,
  ) => {
    signal?.throwIfAborted();
    if (
      !resources[action].has(resource) ||
      (action === "web.fetch" &&
        process.env.HARMONY_WEBFETCH_ENABLED !== "1") ||
      (action === "web.search" &&
        (!secondaryWebSearchEnabled() || settings() !== searchSettings))
    ) {
      throw new Error("The delegated Web resource is no longer assigned.");
    }
    currentBinary();
  };
  const check = async (
    action: SecondaryWebAction,
    resource: string,
    signal: AbortSignal,
    verify: Verify,
  ) => {
    assertCurrent(action, resource, signal);
    await verify(action, resource, signal);
    assertCurrent(action, resource, signal);
  };
  const broker =
    (
      ctx: ExtensionContext,
      action: SecondaryWebAction,
      resource: string,
    ): typeof request =>
    (op, cwd, signal, options) => {
      assertCurrent(action, resource, signal);
      return withScriptScope(ctx.sessionManager, "secondary-web", () =>
        invokeBackend(op, cwd, signal, options),
      );
    };

  return {
    hasDispatch: () => dispatched.length > 0,
    approvedForCode(): readonly ApprovedWebInput[] {
      return dispatched.flatMap(({ action, resource }) => {
        const key = JSON.stringify([action, resource]);
        if (!shared.has(key)) return [];
        return [
          Object.freeze({
            action,
            resource,
            async read(signal: AbortSignal) {
              assertCurrent(action, resource, signal);
              const text = shared.get(key);
              if (text === undefined)
                throw new Error("The approved Web evidence was discarded.");
              return text;
            },
          }),
        ];
      });
    },
    discardCodeInputs() {
      keepCodeInputs = false;
      shared.clear();
    },
    async verify(signal: AbortSignal, verify: Verify) {
      for (const { action, resource } of dispatched)
        await check(action, resource, signal, verify);
    },
    async verifyProviders(
      ctx: ExtensionContext,
      signal: AbortSignal,
      verify: Verify,
    ) {
      const searches = dispatched.filter((item) => item.provider !== undefined);
      const first = searches[0];
      if (!first) return;
      // Provider availability is global to this backend. Probe it once
      // per disclosure, not once per receipt or inner permission check.
      const available = await prepareSearch(
        first.resource,
        "secondary-web",
        "/",
        signal,
        false,
        broker(ctx, first.action, first.resource),
      );
      for (const { action, resource, provider } of searches) {
        if (!provider || !available.providers.includes(provider))
          throw new Error("The secondary search provider changed.");
        await check(action, resource, signal, verify);
      }
    },
    async execute(
      ctx: ExtensionContext,
      recipient: string,
      action: SecondaryWebAction,
      text: string,
      signal: AbortSignal,
      verify: Verify,
      pause: ReviewRead,
    ): Promise<object> {
      const resource = secondaryWebResource(action, text);
      if (!resource || !resources[action].has(resource))
        return { status: "web_not_assigned" };
      const key = JSON.stringify([action, resource]);
      const unavailable = () =>
        reviewed.has(key)
          ? { status: "web_already_requested" }
          : reviewed.size >= MAX_REVIEWS
            ? { status: "web_review_limit" }
            : undefined;
      const prior = unavailable();
      if (prior) return prior;
      const active = (signal: AbortSignal) =>
        check(action, resource, signal, verify);
      const invoke = broker(ctx, action, resource);
      await active(signal);
      // Reserve within the same synchronous step as the final budget check.
      const concurrent = unavailable();
      if (concurrent) return concurrent;
      reviewed.add(key);
      const plan = await (
        action === "web.fetch"
          ? prepareFetch(resource, "secondary-web", "/", signal, invoke)
          : prepareSearch(resource, "secondary-web", "/", signal, false, invoke)
      ).catch(async (error) => {
        if (
          action !== "web.search" ||
          !(error instanceof HarmonyError) ||
          !["provider_not_available", "search_disabled"].includes(error.code)
        )
          throw error;
        await active(signal);
        return undefined;
      });
      if (!plan) return { status: "web_provider_unavailable" };
      const providers =
        plan.kind === "search"
          ? plan.providers.filter((id) => DIRECT_PROVIDERS.has(id))
          : [];
      if (plan.kind === "search" && !providers.length)
        return { status: "web_provider_unavailable" };
      if (
        plan.kind === "fetch" ? plan.url !== resource : plan.query !== resource
      )
        throw new Error("Web plan changed its scope.");
      await active(signal);
      const accepted = await pause((operator) =>
        reviewChoice(
          ctx,
          "Send this secondary's request outside Pi?",
          [
            "Secondary and result recipient: " + quotedField(recipient),
            plan.kind === "fetch"
              ? "Exact public HTTPS URL: " + quotedField(resource)
              : "Exact query: " + quotedField(resource),
            plan.kind === "fetch"
              ? "No redirects will be followed."
              : "Possible direct providers: " +
                providers.join(", ") +
                ". No account-backed Codex fallback.",
          ].join("\n"),
          "Send this exact web request",
          operator,
          active,
        ),
      );
      await active(signal);
      if (accepted !== "once") return { status: "web_not_approved" };
      const receipt: Resource = { action, resource };
      const dispatch = async (
        operation: string,
        options: Parameters<typeof request>[3],
      ) => {
        dispatched.push(receipt);
        try {
          return await invoke(operation, "/", signal, options);
        } catch (error) {
          await active(signal);
          if (
            error instanceof HarmonyError &&
            ordinaryFailures[action].has(error.code)
          )
            return undefined;
          throw error;
        }
      };
      if (plan.kind === "fetch") {
        const reply = await dispatch("webfetch.get", {
          params: {
            url: resource,
            format: "text",
            complete: true,
            report_redirect: true,
            timeout: 8,
          },
          timeoutMs: 10_000,
        });
        await active(signal);
        if (reply === undefined) return { status: "web_fetch_unavailable" };
        if (parseRedirect(reply, resource))
          return { status: "web_redirect_not_followed" };
        const page = parseFetchPage(reply, resource, 0);
        const plain = readableText(page.content_type, page.text);
        const result = bounded(
          plain.text
            .split("\n")
            .map((line) => visibleWebField(line) ?? "")
            .join("\n"),
        );
        if (keepCodeInputs) shared.set(key, result.text);
        return {
          kind: "untrusted_web_fetch",
          url: resource,
          text: result.text,
          truncated:
            result.truncated ||
            plain.truncated === true ||
            page.next_offset !== null,
        };
      }
      const refreshed = await prepareSearch(
        resource,
        "secondary-web",
        "/",
        signal,
        false,
        invoke,
      );
      if (
        JSON.stringify(
          refreshed.providers.filter((id) => DIRECT_PROVIDERS.has(id)),
        ) !== JSON.stringify(providers)
      ) {
        throw new Error("The reviewed Web search providers changed.");
      }
      await active(signal);
      const reply = await dispatch("websearch.query", {
        params: { query: resource, reviewed_providers: providers },
        timeoutMs: 14_000,
      });
      await active(signal);
      if (reply === undefined) return { status: "web_search_unavailable" };
      const result = parseSearchResult(reply, providers);
      receipt.provider = result.provider;
      // Keep links as inert evidence. Following any URL would require its
      // own independently assigned Fetch resource and review.
      const body = result.results
        .map((hit) =>
          [hit.url, visibleWebField(hit.title), visibleWebField(hit.snippet)]
            .filter(Boolean)
            .join("\n"),
        )
        .join("\n\n");
      const evidence = bounded(body);
      if (keepCodeInputs) shared.set(key, evidence.text);
      return {
        kind: "untrusted_web_search",
        provider: result.provider,
        ...evidence,
      };
    },
  };
}
