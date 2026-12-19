import { notifyOperator } from "../../tui/host/operator.ts";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import { setTemporaryModel } from "./model-transition.ts";
import { Type } from "typebox";
import { Value } from "typebox/value";
import {
  physicalDestination,
  sameDestination,
  type Destination,
} from "../../interaction/delivery.ts";
import type { GenerationOptions } from "../definitions/generation-fields.ts";
import {
  generationRecovery,
  PrimaryGenerationError,
} from "./generation-recovery.ts";
export { PrimaryGenerationError };

const ChatRequest = Type.Object({
  model: Type.String(),
  messages: Type.Array(Type.Unknown()),
});
type Model = NonNullable<ExtensionContext["model"]>;
type Thinking = NonNullable<GenerationOptions["thinking"]>;

interface Run {
  manager: ExtensionContext["sessionManager"];
  sessionId: string;
  destination?: Destination;
  thinkingOverride: Thinking | undefined;
  settings: GenerationOptions;
  completed: number;
}

function samplingRequested(settings: GenerationOptions): boolean {
  return settings.temperature !== undefined || settings.top_p !== undefined;
}

function resolveModel(
  ctx: ExtensionContext,
  selection: string | undefined,
): Model | undefined {
  if (selection === undefined) return ctx.model;
  const slash = selection.indexOf("/");
  const model = ctx.modelRegistry.find(
    selection.slice(0, slash),
    selection.slice(slash + 1),
  );
  if (
    !model ||
    (ctx.scopedModels.length > 0 &&
      !ctx.scopedModels.some(
        ({ model: item }) =>
          item.provider === model.provider && item.id === model.id,
      ))
  ) {
    throw new PrimaryGenerationError(
      "The primary agent's requested model is not available in this Pi session.",
    );
  }
  return model;
}

interface GenerationControl {
  start(
    ctx: ExtensionContext,
    selected: boolean,
    settings: GenerationOptions | undefined,
  ): Promise<void>;
  refusal(ctx: ExtensionContext): string | undefined;
  finalStep(ctx: ExtensionContext): boolean;
  recoveryPending(ctx: ExtensionContext): boolean;
}

