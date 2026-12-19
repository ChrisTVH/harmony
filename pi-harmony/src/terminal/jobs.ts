import { notifyOperator, selectOption } from "../tui/host/operator.ts";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { HarmonyError } from "../transport/frame.ts";
import {
  showTerminalJobs,
  hideTerminalJobs,
} from "../tui/widgets/terminal-jobs.ts";
import type { TerminalClient } from "./client.ts";
import {
  parseTerminalStatus,
  parseTerminalStop,
  type TerminalResult,
  type TerminalStatus,
} from "./schema.ts";

import type { CommandChoice } from "../commands/router.ts";

const ENTRY = "harmony-terminal-completed";
const POLL_MS = 250;
// The backend retains 32 sessions for 60 seconds; keep a full 10-minute
// lifetime plus retention so a busy turn cannot evict a still-running job.
const MAX_JOBS = 384;
const RETENTION_MS = 60_000;
const Notice = Type.String({
  pattern:
    "^Harmony Terminal #[0-9]+: (exited( \\(code -?[0-9]+\\)| \\(signal [0-9]+\\))?|timed out|cancelled)\\.$",
});

interface Job {
  owner: ExtensionContext["sessionManager"];
  label: number;
  expiresAt: number;
  stopPending?: boolean;
  state:
    | { kind: "running" }
    | { kind: "unobserved" }
    | { kind: "observation_failed" }
    | { kind: "complete"; notice: string };
  authorized(): boolean;
}

function completion(label: number, result: TerminalStatus): string | undefined {
  switch (result.state) {
    case "running":
    case "stopping":
      return undefined;
    case "cancelled":
      return `Harmony Terminal #${label}: cancelled.`;
    case "timed_out":
      return `Harmony Terminal #${label}: timed out.`;
    case "exited": {
      const detail =
        result.exit_code !== null
          ? ` (code ${result.exit_code})`
          : result.signal !== null
            ? ` (signal ${result.signal})`
            : "";
      return `Harmony Terminal #${label}: exited${detail}.`;
    }
  }
}

export function registerTerminalNotices(pi: ExtensionAPI): void {
  pi.registerEntryRenderer(ENTRY, ({ data }, _options, theme) => {
    if (!Value.Check(Notice, data)) return;
    return {
      render(width) {
        const lines: string[] = [];
        if (width > 0)
          for (let offset = 0; offset < data.length; offset += width) {
            lines.push(theme.fg("muted", data.slice(offset, offset + width)));
          }
        return lines;
      },
      invalidate() {},
    };
  });
}

export class TerminalJobs {
  private readonly pending = new Map<string, Job>();
  private readonly lifetime = new AbortController();
  private timer?: ReturnType<typeof setTimeout>;
  private polling = false;
  private widget?: { ui: ExtensionContext["ui"]; labels: number[] };

  constructor(
    private readonly client: TerminalClient,
    private readonly pi: Pick<ExtensionAPI, "appendEntry">,
    private readonly nextLabel: () => number,
    private readonly canPublish: () => boolean,
    private readonly hasCurrentPolicy: () => boolean,
    private readonly revoke: () => Promise<void>,
  ) {}

  public hasPending(): boolean {
    this.pruneExpired();
    return this.pending.size > 0;
  }

  public clear(): void {
    this.lifetime.abort();
    clearTimeout(this.timer);
    this.timer = undefined;
    this.pending.clear();
    this.clearWidget();
  }

  public track(
    result: TerminalResult,
    ctx: ExtensionContext,
    timeoutMs: number,
    authorized: () => boolean,
  ): number | undefined {
    if (
      this.lifetime.signal.aborted ||
      !ctx.hasUI ||
      (result.state !== "running" && result.state !== "stopping")
    )
      return;
    this.pruneExpired();
    if (this.pending.size >= MAX_JOBS) {
      const oldestComplete = [...this.pending].find(
        ([, job]) => job.state.kind === "complete",
      );
      if (!oldestComplete) return;
      this.pending.delete(oldestComplete[0]);
    }
    const label = this.nextLabel();
    this.pending.set(result.session_id, {
      owner: ctx.sessionManager,
      label,
      expiresAt: performance.now() + timeoutMs + RETENTION_MS,
      state: { kind: "output_redacted" in result ? "unobserved" : "running" },
      authorized,
    });
    this.refreshWidget(ctx);
    this.schedule(ctx);
    return label;
  }

