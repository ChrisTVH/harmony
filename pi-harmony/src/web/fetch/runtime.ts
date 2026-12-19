import type {
  AgentToolResult,
  ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import {
  approvedBatchPlan,
  captureMediatedWeb,
  checkMediatedWeb,
  isMediatedWeb,
  webBackendDirectory,
  webReviewPolicy,
  webReviewRecipient,
} from "../../codemode/effects/web/mediated-web.ts";
import { webScope } from "../shared/scope.ts";
import {
  approvalEnded,
  directReview,
  reviewPages,
} from "../../interaction/review.ts";
import { automaticReview } from "../../permissions/policy.ts";
import type { request } from "../../transport/request.ts";
import { prepareFetch } from "../request-plan.ts";
import { UNTRUSTED_WEB, webEvidence } from "../shared/evidence.ts";
import type { fetchDocument } from "./document.ts";
import { parseFetched, parseRedirect } from "./schema.ts";
import { formatFetched, type FetchFormat } from "./text.ts";

export async function executeWebFetch(
  id: string,
  {
    url,
    format = "markdown",
    timeout = 30,
  }: { url: string; format?: FetchFormat; timeout?: number },
  signal: AbortSignal | undefined,
  ctx: ExtensionToolContext,
  invoke: typeof request,
  fetch: typeof fetchDocument,
): Promise<AgentToolResult<unknown>> {
  const scoped = webScope(ctx, signal, "fetch");
  scoped();
  if (!ctx.hasUI)
    throw new Error("Web fetch requires interactive operator approval.");
  const tool = "harmony_webfetch";
  const cwd = webBackendDirectory(ctx, tool);
  const mediated = isMediatedWeb(ctx, tool);
  const review = mediated
    ? reviewPages
    : directReview("Web fetch review was interrupted. No request was sent.");
  const approved = approvedBatchPlan(ctx, tool, { kind: "fetch", url });
  const reviewSignal =
    signal && ctx.signal
      ? AbortSignal.any([signal, ctx.signal])
      : (signal ?? ctx.signal);
  const plan =
    approved ?? (await prepareFetch(url, id, cwd, reviewSignal, invoke));
  scoped();
  if (plan.kind !== "fetch") throw new Error("Invalid fetch approval.");
  let destination = plan.url;
  if (!approved) {
    const automatic = await automaticReview(
      { cwd, sessionManager: ctx.sessionManager },
      "web.fetch",
      [destination],
      reviewSignal,
    );
    scoped();
    if (
      !automatic &&
      !(await review(
        ctx,
        "Fetch this public URL?",
        destination + webReviewRecipient(ctx, tool),
        "Fetch this URL",
        reviewSignal,
        webReviewPolicy(ctx, tool, "web.fetch", destination),
      ))
    ) {
      throw approvalEnded(
        reviewSignal,
        ctx,
        "Web fetch was not approved: the operator cancelled the review. No request was sent. Do not fetch this URL through another tool.",
        "Web fetch review was interrupted. No request was sent.",
      );
    }
  }
  const seen = new Set([destination]);
  let remaining = timeout * 1000;
  let response: unknown;
  while (true) {
    scoped();
    checkMediatedWeb(ctx, tool);
    if (remaining <= 0)
      throw new Error("The web fetch exceeded its network deadline.");
    const hopBudget = AbortSignal.timeout(Math.ceil(remaining));
    const hopSignal = reviewSignal
      ? AbortSignal.any([hopBudget, reviewSignal])
      : hopBudget;
    const started = performance.now();
    response = await fetch(destination, cwd, hopSignal, {
      format,
      timeout: Math.ceil(remaining / 1000),
      reportRedirect: !mediated,
    });
    remaining -= performance.now() - started;
    hopSignal.throwIfAborted();
    scoped();
    const redirect = parseRedirect(response, destination);
    if (!redirect) break;
    if (mediated)
      throw new Error(
        "A mediated web fetch cannot change its reviewed destination.",
      );
    if (seen.has(redirect.redirect_url) || seen.size > 10) {
      throw new Error(
        "Web fetch stopped at a redirect loop or exceeded 10 redirects.",
      );
    }
    const next = await prepareFetch(
      redirect.redirect_url,
      id,
      cwd,
      reviewSignal,
      invoke,
    );
    scoped();
    if (
      !(await directReview(
        "The redirect review was interrupted. Its destination was not contacted.",
      )(
        ctx,
        "Follow this HTTPS redirect?",
        `From: ${destination}\nTo: ${next.url}`,
        "Fetch redirect target",
        reviewSignal,
        webReviewPolicy(ctx, tool, "web.fetch", next.url),
      ))
    ) {
      throw approvalEnded(
        reviewSignal,
        ctx,
        "The redirect was not approved: the operator cancelled the review. Its destination was not contacted. Do not retry through another tool.",
        "The redirect review was interrupted. Its destination was not contacted.",
      );
    }
    destination = next.url;
    seen.add(destination);
  }
  const result = parseFetched(response, destination);
  const { text, mode, truncated } = formatFetched(
    result.content_type,
    result.text,
    format,
    destination,
  );
  const evidence = webEvidence(destination, text, truncated);
  if (captureMediatedWeb(ctx, tool, destination, evidence.text)) {
    return {
      content: [
        {
          type: "text",
          text: "Reviewed web evidence delivered privately to the foreground script.",
        },
      ],
      details: {},
    };
  }
  return {
    content: [{ type: "text" as const, text: evidence.text }],
    details: {
      url: destination,
      content_type: result.content_type,
      mode,
      trust: UNTRUSTED_WEB,
      truncated: evidence.truncated,
    },
  };
}