export function registerPrimaryGeneration(pi: ExtensionAPI): GenerationControl {
  let run: Run | undefined;
  const recovery = generationRecovery(pi);

  const owns = (ctx: ExtensionContext, current: Run): boolean =>
    ctx.sessionManager === current.manager &&
    ctx.sessionManager.getSessionId() === current.sessionId;

  async function finish(ctx: ExtensionContext): Promise<void> {
    const active = run;
    run = undefined;
    if (!active || !owns(ctx, active)) return;
    try {
      await recovery.restore(ctx);
    } catch {
      if (ctx.hasUI)
        notifyOperator(
          ctx.ui,
          "Harmony could not restore Pi's previous session selection. The next turn will try again.",
          "warning",
        );
    }
  }

  const refusal = (ctx: ExtensionContext): string | undefined => {
    const current = run;
    if (!current) return;
    if (
      !owns(ctx, current) ||
      (current.destination !== undefined &&
        !sameDestination(ctx.model, current.destination)) ||
      (current.thinkingOverride !== undefined &&
        pi.getThinkingLevel() !== current.thinkingOverride)
    ) {
      return "The model or thinking level changed during this agent run. Start a new turn.";
    }
    if (
      current.settings.max_steps !== undefined &&
      current.completed >= current.settings.max_steps
    ) {
      return "Harmony reached the primary agent's model step limit.";
    }
  };

  const finalStep = (ctx: ExtensionContext): boolean => {
    const current = run;
    return (
      !!current &&
      owns(ctx, current) &&
      current.settings.max_steps !== undefined &&
      current.completed === current.settings.max_steps - 1
    );
  };
  pi.on("tool_call", (_event, ctx) => {
    const current = run;
    if (
      current &&
      owns(ctx, current) &&
      current.settings.max_steps !== undefined &&
      current.completed >= current.settings.max_steps
    ) {
      return {
        block: true,
        reason: "The last Harmony model step is reserved for the final answer.",
      };
    }
  });
  pi.on("message_end", ({ message }, ctx) => {
    if (
      run &&
      owns(ctx, run) &&
      message.role === "assistant" &&
      message.stopReason !== "error" &&
      message.stopReason !== "aborted"
    )
      run.completed++;
  });
  pi.on("before_provider_request", ({ payload }, ctx) => {
    const current = run;
    if (!current) return;
    const refused = refusal(ctx);
    if (!refused && !samplingRequested(current.settings)) return;
    if (
      refused ||
      !current.destination ||
      !Value.Check(ChatRequest, payload) ||
      payload.model !== current.destination.id
    ) {
      ctx.abort();
      if (ctx.hasUI)
        notifyOperator(
          ctx.ui,
          refused ?? "Pi did not provide a compatible sampling request.",
          "warning",
        );
      return;
    }
    return {
      ...payload,
      ...(current.settings.temperature !== undefined
        ? { temperature: current.settings.temperature }
        : {}),
      ...(current.settings.top_p !== undefined
        ? { top_p: current.settings.top_p }
        : {}),
    };
  });
  pi.on("cache_warming_decision", (_event, ctx) => {
    try {
      if (run || recovery.needed(ctx)) return { action: "stop" };
    } catch {
      return { action: "stop" };
    }
  });
  pi.on("agent_settled", (_event, ctx) => finish(ctx));

  return {
    async start(ctx, selected, settings) {
      run = undefined;
      if (selected) await recovery.restore(ctx);
      else if (recovery.needed(ctx)) {
        throw new PrimaryGenerationError(
          "Select the original Harmony primary to recover this session.",
        );
      }
      if (!settings) return;
      const nativeModel = ctx.model;
      const nativeThinking = pi.getThinkingLevel();
      if (
        settings.model === undefined &&
        settings.thinking === undefined &&
        !samplingRequested(settings)
      ) {
        run = {
          manager: ctx.sessionManager,
          sessionId: ctx.sessionManager.getSessionId(),
          thinkingOverride: undefined,
          settings,
          completed: 0,
        };
        return;
      }
      const model = resolveModel(ctx, settings.model);
      const destination = physicalDestination(model);
      if (!model || !destination)
        throw new PrimaryGenerationError(
          "Primary generation settings require a verified physical Pi model.",
        );
      const thinking = settings.thinking;
      if (
        thinking !== undefined &&
        !getSupportedThinkingLevels(model).includes(thinking)
      ) {
        throw new PrimaryGenerationError(
          "The selected model does not support the requested thinking level.",
        );
      }
      if (
        samplingRequested(settings) &&
        (model.api !== "openai-completions" || model.reasoning)
      ) {
        throw new PrimaryGenerationError(
          "Explicit sampling is supported only on non-reasoning OpenAI Chat Completions models.",
        );
      }
      const modelOverride = !sameDestination(nativeModel, destination);
      // An explicit model with no native selection could not be restored on a later omission.
      if (modelOverride && !nativeModel)
        throw new PrimaryGenerationError(
          "Select a default Pi model before overriding it for an agent.",
        );
      run = {
        manager: ctx.sessionManager,
        sessionId: ctx.sessionManager.getSessionId(),
        destination,
        thinkingOverride: thinking,
        settings,
        completed: 0,
      };
      try {
        if (
          modelOverride ||
          (thinking !== undefined && thinking !== nativeThinking)
        ) {
          recovery.record(nativeModel, model, nativeThinking, thinking);
        }
        if (modelOverride && !(await setTemporaryModel(pi, ctx, model)))
          throw new PrimaryGenerationError(
            "Pi could not authenticate the requested model.",
          );
        if (thinking !== undefined && thinking !== pi.getThinkingLevel())
          pi.setThinkingLevel(thinking);
        if (refusal(ctx))
          throw new PrimaryGenerationError(
            "Pi could not apply the requested model and thinking level exactly.",
          );
      } catch (error) {
        await finish(ctx);
        if (error instanceof PrimaryGenerationError) throw error;
        throw new PrimaryGenerationError(
          "Pi could not select the requested model and thinking level.",
        );
      }
    },
    refusal,
    finalStep,
    recoveryPending: (ctx) => recovery.needed(ctx),
  };
}
