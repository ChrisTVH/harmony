import { isAbsolute } from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";
import type {
  ExtensionAPI,
  ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import type { ReviewAuthority } from "../../../interaction/review.ts";
import {
  automaticReview,
  checkPolicy,
  policyDecision,
} from "../../../permissions/policy.ts";
import { permissive } from "../../../preferences/operator.ts";
import {
  recipientLabel,
  restrictedDelivery,
  type Destination,
} from "../../../interaction/delivery.ts";
import { WEB_CONTEXT_NOTE } from "../../../web/shared/provenance.ts";
import { withScriptScope } from "../../authority.ts";
import { CODE_TOOL } from "../../policy.ts";
import { pinBackend } from "../../native-backend.ts";
import { stopTurn } from "../../../interaction/lifecycle.ts";
import {
  prepareFetch,
  prepareSearch,
  type WebPlan,
} from "../../../web/request-plan.ts";
import { reviewWebBatch } from "./web-batch-review.ts";

export const WebInput = Type.Union([
  Type.Object(
    {
      kind: Type.Literal("fetch"),
      url: Type.String({ minLength: 1, maxLength: 2048 }),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      kind: Type.Literal("search"),
      query: Type.String({ minLength: 1, maxLength: 2000 }),
    },
    { additionalProperties: false },
  ),
]);
export type WebInput = Static<typeof WebInput>;
export const WebRequest = Type.Union([
  WebInput,
  Type.Array(WebInput, { minItems: 1, maxItems: 3 }),
]);
export type WebRequest = Static<typeof WebRequest>;
export type WebItem =
  { state: "skipped" } | { state: "completed"; text: string };
type WebName = "harmony_webfetch" | "harmony_websearch";
type Action = "web.fetch" | "web.search";
interface Evidence {
  action: Action;
  resource: string;
  text: string;
}
interface Call {
  owner: object;
  parent: string;
  name: WebName;
  check: () => void;
  model: Destination;
  evidence?: Evidence;
  approved?: { input: WebInput; plan: WebPlan };
}
const pending = new AsyncLocalStorage<Call>();
const generations = new WeakMap<object, object>();
const marker = "harmony_codemode_web_delivery";
const withheld =
  "[Harmony: mediated web output is not retained in Pi history.]";

export const mediatedWebDelivery = restrictedDelivery(
  marker,
  withheld,
  (msg) => msg.role === "toolResult" && msg.toolName === CODE_TOOL,
);

export function mediatedWebEnabled(): boolean {
  return process.env.HARMONY_CODEMODE_WEB === "1";
}

export function allowsMediatedWeb(
  owner: object,
  parent: string | undefined,
  name: string,
): boolean {
  const call = pending.getStore();
  if (
    !call ||
    call.owner !== owner ||
    call.parent !== parent ||
    call.name !== name
  )
    return false;
  call.check();
  return true;
}

function activeCall(
  ctx: ExtensionToolContext,
  name: WebName,
): Call | undefined {
  const call = pending.getStore();
  if (!call) return;
  if (call.owner !== ctx.sessionManager || call.name !== name)
    throw new Error("Unexpected mediated web operation.");
  call.check();
  return call;
}

export function isMediatedWeb(
  ctx: ExtensionToolContext,
  name: WebName,
): boolean {
  return activeCall(ctx, name) !== undefined;
}

export function webBackendDirectory(
  ctx: ExtensionToolContext,
  name: WebName,
): string {
  return isMediatedWeb(ctx, name) ? "/" : ctx.cwd;
}

export function webReviewPolicy(
  ctx: ExtensionToolContext,
  name: WebName,
  action: Action,
  resource: string,
): ReviewAuthority {
  const call = activeCall(ctx, name);
  if (!call) return { action, resources: [resource] };
  return async (signal) => {
    call.check();
    const effect = await checkPolicy({ cwd: "/" }, action, [resource], signal);
    call.check();
    if (effect === "deny")
      throw new Error("The local policy does not permit this web operation.");
  };
}

export function approvedBatchPlan(
  ctx: ExtensionToolContext,
  name: WebName,
  input: WebInput,
): WebPlan | undefined {
  const approved = activeCall(ctx, name)?.approved;
  if (!approved) return;
  const expected = approved.input;
  if (
    input.kind === "fetch"
      ? expected.kind !== "fetch" || input.url !== expected.url
      : expected.kind !== "search" || input.query !== expected.query
  ) {
    throw new Error("The web operation does not match its batch approval.");
  }
  return approved.plan;
}

export function webReviewRecipient(
  ctx: ExtensionToolContext,
  name: WebName,
): string {
  const call = activeCall(ctx, name);
  return call
    ? "\nOne-time result recipient: " + recipientLabel(call.model)
    : "";
}

export function checkMediatedWeb(
  ctx: ExtensionToolContext,
  name: WebName,
): void {
  activeCall(ctx, name);
}

export function captureMediatedWeb(
  ctx: ExtensionToolContext,
  name: WebName,
  resource: string,
  text: string,
): boolean {
  const call = activeCall(ctx, name);
  if (!call) return false;
  if (call.evidence)
    throw new Error("The mediated web operation already finished.");
  const action = name === "harmony_webfetch" ? "web.fetch" : "web.search";
  if (call.approved) {
    const expected = planScope(call.approved.plan);
    if (action !== expected.action || resource !== expected.resource) {
      throw new Error("The web result does not match its batch approval.");
    }
  }
  call.evidence = { action, resource, text };
  return true;
}

const toolName = (kind: WebInput["kind"]): WebName =>
  kind === "fetch" ? "harmony_webfetch" : "harmony_websearch";
const planScope = (plan: WebPlan): Pick<Evidence, "action" | "resource"> =>
  plan.kind === "fetch"
    ? { action: "web.fetch", resource: plan.url }
    : { action: "web.search", resource: plan.query };

interface ReviewedWeb {
  output: string | readonly WebItem[];
  authorize(): Promise<void>;
}

export async function runMediatedWeb(
  ctx: ExtensionToolContext,
  parent: string,
  model: Destination,
  input: WebRequest,
  signal: AbortSignal,
  verify: (name: WebName) => void,
): Promise<ReviewedWeb> {
  const binary = process.env.HARMONY_BIN;
  if (!binary || !isAbsolute(binary))
    throw new Error("Mediated web access requires an absolute HARMONY_BIN.");
  const checkBinary = pinBackend(binary);
  const owner = ctx.sessionManager;
  const generation = generations.get(owner);
  const check = (name?: WebName): void => {
    signal.throwIfAborted();
    if (ctx.sessionManager !== owner || generations.get(owner) !== generation) {
      throw new Error("The original web request scope was invalidated.");
    }
    if (
      !mediatedWebEnabled() ||
      (name === "harmony_webfetch" &&
        process.env.HARMONY_WEBFETCH_ENABLED !== "1")
    ) {
      throw new Error("Mediated Code Mode web access is disabled.");
    }
    checkBinary();
    if (name) verify(name);
  };
  const scoped = <T>(run: () => T): T => withScriptScope(owner, parent, run);
  const authorizeResource = async (
    name: WebName,
    evidence: Pick<Evidence, "action" | "resource">,
  ): Promise<void> => {
    check(name);
    const effect = await scoped(() =>
      checkPolicy({ cwd: "/" }, evidence.action, [evidence.resource], signal),
    );
    check(name);
    if (effect === "deny") throw new Error("Web access was revoked or denied.");
  };
  async function dispatch(item: WebInput, plan?: WebPlan): Promise<Evidence> {
    const name = toolName(item.kind);
    check(name);
    const args =
      item.kind === "fetch" ? { url: item.url } : { query: item.query };
    const call: Call = {
      owner,
      parent,
      name,
      check: () => check(name),
      model,
      ...(plan ? { approved: { input: item, plan } } : {}),
    };
    const result = await pending.run(call, () =>
      scoped(() => ctx.executeTool(name, args, { signal })),
    );
    check(name);
    const evidence = call.evidence;
    if (result.isError || !evidence)
      throw new Error(
        "The mediated web operation did not complete. Do not retry it automatically.",
      );
    return evidence;
  }
  if (!Array.isArray(input)) {
    const evidence = await dispatch(input);
    return {
      output: evidence.text,
      authorize: () => authorizeResource(toolName(input.kind), evidence),
    };
  }

  const items = await scoped(async () => {
    const prepared: { input: WebInput; plan: WebPlan; automatic: boolean }[] =
      [];
    const unique = new Set<string>();
    for (const item of input) {
      const name = toolName(item.kind);
      check(name);
      const plan =
        item.kind === "fetch"
          ? await prepareFetch(item.url, parent, "/", signal)
          : await prepareSearch(item.query, parent, "/", signal);
      const scope = planScope(plan);
      check(name);
      const rules = process.env.HARMONY_PERMISSION_RULES;
      const webContext = { cwd: "/", sessionManager: owner };
      const wasPermissive = permissive(webContext, "web");
      // One decision serves initial eligibility and optional review reuse.
      // No policy result crosses the review, dispatch or delivery boundary.
      const decision =
        rules === undefined
          ? ({ effect: "ask", fresh_review: false } as const)
          : await policyDecision(
              webContext,
              scope.action,
              [scope.resource],
              signal,
            );
      check(name);
      if (decision.effect === "deny")
        throw new Error("Web access was revoked or denied.");
      const automatic =
        wasPermissive &&
        permissive(webContext, "web") &&
        process.env.HARMONY_PERMISSION_RULES === rules &&
        decision.fresh_review === false;
      const key = JSON.stringify(scope);
      if (unique.has(key))
        throw new Error(
          "A web batch cannot include duplicate normalized requests.",
        );
      unique.add(key);
      prepared.push({ input: item, plan, automatic });
    }
    return prepared;
  });
  const auto = items.every((item) => item.automatic);
  const choices = auto
    ? items.map(() => true)
    : await reviewWebBatch(
        ctx,
        model,
        items.map((item) => item.plan),
        signal,
        () => {
          for (const item of items) check(toolName(item.input.kind));
        },
      );
  if (!choices) {
    stopTurn(ctx);
    throw new Error("The web batch was cancelled. No requests were sent.");
  }
  if (choices.length !== items.length)
    throw new Error("Invalid web batch approval.");
  const approved = items.filter((_, index) => choices[index]);
  const authorize = async (): Promise<void> => {
    check();
    for (const item of approved)
      await authorizeResource(toolName(item.input.kind), planScope(item.plan));
  };
  await authorize();
  const output: WebItem[] = [];
  for (const [index, item] of items.entries()) {
    if (!choices[index]) output.push({ state: "skipped" });
    else {
      try {
        const scope = planScope(item.plan);
        const name = toolName(item.input.kind);
        if (auto) {
          check(name);
          if (
            !(await scoped(() =>
              automaticReview(
                { cwd: "/", sessionManager: owner },
                scope.action,
                [scope.resource],
                signal,
              ),
            ))
          ) {
            throw new Error("The request now needs operator approval.");
          }
          check(name);
        } else await authorizeResource(name, scope);
        const evidence = await dispatch(item.input, item.plan);
        output.push({ state: "completed", text: evidence.text });
      } catch {
        signal.throwIfAborted();
        throw new Error(
          `Web batch stopped at item ${index + 1}; later requests were not sent. Do not retry automatically.`,
        );
      }
    }
  }
  return { output, authorize };
}

export function webProjection(text: string): string {
  return WEB_CONTEXT_NOTE + "\n\n" + text;
}

export function registerMediatedWebDelivery(pi: ExtensionAPI): void {
  const clear = (ctx: Pick<ExtensionToolContext, "sessionManager">): void => {
    generations.set(ctx.sessionManager, {});
    mediatedWebDelivery.clear(ctx);
  };
  pi.on("context", async (event, ctx) => {
    const messages = await mediatedWebDelivery.projectChecked(
      event.messages,
      ctx,
    );
    if (messages) return { messages };
  });
  pi.on("cache_warming_decision", (_event, ctx) => {
    if (mediatedWebDelivery.used(ctx)) return { action: "stop" };
  });
  pi.on("agent_end", (_event, ctx) => {
    clear(ctx);
  });
  pi.on("session_tree", (_event, ctx) => {
    clear(ctx);
  });
  pi.on("model_select", (_event, ctx) => {
    clear(ctx);
  });
  pi.on("session_shutdown", (_event, ctx) => {
    clear(ctx);
  });
}
