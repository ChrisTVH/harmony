import { notifyOperator } from "../../../tui/host/operator.ts";
import { createHash, randomUUID } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { verifyJournalAsync } from "../../../agents/primary/session-journal.ts";
import type { CommandRoute } from "../../../commands/router.ts";
import { physicalDestination } from "../../../interaction/delivery.ts";
import { publishReplCheckpoint } from "../../checkpoints/checkpoint.ts";
import { JOB_ID_PATTERN } from "../../jobs/recovery.ts";

export const PATCH_STATUS_ENTRY = "harmony-codemode-patch-status-v1";
export const PatchOutcome = Type.Union([
  Type.Literal("applied"),
  Type.Literal("stale"),
  Type.Literal("partial"),
]);
export type PatchOutcome = Static<typeof PatchOutcome>;
const Receipt = Type.Object(
  {
    id: Type.String({ pattern: JOB_ID_PATTERN }),
    scope: Type.String({ pattern: "^[0-9a-f]{64}(?![\\s\\S])" }),
    state: Type.Union([Type.Literal("intent"), PatchOutcome]),
  },
  { additionalProperties: false },
);
type Context = Pick<ExtensionContext, "cwd" | "sessionManager"> & {
  readonly model?: unknown;
};
interface Entry {
  id: string;
  status: PatchOutcome | "unknown";
}
export interface PatchStatusJournal {
  intent(check: () => void, advanced: (leaf: string) => void): Promise<void>;
  confirm(
    status: PatchOutcome,
    check: () => void,
    advanced: (leaf: string) => void,
  ): Promise<void>;
}

export function patchStatusEnabled(): boolean {
  return process.env.HARMONY_CODEMODE_PATCH_STATUS === "1";
}

function directoryIdentity(path: string): readonly [string, string, string] {
  const real = realpathSync(path);
  const stat = statSync(real, { bigint: true });
  if (!stat.isDirectory())
    throw new Error("Expected a verified workspace directory.");
  return [real, String(stat.dev), String(stat.ino)];
}

function binding(ctx: Context): string {
  const file = ctx.sessionManager.getSessionFile();
  const destination = physicalDestination(ctx.model);
  const rules = process.env.HARMONY_PERMISSION_RULES;
  const project = process.env.HARMONY_READ_ROOT;
  const root = process.env.HARMONY_APPLY_PATCH_ROOT;
  const mode = process.env.HARMONY_APPLY_PATCH_TRUSTED;
  if (
    !patchStatusEnabled() ||
    !file ||
    !destination ||
    !rules ||
    !project ||
    !isAbsolute(project) ||
    !root ||
    !isAbsolute(root) ||
    (mode !== "1" && mode !== "tmpfs")
  ) {
    throw new Error(
      "Patch status requires a saved session with a verified workspace, profile and model.",
    );
  }
  const journal = statSync(file, { bigint: true });
  return createHash("sha256")
    .update(
      JSON.stringify([
        ctx.sessionManager.getSessionId(),
        file,
        String(journal.dev),
        String(journal.ino),
        destination,
        rules,
        directoryIdentity(ctx.cwd),
        directoryIdentity(project),
        directoryIdentity(root),
        mode,
      ]),
    )
    .digest("hex");
}

