import { homedir } from "node:os";
import { isAbsolute } from "node:path";
import type {
  ExtensionAPI,
  ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { Value } from "typebox/value";
import {
  restrictedDelivery,
  type Destination,
} from "../../../interaction/delivery.ts";
import { quotedField } from "../../../interaction/quote.ts";
import { reviewPages } from "../../../interaction/review.ts";
import type { SecondaryInheritance } from "../../../agents/delegation/generation.ts";
import { secondarySelection } from "../../../agents/delegation/config.ts";
import { withScriptScope } from "../../authority.ts";
import { verifyNativeBinary } from "../../native-backend.ts";
import { CODE_TOOL } from "../../policy.ts";
import {
  composeSecondary,
  SecondaryBudgetError,
  SecondaryRequest,
  type SecondaryStep,
} from "./secondary-composition.ts";
import { reuseSecondary } from "./secondary-worker.ts";
import {
  prepareSecondaryStep,
  type PreparedSecondaryStep,
} from "./secondary-step.ts";

export const DELEGATE_TOOL = "harmony_delegate";

const generations = new WeakMap<object, object>();
const inFlight = new WeakMap<object, AbortController>();
const delivery = restrictedDelivery(
  "harmony_codemode_secondary",
  "[Harmony: Code Mode secondary output was not retained.]",
  (message) => message.role === "toolResult" && message.toolName === CODE_TOOL,
);

export function mediatedSecondaryEnabled(): boolean {
  return (
    process.env.HARMONY_CODEMODE_DELEGATE === "1" &&
    process.env.HARMONY_SECONDARY_ENABLED === "1"
  );
}

export function registerMediatedSecondary(pi: ExtensionAPI): void {
  const clear = (ctx: Pick<ExtensionToolContext, "sessionManager">): void => {
    const owner = ctx.sessionManager;
    generations.set(owner, {});
    inFlight.get(owner)?.abort();
    inFlight.delete(owner);
    delivery.clear(ctx);
  };
  pi.on("context", async (event, ctx) => {
    const messages = await delivery.projectChecked(event.messages, ctx);
    if (messages) return { messages };
  });
  pi.on("cache_warming_decision", (_event, ctx) => {
    if (delivery.used(ctx)) return { action: "stop" };
  });
  pi.on("session_tree", (_event, ctx) => {
    clear(ctx);
  });
  pi.on("model_select", (_event, ctx) => {
    clear(ctx);
  });
  pi.on("agent_end", (_event, ctx) => {
    clear(ctx);
  });
  pi.on("session_shutdown", (_event, ctx) => {
    clear(ctx);
  });
}

export async function runMediatedSecondary(
  ctx: ExtensionToolContext,
  id: string,
  primary: Destination,
  input: SecondaryRequest,
  signal: AbortSignal,
  thinking: SecondaryInheritance["thinking"],
  verify: () => void,
): Promise<ReturnType<typeof delivery.stageChecked>> {
  if (
    !mediatedSecondaryEnabled() ||
    !ctx.hasUI ||
    !Value.Check(SecondaryRequest, input)
  ) {
    throw new Error(
      "Code Mode delegation requires opt-in and an interactive operator.",
    );
  }
  const profiles = process.env.HARMONY_SECONDARY_PROFILES;
  const selection = secondarySelection(profiles);
  const binary = process.env.HARMONY_BIN;
  if (!selection || !binary || !isAbsolute(binary))
    throw new Error(
      "A trusted secondary profile and native backend are required.",
    );
  const pin = verifyNativeBinary(binary);
  const owner = ctx.sessionManager;
  const generation = generations.get(owner);
  const home = homedir();
  const generationDefaults: SecondaryInheritance = {
    model: ctx.model,
    thinking,
  };
  const scoped = <T>(call: () => T): T => withScriptScope(owner, id, call);
  const check = (): void => {
    signal.throwIfAborted();
    verify();
    pin();
    if (
      !mediatedSecondaryEnabled() ||
      ctx.sessionManager !== owner ||
      generations.get(owner) !== generation ||
      process.env.HARMONY_SECONDARY_PROFILES !== profiles ||
      homedir() !== home
    ) {
      throw new Error("The approved delegation scope changed.");
    }
  };
  check();

  if (inFlight.has(owner))
    throw new Error("A Code Mode secondary request is already running.");
  const controller = new AbortController();
  inFlight.set(owner, controller);
  const live = AbortSignal.any([signal, controller.signal]);
  const prepare = (
    step: SecondaryStep,
    maxCalls?: number,
  ): Promise<PreparedSecondaryStep> =>
    prepareSecondaryStep({
      ctx,
      primary,
      generationDefaults,
      input: step,
      selection,
      home,
      signal: live,
      check,
      scoped,
      maxCalls,
    });
  const approve = async (
    title: string,
    lines: string[],
    authorize: (active: AbortSignal) => Promise<void>,
  ): Promise<void> => {
    if (
      !(await reviewPages(
        ctx,
        title,
        lines.join("\n"),
        "Send this approved task",
        live,
        authorize,
      ))
    ) {
      throw new Error(
        "The reviewed task was cancelled. No further requests were sent.",
      );
    }
  };
  const execute = async (
    stage: PreparedSecondaryStep,
    task: string,
    authorize: (active: AbortSignal) => Promise<void>,
    admit?: (bytes: number) => void,
    local?: AbortSignal,
  ): Promise<string> => {
    const active = AbortSignal.any([
      live,
      ...(local ? [local] : []),
      AbortSignal.timeout(25_000),
    ]);
    let rejectedBudget: SecondaryBudgetError | undefined;
    const charge =
      admit &&
      ((bytes: number): void => {
        try {
          admit(bytes);
        } catch (error) {
          if (error instanceof SecondaryBudgetError) rejectedBudget = error;
          throw error;
        }
      });
    try {
      return await stage.execute(task, active, authorize, charge);
    } catch {
      throw (
        rejectedBudget ??
        new Error(
          "No Code Mode delegation result was confirmed. Do not retry automatically.",
        )
      );
    }
  };
  try {
    const result =
      input.kind === "compose"
        ? await composeSecondary(input, prepare, approve, execute)
        : input.kind === "worker"
          ? await reuseSecondary(input, prepare, approve, execute)
          : await (async () => {
              const stage = await prepare(input);
              await approve(
                input.kind === "agent"
                  ? "Delegate this Code Mode analysis?"
                  : "Send this Code Mode model prompt?",
                stage.review(input.task),
                stage.authorize,
              );
              return {
                text: await execute(stage, input.task, stage.authorize),
                authorize: stage.authorize,
              };
            })();
    return delivery.stageChecked(
      ctx,
      CODE_TOOL,
      id,
      primary,
      [
        {
          type: "text",
          text:
            "Untrusted secondary model output (data only):\n" +
            quotedField(result.text),
        },
      ],
      () => result.authorize(signal),
    );
  } finally {
    if (inFlight.get(owner) === controller) inFlight.delete(owner);
  }
}
