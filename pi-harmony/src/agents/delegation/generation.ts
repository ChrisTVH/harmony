import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import {
  physicalDestination,
  sameDestination,
} from "../../interaction/delivery.ts";
import { quotedField } from "../../interaction/quote.ts";
import type { GenerationOptions } from "../definitions/generation-fields.ts";
import {
  isSecondaryModelId,
  sameSecondaryEndpoint,
  type Endpoint,
  type SecondaryRoute,
} from "./config.ts";

export const SECONDARY_STEP_LIMIT = 6;
const Effort = /^[a-z][a-z0-9_-]{0,31}$/u;
const Compatibility = Type.Object({
  maxTokensField: Type.Optional(
    Type.Union([
      Type.Literal("max_tokens"),
      Type.Literal("max_completion_tokens"),
    ]),
  ),
  thinkingFormat: Type.Optional(Type.String()),
  supportsReasoningEffort: Type.Optional(Type.Boolean()),
  requiresReasoningContentOnAssistantMessages: Type.Optional(Type.Boolean()),
  requiresThinkingAsText: Type.Optional(Type.Boolean()),
  requiresNonNullAssistantContent: Type.Optional(Type.Boolean()),
  requiresToolResultName: Type.Optional(Type.Boolean()),
  requiresToolsWithToolHistory: Type.Optional(Type.Boolean()),
  requiresAssistantAfterToolResult: Type.Optional(Type.Boolean()),
});

export interface SecondaryControls {
  maxSteps: number;
  temperature?: number;
  topP?: number;
  reasoningEffort?: string;
  tokenField?: "max_tokens" | "max_completion_tokens";
  explicitModel?: string;
  thinking?: ThinkingLevel;
  modelProvider?: string;
}

export interface SecondaryRun {
  launcher: SecondaryRoute;
  endpoint: Endpoint;
  controls: SecondaryControls;
}

type Registry = Pick<ExtensionContext["modelRegistry"], "find" | "getAll">;
type Model = NonNullable<ReturnType<Registry["find"]>>;

function hasRoutingRestrictions(value: unknown): boolean {
  return (
    value !== undefined &&
    (typeof value !== "object" ||
      value === null ||
      Array.isArray(value) ||
      Object.keys(value).length > 0)
  );
}

function assertDirectRouting(model: Model): void {
  if (model.api !== "openai-completions") return;
  // Matching a gateway's URL and model does not enforce its upstream provider restrictions.
  const compat: unknown = model.compat;
  if (typeof compat !== "object" || compat === null) return;
  if (
    ("openRouterRouting" in compat &&
      hasRoutingRestrictions(compat.openRouterRouting)) ||
    ("vercelGatewayRouting" in compat &&
      hasRoutingRestrictions(compat.vercelGatewayRouting))
  ) {
    throw new Error(
      "Secondary gateway routing restrictions cannot be enforced. Use a dedicated direct endpoint.",
    );
  }
}

function matchesRoute(model: Model, endpoint: SecondaryRoute): boolean {
  if (model.api !== "openai-completions" || !isSecondaryModelId(model.id))
    return false;
  try {
    const url = new URL(model.baseUrl);
    if (url.username || url.password || url.search || url.hash) return false;
    url.pathname = url.pathname.replace(/\/+$/u, "") + "/chat/completions";
    return url.href === endpoint.url;
  } catch {
    return false;
  }
}

/** Attest a visual recipient using local registry metadata only. No probe or delivery. */
export function pinSecondaryPngRecipient(
  registry: Pick<Registry, "getAll">,
  endpoint: Endpoint,
  currentEndpoint: () => Endpoint,
): Readonly<{ label: string; verify(signal: AbortSignal): void }> | undefined {
  const pinned = Object.freeze({ ...endpoint });
  const candidate = () => {
    const matches = registry
      .getAll()
      .filter(
        (model) => model.id === pinned.model && matchesRoute(model, pinned),
      );
    if (matches.length !== 1 || !matches[0]?.input.includes("image"))
      return undefined;
    assertDirectRouting(matches[0]);
    return matches[0];
  };
  const selected = candidate();
  if (!selected || !sameSecondaryEndpoint(pinned, currentEndpoint()))
    return undefined;
  const provider = selected.provider;
  return Object.freeze({
    label: pinned.url + " · " + pinned.model,
    verify(signal: AbortSignal) {
      signal.throwIfAborted();
      if (
        !sameSecondaryEndpoint(pinned, currentEndpoint()) ||
        candidate()?.provider !== provider
      ) {
        throw new Error("The secondary image destination changed.");
      }
      signal.throwIfAborted();
    },
  });
}

export function secondaryStepBudget(value = SECONDARY_STEP_LIMIT): number {
  if (!Number.isInteger(value) || value < 1 || value > SECONDARY_STEP_LIMIT) {
    throw new Error(
      "The secondary step limit must be between one and six model calls.",
    );
  }
  return value;
}

type ThinkingLevel = ReturnType<ExtensionAPI["getThinkingLevel"]>;

export interface SecondaryInheritance {
  model: ExtensionContext["model"];
  thinking: ThinkingLevel;
}

