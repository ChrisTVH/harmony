import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { createHash } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { verifyJournalAsync } from "../../agents/primary/session-journal.ts";
import { physicalDestination } from "../../interaction/delivery.ts";
import type { JobTicket } from "./jobs.ts";

export const JOB_MARK = "harmony-codemode-job-v1";
export const JOB_ID_PATTERN =
  "^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?![\\s\\S])";
const Record = Type.Object(
  {
    id: Type.String({ pattern: JOB_ID_PATTERN }),
    scope: Type.String({ pattern: "^[0-9a-f]{64}(?![\\s\\S])" }),
    state: Type.Union([
      Type.Literal("running"),
      Type.Literal("completed"),
      Type.Literal("failed"),
      Type.Literal("cancelled"),
    ]),
  },
  { additionalProperties: false },
);
type Record = Static<typeof Record>;
type Context = Pick<ExtensionContext, "cwd" | "sessionManager"> & {
  readonly model?: unknown;
};

export interface RecoveredJob {
  id: string;
  state: Exclude<JobTicket["state"], "running"> | "interrupted";
  recovered: true;
  result_available: false;
}

function binding(ctx: Context): string | undefined {
  const model = physicalDestination(ctx.model);
  const file = ctx.sessionManager.getSessionFile();
  if (!model || !file) return;
  const cwd = realpathSync(ctx.cwd);
  const stat = statSync(cwd, { bigint: true });
  return createHash("sha256")
    .update(
      JSON.stringify([
        ctx.sessionManager.getSessionId(),
        file,
        model,
        cwd,
        String(stat.dev),
        String(stat.ino),
      ]),
    )
    .digest("hex");
}

export async function checkpointJob(
  pi: Pick<ExtensionAPI, "appendEntry">,
  ctx: Context,
  job: JobTicket,
  check: () => void,
): Promise<boolean> {
  try {
    const scope = binding(ctx);
    if (!scope) return false;
    const record = { id: job.id, state: job.state, scope };
    if (!Value.Check(Record, record)) return false;
    await verifyJournalAsync(ctx.sessionManager, false);
    check();
    if (binding(ctx) !== scope) return false;
    pi.appendEntry(JOB_MARK, record);
    await verifyJournalAsync(ctx.sessionManager, true);
    check();
    return true;
  } catch {
    // A detached run is still usable in memory; never claim its record is durable.
    return false;
  }
}

export type Recovery =
  { kind: "verified"; jobs: RecoveredJob[] } | { kind: "unavailable" };

export async function recoverJobs(
  ctx: Context,
  id?: string,
): Promise<Recovery> {
  try {
    const branch = ctx.sessionManager.getBranch();
    if (
      !branch.some(
        (entry) => entry.type === "custom" && entry.customType === JOB_MARK,
      )
    )
      return { kind: "verified", jobs: [] };
    const scope = binding(ctx);
    if (!scope) return { kind: "verified", jobs: [] };
    await verifyJournalAsync(ctx.sessionManager, false);
    if (
      binding(ctx) !== scope ||
      ctx.sessionManager.getBranch().at(-1)?.id !== branch.at(-1)?.id
    )
      return { kind: "unavailable" };
    const states = new Map<string, Record["state"] | "invalid">();
    for (const entry of branch) {
      if (
        entry.type !== "custom" ||
        entry.customType !== JOB_MARK ||
        !Value.Check(Record, entry.data)
      )
        continue;
      const record = entry.data;
      if (record.scope !== scope || (id !== undefined && record.id !== id))
        continue;
      const previous = states.get(record.id);
      if (record.state === "running" && previous === undefined)
        states.set(record.id, "running");
      else if (record.state !== "running" && previous === "running")
        states.set(record.id, record.state);
      else states.set(record.id, "invalid");
    }
    return {
      kind: "verified",
      jobs: [...states]
        .reverse()
        .flatMap(([job, state]): RecoveredJob[] =>
          state === "invalid"
            ? []
            : [
                {
                  id: job,
                  state: state === "running" ? "interrupted" : state,
                  recovered: true,
                  result_available: false,
                },
              ],
        )
        .slice(0, 32),
    };
  } catch {
    return { kind: "unavailable" };
  }
}
