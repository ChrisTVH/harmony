import { notifyOperator } from "../../../tui/host/operator.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { realpathSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import type {
  ExtensionContext,
  ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { verifyNativeBinary } from "../../native-backend.ts";
import { withScriptScope } from "../../authority.ts";
import type { PatchStatusJournal } from "./patch-status.ts";

export const APPLY_PATCH_TOOL = "harmony_apply_patch";

type Status =
  "applied" | "declined" | "rejected" | "stale" | "partial" | "unknown";

const notices: Record<Status, string> = {
  applied: "The reviewed patch was applied.",
  declined: "Patch declined. No files were changed.",
  rejected: "Patch not applied. Review the proposal and current permissions.",
  stale:
    "The reviewed patch is stale. No files were changed. Request a fresh review.",
  partial:
    "Patch stopped after a partial write. Inspect the workspace before retrying.",
  unknown:
    "Patch outcome is unknown. Inspect the workspace before retrying; do not assume it is unchanged.",
};

export function mediatedPatchReceipt(status: Status): {
  content: { type: "text"; text: string }[];
  details: { status: Status };
  isError: boolean;
} {
  return {
    content: [{ type: "text", text: notices[status] }],
    details: { status },
    isError: status !== "applied",
  };
}

interface Attempt {
  owner: object;
  parent: string;
  patchText: string;
  check(): void;
  status?: Status;
  start(): Promise<void>;
  started: boolean;
  claimed: boolean;
}

const pending = new AsyncLocalStorage<Attempt>();

export function mediatedPatchEnabled(): boolean {
  return (
    process.env.HARMONY_CODEMODE_PATCH === "1" &&
    (process.env.HARMONY_APPLY_PATCH_TRUSTED === "1" ||
      process.env.HARMONY_APPLY_PATCH_TRUSTED === "tmpfs")
  );
}

export function allowsMediatedPatch(
  owner: object,
  parent: string | undefined,
  name: string,
): boolean {
  const attempt = pending.getStore();
  if (
    !attempt ||
    attempt.owner !== owner ||
    attempt.parent !== parent ||
    name !== APPLY_PATCH_TOOL
  )
    return false;
  attempt.check();
  return true;
}

interface PatchReview {
  check(): void;
  start(): Promise<void>;
  finish(status: Status): ReturnType<typeof mediatedPatchReceipt>;
}

export function mediatedPatchReview(
  ctx: ExtensionContext,
  patchText: string,
): PatchReview | undefined {
  const attempt = pending.getStore();
  if (!attempt) return;
  attempt.check();
  if (
    attempt.owner !== ctx.sessionManager ||
    attempt.patchText !== patchText ||
    attempt.claimed
  ) {
    throw new Error("Patch does not match the single Code Mode proposal.");
  }
  attempt.claimed = true;
  return {
    check: () => attempt.check(),
    start: () => attempt.start(),
    finish(status) {
      attempt.status = status;
      return mediatedPatchReceipt(status);
    },
  };
}

export async function runMediatedPatch(
  ctx: ExtensionToolContext,
  parent: string,
  patchText: string,
  signal: AbortSignal,
  verify: () => void,
  journal?: PatchStatusJournal,
): Promise<ReturnType<typeof mediatedPatchReceipt>> {
  if (!mediatedPatchEnabled() || !ctx.hasUI)
    throw new Error(
      "Code Mode Patch requires operator opt-in and an interactive approval.",
    );
  const binary = process.env.HARMONY_BIN;
  const root = process.env.HARMONY_APPLY_PATCH_ROOT;
  const mode = process.env.HARMONY_APPLY_PATCH_TRUSTED;
  if (
    !binary ||
    !isAbsolute(binary) ||
    !root ||
    !isAbsolute(root) ||
    process.env.HARMONY_PATCH_RUSTFMT !== undefined
  ) {
    throw new Error(
      "Code Mode Patch requires an absolute native binary and patch root, with no external formatter.",
    );
  }
  const checkBinary = verifyNativeBinary(binary);
  const path = realpathSync(root);
  const initial = statSync(path, { bigint: true });
  if (!initial.isDirectory())
    throw new Error("The patch root is not a directory.");
  const owner = ctx.sessionManager;
  let leaf = owner.getLeafId();
  const check = (): void => {
    signal.throwIfAborted();
    verify();
    checkBinary();
    const current = statSync(path, { bigint: true });
    if (
      !mediatedPatchEnabled() ||
      process.env.HARMONY_APPLY_PATCH_TRUSTED !== mode ||
      process.env.HARMONY_PATCH_RUSTFMT !== undefined ||
      ctx.sessionManager !== owner ||
      !leaf ||
      owner.getLeafId() !== leaf ||
      process.env.HARMONY_APPLY_PATCH_ROOT !== root ||
      realpathSync(root) !== path ||
      current.dev !== initial.dev ||
      current.ino !== initial.ino
    ) {
      throw new Error(
        "The Code Mode Patch boundary changed. Request a fresh review.",
      );
    }
  };
  check();
  const attempt: Attempt = {
    owner,
    parent,
    patchText,
    check,
    started: false,
    claimed: false,
    async start() {
      check();
      if (attempt.started)
        throw new Error("The reviewed patch was already dispatched.");
      if (journal)
        await journal.intent(check, (next) => {
          leaf = next;
        });
      check();
      attempt.started = true;
    },
  };
  try {
    await pending.run(attempt, () =>
      withScriptScope(owner, parent, () =>
        ctx.executeTool(APPLY_PATCH_TOOL, { patchText }, { signal }),
      ),
    );
  } catch {
    /* Preserve the outcome recorded by the nested call. */
  }
  const status = attempt.status ?? (attempt.started ? "unknown" : "rejected");
  if (
    journal &&
    (status === "applied" || status === "stale" || status === "partial")
  ) {
    try {
      await journal.confirm(status, check, (next) => {
        leaf = next;
      });
    } catch {
      try {
        check();
        notifyOperator(
          ctx.ui,
          "Patch outcome is confirmed, but the saved receipt could not be verified. Reopening may show outcome unknown.",
          "warning",
        );
      } catch {
        /* Do not report the previous scope's outcome in a different branch or model. */
      }
    }
  }
  return mediatedPatchReceipt(status);
}