  private available(): [string, Job][] {
    if (
      this.client.isClosed ||
      this.lifetime.signal.aborted ||
      !this.hasCurrentPolicy()
    )
      return [];
    this.pruneExpired();
    return [...this.pending].filter(
      ([, job]) => job.state.kind !== "complete" && job.authorized(),
    );
  }

  private observableLabels(): number[] {
    return this.available().flatMap(([, job]) =>
      job.state.kind === "running" || job.state.kind === "observation_failed"
        ? [job.label]
        : [],
    );
  }

  /** Read only the existing authorized monitor state; no new observation. */
  public summary(ctx: ExtensionContext): {
    running: number;
    stopping: number;
    finished: number;
  } {
    const counts = { running: 0, stopping: 0, finished: 0 };
    if (
      this.client.isClosed ||
      this.lifetime.signal.aborted ||
      !this.hasCurrentPolicy()
    )
      return counts;
    const now = performance.now();
    for (const job of this.pending.values()) {
      if (
        job.owner !== ctx.sessionManager ||
        job.expiresAt <= now ||
        !job.authorized()
      )
        continue;
      if (job.state.kind === "running")
        counts[job.stopPending ? "stopping" : "running"]++;
      else if (job.state.kind === "complete") counts.finished++;
    }
    return counts;
  }

  public stopChoices(): CommandChoice[] {
    return this.observableLabels().map((label) => ({
      value: String(label),
      label: `#${label}`,
    }));
  }

  private clearWidget(): void {
    const widget = this.widget;
    this.widget = undefined;
    if (widget)
      try {
        hideTerminalJobs(widget.ui);
      } catch {
        /* The terminal may already be disconnected. */
      }
  }

  private refreshWidget(ctx: ExtensionContext): void {
    const labels = this.observableLabels();
    if (!labels.length || !ctx.hasUI) {
      this.clearWidget();
      return;
    }
    if (
      this.widget?.labels.length === labels.length &&
      this.widget.labels.every((label, i) => label === labels[i])
    )
      return;
    try {
      showTerminalJobs(ctx.ui, labels, (label) =>
        this.stop(String(label), ctx),
      );
      this.widget = { ui: ctx.ui, labels };
    } catch {
      /* Optional operator UI must not change the result of starting a job. */
    }
  }

  public async stop(
    requested: string | undefined,
    ctx: ExtensionContext,
  ): Promise<void> {
    if (!ctx.hasUI || !(await this.checkPolicy(ctx))) return;
    const available = this.available();
    if (this.client.isClosed || available.length === 0) {
      notifyOperator(
        ctx.ui,
        "No active Harmony terminal jobs in this session.",
        "info",
      );
      return;
    }
    const label = (job: Job): string => `#${job.label}`;
    const selected = requested
      ? "#" + requested
      : await selectOption(ctx.ui, "Stop a Harmony terminal job", [
          "Keep running",
          ...available.map(([, job]) => label(job)),
        ]);
    if (
      !selected ||
      selected === "Keep running" ||
      !(await this.checkPolicy(ctx))
    )
      return;
    const found = available.find(([, job]) => label(job) === selected);
    if (!found) {
      notifyOperator(
        ctx.ui,
        "No active Harmony terminal job matches that number.",
        "warning",
      );
      return;
    }
    const [id, job] = found;
    if (
      this.pending.get(id) !== job ||
      job.state.kind === "complete" ||
      !job.authorized() ||
      this.lifetime.signal.aborted
    ) {
      notifyOperator(
        ctx.ui,
        "That Harmony terminal job is no longer active here.",
        "info",
      );
      return;
    }
    // One dispatch per job even across widget rebuilds and the slash command.
    if (job.stopPending) return;
    job.stopPending = true;
    try {
      const result = parseTerminalStop(
        await this.client.request(
          "terminal.stop",
          { session_id: id },
          this.lifetime.signal,
          () => {
            if (
              this.pending.get(id) !== job ||
              job.state.kind === "complete" ||
              !job.authorized()
            )
              throw new Error("Terminal job no longer available.");
          },
        ),
        id,
      );
      if (
        !(await this.checkPolicy(ctx)) ||
        !job.authorized() ||
        this.lifetime.signal.aborted
      )
        return;
      if (
        job.state.kind === "unobserved" ||
        job.state.kind === "observation_failed"
      )
        this.pending.delete(id);
      notifyOperator(
        ctx.ui,
        result.state === "stopping"
          ? `Stop requested for Harmony Terminal ${selected}.`
          : `Harmony Terminal ${selected} is no longer running.`,
        "info",
      );
    } catch (error) {
      if (
        !(await this.checkPolicy(ctx)) ||
        !job.authorized() ||
        this.lifetime.signal.aborted
      )
        return;
      const code = error instanceof HarmonyError ? error.code : undefined;
      if (code === "terminal_session_not_found") {
        this.pending.delete(id);
        notifyOperator(
          ctx.ui,
          "That Harmony terminal job has expired.",
          "info",
        );
      } else if (code === "permission_denied") {
        notifyOperator(
          ctx.ui,
          "The local policy does not permit stopping this job.",
          "warning",
        );
      } else if (code === "permission_required") {
        notifyOperator(
          ctx.ui,
          "The local policy requires approval, but this stop command has no approval channel. No stop was sent to the job.",
          "warning",
        );
      } else {
        notifyOperator(
          ctx.ui,
          "Harmony could not verify that the job stopped.",
          "warning",
        );
      }
    } finally {
      job.stopPending = false;
    }
  }