export function openPatchStatusJournal(
  pi: Pick<ExtensionAPI, "appendEntry">,
  ctx: Context,
): PatchStatusJournal {
  const scope = binding(ctx);
  const manager = ctx.sessionManager;
  const id = randomUUID();
  let intent: string | undefined;
  let settled = false;
  const verify = (): void => {
    if (ctx.sessionManager !== manager || binding(ctx) !== scope)
      throw new Error("The Patch status scope changed.");
  };
  const appended = (
    parent: string | null,
    state: Static<typeof Receipt>["state"],
    advance: (leaf: string) => void,
  ): void => {
    verify();
    const leaf = manager.getLeafEntry();
    if (
      leaf?.type !== "custom" ||
      leaf.customType !== PATCH_STATUS_ENTRY ||
      leaf.parentId !== parent ||
      !Value.Check(Receipt, leaf.data) ||
      leaf.data.id !== id ||
      leaf.data.scope !== scope ||
      leaf.data.state !== state
    ) {
      throw new Error("Could not verify the appended Patch receipt.");
    }
    advance(leaf.id);
  };
  return {
    async intent(check, advanced) {
      if (intent) throw new Error("The Patch intent was already written.");
      const parent = manager.getLeafId();
      const data = { id, scope, state: "intent" };
      const state = await publishReplCheckpoint(
        pi,
        manager,
        PATCH_STATUS_ENTRY,
        data,
        () => {
          check();
          verify();
        },
        () => {
          appended(parent, "intent", (leaf) => {
            intent = leaf;
            advanced(leaf);
          });
          check();
        },
        true,
      );
      if (state !== "saved")
        throw new Error(
          "Could not save the Patch intent. No mutation was dispatched.",
        );
    },
    async confirm(status, check, advanced) {
      if (!intent || settled || !Value.Check(PatchOutcome, status))
        throw new Error("Missing or settled Patch intent.");
      settled = true;
      const parent = intent;
      const fence = (): void => {
        check();
        verify();
        if (manager.getLeafId() !== intent)
          throw new Error("The Patch intent is no longer active.");
      };
      const state = await publishReplCheckpoint(
        pi,
        manager,
        PATCH_STATUS_ENTRY,
        { id, scope, state: status },
        fence,
        () => {
          appended(parent, status, advanced);
          check();
        },
        true,
      );
      if (state !== "saved")
        throw new Error("The final Patch receipt could not be verified.");
    },
  };
}

export async function recoverPatchStatus(
  ctx: Context,
  check: () => void,
): Promise<Entry[]> {
  check();
  const manager = ctx.sessionManager;
  const scoped = binding(ctx);
  const leaf = manager.getLeafId();
  await verifyJournalAsync(manager, false, { privateDirectory: true });
  check();
  if (
    ctx.sessionManager !== manager ||
    manager.getLeafId() !== leaf ||
    binding(ctx) !== scoped
  ) {
    throw new Error("The Patch status scope changed.");
  }
  const entries = new Map<
    string,
    { anchor: string; status: Entry["status"] } | null
  >();
  for (const entry of manager.getBranch()) {
    if (entry.type !== "custom" || entry.customType !== PATCH_STATUS_ENTRY)
      continue;
    if (!Value.Check(Receipt, entry.data))
      throw new Error("Invalid Patch status receipt.");
    const { id, state, scope } = entry.data;
    if (scope !== scoped) continue;
    const previous = entries.get(id);
    if (state === "intent" && previous === undefined)
      entries.set(id, { anchor: entry.id, status: "unknown" });
    else if (
      state !== "intent" &&
      previous?.status === "unknown" &&
      entry.parentId === previous.anchor
    ) {
      entries.set(id, { anchor: previous.anchor, status: state });
    } else entries.set(id, null);
  }
  return [...entries]
    .reverse()
    .flatMap(([id, entry]) => (entry ? [{ id, status: entry.status }] : []))
    .slice(0, 16);
}

const labels: Record<Entry["status"], string> = {
  applied: "applied",
  stale: "stale; no files changed",
  partial: "partial write; inspect the workspace",
  unknown: "outcome unknown; inspect before retrying",
};

export function patchStatusCommand(
  check: (ctx: ExtensionContext) => void,
): CommandRoute {
  return {
    group: "codemode",
    action: "patch-status",
    description: "Show saved Patch statuses without running tools.",
    async run(ctx) {
      try {
        const records = await recoverPatchStatus(ctx, () => check(ctx));
        notifyOperator(
          ctx.ui,
          records.length
            ? records
                .map((record) => record.id + " " + labels[record.status])
                .join("\n")
            : "No verified Patch status in this branch.",
          "info",
        );
      } catch {
        notifyOperator(
          ctx.ui,
          "Could not verify Patch status for this session, branch and profile.",
          "warning",
        );
      }
    },
  };
}