export function secondaryRun(
  endpoint: SecondaryRoute,
  settings: GenerationOptions | undefined,
  registry: Registry,
  inheritance?: SecondaryInheritance,
): SecondaryRun {
  const controls: SecondaryControls = {
    maxSteps: secondaryStepBudget(settings?.max_steps),
  };
  const requested = settings?.model;
  const sampling =
    settings?.temperature !== undefined || settings?.top_p !== undefined;
  const launcherMatches =
    requested === undefined && inheritance === undefined
      ? registry
          .getAll()
          .filter(
            (candidate) =>
              candidate.id === endpoint.model &&
              matchesRoute(candidate, endpoint),
          )
      : [];
  if (requested === undefined)
    for (const model of launcherMatches) assertDirectRouting(model);
  if (
    requested === undefined &&
    !inheritance &&
    !sampling &&
    settings?.thinking === undefined &&
    endpoint.model
  ) {
    return {
      launcher: endpoint,
      endpoint: { ...endpoint, model: endpoint.model },
      controls,
    };
  }

  let model: Model | undefined;
  if (requested !== undefined) {
    const split = requested.indexOf("/");
    model = registry.find(
      requested.slice(0, split),
      requested.slice(split + 1),
    );
  } else if (inheritance) {
    const active = physicalDestination(inheritance.model);
    const registered = active && registry.find(active.provider, active.id);
    if (!active || !registered || !sameDestination(registered, active)) {
      throw new Error(
        "Secondary model inheritance requires the exact active primary model in Pi's registry.",
      );
    }
    if (matchesRoute(registered, endpoint)) model = registered;
    else {
      const compatible = registry
        .getAll()
        .filter(
          (candidate) =>
            candidate.id === active.id && matchesRoute(candidate, endpoint),
        );
      if (compatible.length === 1) model = compatible[0];
    }
    if (!model)
      throw new Error(
        "Register exactly one Chat Completions entry for the active model on the dedicated secondary endpoint, or set model in the secondary definition.",
      );
  } else {
    if (launcherMatches.length === 1) model = launcherMatches[0];
  }
  if (!model || !matchesRoute(model, endpoint)) {
    throw new Error(
      "The secondary settings require a matching Chat Completions model in Pi's registry for the dedicated endpoint.",
    );
  }
  assertDirectRouting(model);
  const compat = model.compat ?? {};
  if (
    !Value.Check(Compatibility, compat) ||
    compat.requiresReasoningContentOnAssistantMessages ||
    compat.requiresThinkingAsText ||
    compat.requiresNonNullAssistantContent ||
    compat.requiresToolResultName ||
    compat.requiresToolsWithToolHistory ||
    compat.requiresAssistantAfterToolResult
  ) {
    throw new Error(
      "This model requires provider-specific message handling not supported by the secondary transport.",
    );
  }
  const official = new URL(endpoint.url).hostname === "api.openai.com";
  const tokenField =
    compat.maxTokensField ?? (official ? "max_completion_tokens" : undefined);
  if (tokenField !== undefined) controls.tokenField = tokenField;
  if (requested !== undefined) controls.explicitModel = requested;
  if (inheritance) controls.modelProvider = model.provider;
  if (sampling) {
    if (model.reasoning)
      throw new Error(
        "Explicit secondary sampling requires a non-reasoning Chat Completions model.",
      );
    if (settings?.temperature !== undefined)
      controls.temperature = settings.temperature;
    if (settings?.top_p !== undefined) controls.topP = settings.top_p;
  }
  const thinking = settings?.thinking ?? inheritance?.thinking;
  if (thinking !== undefined) {
    if (inheritance) controls.thinking = thinking;
    if (!getSupportedThinkingLevels(model).includes(thinking))
      throw new Error(
        "The secondary model does not support the requested thinking level.",
      );
    if (model.reasoning) {
      const flat =
        (compat.thinkingFormat === "openai" &&
          compat.supportsReasoningEffort === true) ||
        (official &&
          (compat.thinkingFormat === undefined ||
            compat.thinkingFormat === "openai") &&
          compat.supportsReasoningEffort !== false);
      if (!flat)
        throw new Error(
          "The secondary transport requires explicit support for flat reasoning_effort.",
        );
      const mapped = model.thinkingLevelMap?.[thinking];
      const effort =
        mapped === undefined && thinking !== "off" ? thinking : mapped;
      if (typeof effort !== "string" || !Effort.test(effort)) {
        throw new Error(
          "The secondary model does not map this thinking level to a supported wire value.",
        );
      }
      controls.reasoningEffort = effort;
    }
  }
  return {
    launcher: endpoint,
    endpoint: { ...endpoint, model: model.id },
    controls,
  };
}

export function secondaryThinkingLabel(
  controls: SecondaryControls,
  inherited: boolean,
): string {
  if (controls.thinking === undefined) return "provider default";
  return (
    quotedField(controls.thinking) +
    (inherited ? " (inherited)" : " (declared)") +
    (controls.reasoningEffort
      ? " (wire value " + quotedField(controls.reasoningEffort) + ")"
      : "")
  );
}

export function sameSecondaryRun(a: SecondaryRun, b: SecondaryRun): boolean {
  return (
    sameSecondaryEndpoint(a.launcher, b.launcher) &&
    sameSecondaryEndpoint(a.endpoint, b.endpoint) &&
    a.controls.maxSteps === b.controls.maxSteps &&
    a.controls.temperature === b.controls.temperature &&
    a.controls.topP === b.controls.topP &&
    a.controls.reasoningEffort === b.controls.reasoningEffort &&
    a.controls.tokenField === b.controls.tokenField &&
    a.controls.explicitModel === b.controls.explicitModel &&
    a.controls.thinking === b.controls.thinking &&
    a.controls.modelProvider === b.controls.modelProvider
  );
}
