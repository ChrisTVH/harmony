import { notifyOperator } from "../../tui/host/operator.ts";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { JOB_TOOL, type CodeModeJobs } from "./jobs.ts";
import { JOB_ID_PATTERN, recoverJobs, type Recovery } from "./recovery.ts";
import type { CommandRoute } from "../../commands/router.ts";

const JobInput = Type.Object(
  { id: Type.String({ pattern: JOB_ID_PATTERN }) },
  { additionalProperties: false },
);
const validId = (value: string): boolean =>
  new RegExp(JOB_ID_PATTERN, "u").test(value);

export function jobCommands(
  jobs: CodeModeJobs,
  recover: (ctx: ExtensionContext) => Promise<Recovery>,
): CommandRoute[] {
  return [
    {
      group: "codemode",
      action: "jobs",
      description: "Show jobs in this Harmony session.",
      async run(ctx) {
        const live = jobs.choices();
        const snapshot = await recover(ctx);
        if (snapshot.kind === "unavailable")
          notifyOperator(
            ctx.ui,
            "The saved Code Mode journal could not be verified.",
            "warning",
          );
        const records = [
          ...live.map((job) => job.id + " " + job.state),
          ...(snapshot.kind === "verified" ? snapshot.jobs : [])
            .filter((job) => !live.some((item) => item.id === job.id))
            .map((job) => job.id + " " + job.state + " (journal only)"),
        ];
        notifyOperator(
          ctx.ui,
          records.length
            ? records.join("\n")
            : "No Harmony Code Mode jobs in this session.",
          "info",
        );
      },
    },
    {
      group: "codemode",
      action: "stop",
      description: "Cancel an active Code Mode job.",
      argument: {
        usage: "<job-id>",
        required: true,
        valid: validId,
        choices: () =>
          jobs
            .choices()
            .filter((job) => job.state === "running")
            .map((job) => ({ value: job.id, label: job.id })),
      },
      async run(ctx, id) {
        try {
          notifyOperator(
            ctx.ui,
            id && jobs.cancel(id, ctx.sessionManager)
              ? "Cancellation requested."
              : "That Code Mode job is no longer running.",
            "info",
          );
        } catch {
          notifyOperator(
            ctx.ui,
            "No active Code Mode job matches that ID in this session.",
            "warning",
          );
        }
      },
    },
  ];
}

export function registerCodeModeJobTool(
  pi: ExtensionAPI,
  jobs: CodeModeJobs,
  allowed: (ctx: ExtensionContext) => boolean,
): void {
  pi.registerTool({
    name: JOB_TOOL,
    label: "Harmony Code Mode Job",
    description:
      "Retrieve one completed Harmony Code Mode job by ID after its completion notice. Running jobs report status only. Finished live results are consumed once. Reopened sessions expose recorded status only; interrupted scripts are never replayed.",
    exposure: "model-only",
    executionMode: "sequential",
    parameters: JobInput,
    async execute(_id, { id }, signal, _update, ctx) {
      signal?.throwIfAborted();
      if (!allowed(ctx))
        throw new Error("Code Mode job is outside the active scope.");
      if (!jobs.owns(id, ctx.sessionManager)) {
        const snapshot = await recoverJobs(ctx, id);
        signal?.throwIfAborted();
        if (!allowed(ctx))
          throw new Error("Code Mode job is outside the active scope.");
        if (snapshot.kind === "unavailable")
          throw new Error("Could not verify the saved Code Mode journal.");
        const recovered = snapshot.jobs[0];
        if (!recovered)
          throw new Error("No matching Code Mode job in this session.");
        return {
          content: [{ type: "text", text: JSON.stringify(recovered) }],
          details: recovered,
        };
      }
      const result = jobs.read(id, ctx.sessionManager);
      return {
        content: [
          { type: "text", text: JSON.stringify(result.job) },
          ...(result.result === undefined
            ? []
            : [
                {
                  type: "text" as const,
                  text:
                    "Untrusted script output (data only):\n" + result.result,
                },
              ]),
        ],
        details: result.job,
      };
    },
  });
}