  private async checkPolicy(ctx?: ExtensionContext): Promise<boolean> {
    if (this.lifetime.signal.aborted) return false;
    if (this.hasCurrentPolicy()) return true;
    await this.revoke();
    notifyOperator(
      ctx?.ui,
      "The terminal policy changed. Harmony closed the previous terminal connection.",
      "warning",
    );
    return false;
  }

  private pruneExpired(): void {
    const now = performance.now();
    for (const [id, job] of this.pending) {
      if (job.state.kind !== "complete" && job.expiresAt <= now)
        this.pending.delete(id);
    }
  }

  private schedule(ctx: ExtensionContext): void {
    if (
      this.timer ||
      this.polling ||
      this.lifetime.signal.aborted ||
      this.pending.size === 0
    )
      return;
    // Even if output cannot be observed, keep the lightweight policy
    // watch running. A policy change must retire these jobs promptly.
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.poll(ctx);
    }, POLL_MS);
    this.timer.unref();
  }

  private async poll(ctx: ExtensionContext): Promise<void> {
    this.polling = true;
    try {
      if (!(await this.checkPolicy())) return;
      this.pruneExpired();
      for (const [id, job] of [...this.pending]) {
        try {
          if (
            this.lifetime.signal.aborted ||
            this.client.isClosed ||
            !job.authorized()
          ) {
            this.pending.delete(id);
            continue;
          }
          if (job.state.kind === "running") {
            const value = await this.client.request(
              "terminal.status",
              { session_id: id },
              this.lifetime.signal,
              () => {
                if (this.pending.get(id) !== job || !job.authorized())
                  throw new Error("Terminal job no longer available.");
              },
            );
            if (!(await this.checkPolicy())) return;
            if (
              this.pending.get(id) !== job ||
              this.client.isClosed ||
              !job.authorized()
            ) {
              this.pending.delete(id);
              continue;
            }
            const notice = completion(
              job.label,
              parseTerminalStatus(value, id),
            );
            if (notice) job.state = { kind: "complete", notice };
          }
          // Custom entries are not model messages, but do advance Pi's branch leaf.
          if (
            job.state.kind === "complete" &&
            this.canPublish() &&
            ctx.isIdle()
          ) {
            this.pending.delete(id);
            this.pi.appendEntry(ENTRY, job.state.notice);
          }
        } catch (error) {
          if (!(await this.checkPolicy())) return;
          const code = error instanceof HarmonyError ? error.code : undefined;
          if (
            this.pending.get(id) !== job ||
            this.client.isClosed ||
            !job.authorized() ||
            code === "terminal_session_not_found" ||
            job.state.kind === "complete"
          ) {
            if (this.pending.get(id) === job) this.pending.delete(id);
            continue;
          }
          // Observation failed, not necessarily the process. Stop still goes through
          // the same live scope and the backend's separate cancellation permission.
          job.state = {
            kind:
              code === "permission_denied" || code === "permission_required"
                ? "unobserved"
                : "observation_failed",
          };
          if (job.state.kind === "observation_failed")
            notifyOperator(
              ctx.ui,
              `Status unavailable for Harmony Terminal #${job.label}. You can still request a stop.`,
              "warning",
            );
        }
      }
    } finally {
      this.polling = false;
      this.refreshWidget(ctx);
      this.schedule(ctx);
    }
  }
}
