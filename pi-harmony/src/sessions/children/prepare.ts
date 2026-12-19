import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  readChildJournal,
  type ChildJournal,
  type ChildJournalIdentity,
} from "./journal.ts";
import {
  reviewInterruptedChild,
  verifyDifferentChildPrompt,
  type RecoveryReview,
} from "./recovery.ts";
import type {
  SecondaryInheritance,
  SecondaryRun,
} from "../../agents/delegation/generation.ts";
import { prepareSecondaryRound, type ChildPin } from "./rounds.ts";

const REPLAY_BYTES = 24 * 1024;

export interface PreparedChildJournal {
  identity: ChildJournalIdentity;
  previous?: ChildJournal;
  recovery?: RecoveryReview;
}

function recentHistory(journal?: ChildJournal): ChildJournal["messages"] {
  const messages = journal?.messages ?? [];
  let used = 0;
  let first = messages.length;
  while (first >= 2) {
    const bytes = Buffer.byteLength(
      JSON.stringify(messages.slice(first - 2, first)),
    );
    if (used + bytes > REPLAY_BYTES) break;
    used += bytes;
    first -= 2;
  }
  return messages.slice(first);
}

/** The parent anchor authenticates the journal and pin; neither comes from model arguments. */
export async function prepareChildSession(
  ctx: ExtensionContext,
  home: string,
  agent: string,
  id: string | undefined,
  title: string | undefined,
  prompt: string,
  recover: boolean,
  resolve: (inherited?: SecondaryInheritance) => SecondaryRun,
  bind: (run: SecondaryRun) => string,
) {
  const parentSession = ctx.sessionManager.getSessionFile();
  if (!parentSession)
    throw new Error("A durable child needs a saved primary session.");
  const resolvePin = (pin: ChildPin) => {
    const model = ctx.modelRegistry.find(pin.provider, pin.model);
    if (!model)
      throw new Error("The saved child model is no longer configured.");
    const pinned = { model, thinking: pin.thinking };
    const execution = resolve(pinned);
    if (
      execution.endpoint.model !== pin.model ||
      execution.controls.modelProvider !== pin.provider ||
      execution.controls.thinking !== pin.thinking
    )
      throw new Error("The saved child model or thinking level changed.");
    return { pinned, execution };
  };
  let selected: ReturnType<typeof resolvePin> | undefined;
  let round;
  if (id !== undefined) {
    round = await prepareSecondaryRound(ctx, home, undefined, id, title, {
      recover,
      bind(pin) {
        selected = resolvePin(pin);
        return bind(selected.execution);
      },
    });
    if (
      !selected ||
      (!round.child.previousJournal && !round.child.existingAdmission)
    )
      throw new Error("Missing authenticated child session.");
  } else {
    const run = resolve();
    const { modelProvider, thinking } = run.controls;
    if (modelProvider === undefined || thinking === undefined)
      throw new Error("The secondary model could not be pinned.");
    const pin = {
      provider: modelProvider,
      model: run.endpoint.model,
      thinking,
    };
    selected = resolvePin(pin);
    round = await prepareSecondaryRound(
      ctx,
      home,
      bind(selected.execution),
      undefined,
      title ?? `Secondary: ${agent}`,
      { initial: pin, bind: (saved) => bind(resolvePin(saved).execution) },
    );
  }
  const identity = {
    id: round.sessionId,
    cwd: ctx.cwd,
    parentSession,
    ...round.child.pin,
  };
  const previous = round.child.previousJournal
    ? await readChildJournal(home, identity, round.number - 1, "completed")
    : undefined;
  if (previous?.digest !== round.child.previousJournal)
    throw new Error(
      "Secondary journal does not match its authenticated parent.",
    );
  await verifyDifferentChildPrompt(home, identity, round.number, prompt);
  const recovery = round.child.interrupted
    ? await reviewInterruptedChild(home, identity, round.number, prompt)
    : undefined;
  return {
    round,
    ...selected,
    journal: { identity, previous, recovery } satisfies PreparedChildJournal,
    history: recentHistory(previous),
  };
}
