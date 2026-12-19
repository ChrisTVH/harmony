import { createHash } from "node:crypto";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { setTemporaryModel } from "./model-transition.ts";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { modelIdentity } from "../../interaction/delivery.ts";
import { Thinking } from "../definitions/generation-fields.ts";

const ENTRY = "harmony-primary-generation-recovery";
const ModelRef = Type.Object(
  {
    provider: Type.String({ minLength: 1, maxLength: 256 }),
    id: Type.String({ minLength: 1, maxLength: 512 }),
    identity: Type.String({ pattern: "^[0-9a-f]{64}$" }),
  },
  { additionalProperties: false },
);
const Pending = Type.Object(
  {
    state: Type.Literal("pending"),
    native: ModelRef,
    temporary: ModelRef,
    nativeThinking: Thinking,
    imposedThinking: Type.Optional(Thinking),
  },
  { additionalProperties: false },
);
const Cleared = Type.Object(
  { state: Type.Literal("cleared") },
  { additionalProperties: false },
);
type ModelRef = Static<typeof ModelRef>;
type Pending = Static<typeof Pending>;

export class PrimaryGenerationError extends Error {}

function reference(model: unknown): ModelRef | undefined {
  const identity = modelIdentity(model);
  if (!identity) return;
  // The session record contains only catalogue keys and a digest, not endpoint URLs or credentials.
  const ref = {
    provider: identity.provider,
    id: identity.id,
    identity: createHash("sha256")
      .update(JSON.stringify(identity))
      .digest("hex"),
  };
  return Value.Check(ModelRef, ref) ? ref : undefined;
}

function pending(ctx: ExtensionContext): Pending | undefined {
  const entry = ctx.sessionManager
    .getBranch()
    .findLast((item) => item.type === "custom" && item.customType === ENTRY);
  if (!entry || entry.type !== "custom" || Value.Check(Cleared, entry.data))
    return;
  if (!Value.Check(Pending, entry.data))
    throw new PrimaryGenerationError(
      "The primary generation recovery record is invalid. Start a new session.",
    );
  return entry.data;
}

export interface GenerationRecovery {
  needed(ctx: ExtensionContext): boolean;
  record(
    native: unknown,
    temporary: unknown,
    nativeThinking: Static<typeof Thinking>,
    imposedThinking?: Static<typeof Thinking>,
  ): void;
  restore(ctx: ExtensionContext): Promise<void>;
}

export function generationRecovery(pi: ExtensionAPI): GenerationRecovery {
  return {
    needed: (ctx) => pending(ctx) !== undefined,
    record(native, temporary, nativeThinking, imposedThinking) {
      const previous = reference(native);
      const next = reference(temporary);
      if (!previous || !next)
        throw new PrimaryGenerationError(
          "Pi could not record the previous model before overriding it.",
        );
      pi.appendEntry(ENTRY, {
        state: "pending",
        native: previous,
        temporary: next,
        nativeThinking,
        ...(imposedThinking === undefined ? {} : { imposedThinking }),
      });
    },
    async restore(ctx) {
      const recovery = pending(ctx);
      if (!recovery) return;
      const current = reference(ctx.model);
      if (
        !current ||
        (current.identity !== recovery.native.identity &&
          current.identity !== recovery.temporary.identity)
      ) {
        throw new PrimaryGenerationError(
          "The model changed since an interrupted override. Select the previous model or start a new session.",
        );
      }
      const modelChanged =
        recovery.native.identity !== recovery.temporary.identity;
      if (current.identity !== recovery.native.identity) {
        const model = ctx.modelRegistry.find(
          recovery.native.provider,
          recovery.native.id,
        );
        if (
          !model ||
          reference(model)?.identity !== recovery.native.identity ||
          !(await setTemporaryModel(pi, ctx, model)) ||
          reference(ctx.model)?.identity !== recovery.native.identity
        ) {
          throw new PrimaryGenerationError(
            "Pi could not restore the previous primary model. No request was sent.",
          );
        }
      }
      if (modelChanged || pi.getThinkingLevel() === recovery.imposedThinking) {
        pi.setThinkingLevel(recovery.nativeThinking);
        if (pi.getThinkingLevel() !== recovery.nativeThinking) {
          throw new PrimaryGenerationError(
            "Pi could not restore the previous thinking level.",
          );
        }
      }
      pi.appendEntry(ENTRY, { state: "cleared" });
    },
  };
}
