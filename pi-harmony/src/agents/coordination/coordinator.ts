import { randomUUID } from "node:crypto";
import { sealAssignment, type SealedAssignment } from "./assignment.ts";

export interface BranchBinding {
  readonly session: string;
  readonly branch: string;
  readonly workspaceRevision: string;
  readonly authorityRevision: string;
  readonly recipient: string;
}

export interface ApprovalPreview {
  readonly id: string;
  readonly owner: BranchBinding;
  readonly assignment: SealedAssignment;
}

export interface PrimaryChildHost {
  current(): BranchBinding | undefined;
  live?(signal: AbortSignal): Promise<boolean>;
  approve(preview: ApprovalPreview, signal: AbortSignal): Promise<boolean>;
  authorize(
    preview: ApprovalPreview,
    stage: "dispatch" | "delivery",
    signal: AbortSignal,
  ): Promise<boolean>;
  run(preview: ApprovalPreview, signal: AbortSignal): Promise<unknown>;
  reportInterruptedWrites?(): void;
}

export type Phase =
  | "awaiting_approval"
  | "running"
  | "report_ready"
  | "report_staged"
  | "reported"
  | "cancelled"
  | "failed";
export type Progress = { id: string; child: string; phase: Phase };
export type FollowResult =
  Progress | { id: string; child: string; phase: "report"; text: string };

interface Job {
  readonly id: string;
  readonly child: string;
  readonly controller: AbortController;
  readonly host: PrimaryChildHost;
  preview?: ApprovalPreview;
  phase: Phase;
  report?: string;
  checkingDelivery?: boolean;
}

const LIVE_LIMIT = 2;
const ASSIGNMENT_LIMIT = 4;
const LEDGER_LIMIT = 12;
export const REPORT_BYTES = 8192;

function sameBinding(
  current: BranchBinding | undefined,
  issued: BranchBinding,
): boolean {
  return (
    current !== undefined &&
    current.session === issued.session &&
    current.branch === issued.branch &&
    current.workspaceRevision === issued.workspaceRevision &&
    current.authorityRevision === issued.authorityRevision &&
    current.recipient === issued.recipient
  );
}

function active(job: Job): boolean {
  return job.phase === "awaiting_approval" || job.phase === "running";
}

export class PrimaryCoordinator {
  private readonly owner: BranchBinding;
  private readonly jobs = new Map<string, Job>();
  private admitted = 0;
  private readonly inFlight = new Set<string>();
  private closed = false;

  constructor(
    owner: BranchBinding,
    private readonly host: Pick<PrimaryChildHost, "current"> &
      Partial<PrimaryChildHost>,
  ) {
    this.owner = Object.freeze({ ...owner });
  }

  public open(input: unknown, host?: PrimaryChildHost): Progress {
    const execution = host ?? this.defaultHost();
    this.requireCurrent();
    if (
      this.admitted +
        [...this.jobs.values()].filter(
          (job) => job.phase === "awaiting_approval",
        ).length >=
        ASSIGNMENT_LIMIT ||
      this.inFlight.size >= LIVE_LIMIT
    ) {
      throw new Error("Primary coordinator capacity exceeded.");
    }
    const assignment = sealAssignment(input);
    for (const past of this.jobs.values()) {
      if (this.jobs.size < LEDGER_LIMIT) break;
      if (
        !this.inFlight.has(past.id) &&
        past.phase !== "report_ready" &&
        past.phase !== "report_staged"
      )
        this.jobs.delete(past.id);
    }
    if (this.jobs.size >= LEDGER_LIMIT)
      throw new Error("Primary coordinator ledger is full.");
    const id = randomUUID();
    const preview = Object.freeze({ id, owner: this.owner, assignment });
    const job: Job = {
      id,
      child: assignment.child,
      controller: new AbortController(),
      host: execution,
      preview,
      phase: "awaiting_approval",
    };
    this.jobs.set(id, job);
    this.inFlight.add(id);
    void this.dispatch(job, preview);
    return this.progress(job);
  }

  public list(): Progress[] {
    this.requireCurrent();
    return [...this.jobs.values()].map((job) => this.progress(job));
  }

  /** UI-only phase projection. The host still scopes it to the live operator root.
   * It does not consult the project, mutate the coordinator, or expose reports. */
  public operatorProgress(): readonly Progress[] {
    return this.closed
      ? []
      : [...this.jobs.values()].map((job) => this.progress(job));
  }

  public async follow(
    id: string,
    handoff?: (
      text: string,
      recheck: (signal: AbortSignal) => Promise<void>,
      projected: () => void,
      discarded: () => void,
    ) => void,
  ): Promise<FollowResult> {
    const job = this.get(id);
    const preview = job.preview;
    if (job.phase !== "report_ready" || !preview || job.checkingDelivery)
      return this.progress(job);
    job.checkingDelivery = true;
    try {
      if (
        (await job.host.authorize(
          preview,
          "delivery",
          job.controller.signal,
        )) !== true &&
        job.phase === "report_ready"
      ) {
        this.clear(job, "cancelled");
      }
      this.requireCurrent();
    } catch {
      if (job.phase === "report_ready") this.clear(job, "cancelled");
      return this.progress(job);
    } finally {
      delete job.checkingDelivery;
    }
    if (job.phase !== "report_ready" || job.report === undefined)
      return this.progress(job);
    const text = job.report;
    if (handoff) {
      job.phase = "report_staged";
      delete job.preview;
      delete job.report;
      try {
        handoff(
          text,
          async (signal) => {
            const live = AbortSignal.any([signal, job.controller.signal]);
            try {
              this.verifyDispatch(live);
              if (
                (await job.host.authorize(preview, "delivery", live)) !== true
              )
                throw new Error("Primary delivery is no longer authorized.");
              this.verifyDispatch(live);
            } catch (error) {
              if (job.phase === "report_staged") this.clear(job, "cancelled");
              throw error;
            }
          },
          () => {
            if (job.phase === "report_staged") job.phase = "reported";
          },
          () => {
            if (job.phase === "report_staged") this.clear(job, "cancelled");
          },
        );
      } catch {
        this.clear(job, "cancelled");
      }
      return this.progress(job);
    }
    this.clear(job, "reported");
    return { id, child: job.child, phase: "report", text };
  }

  public stop(id: string): void {
    const job = this.get(id);
    if (
      active(job) ||
      job.phase === "report_ready" ||
      job.phase === "report_staged"
    )
      this.clear(job, "cancelled");
    else if (job.phase === "reported") job.controller.abort();
  }

  public refresh(): boolean {
    try {
      this.requireCurrent();
      return true;
    } catch {
      return false;
    }
  }

  public close(): void {
    this.closed = true;
    for (const job of this.jobs.values()) {
      if (
        active(job) ||
        job.phase === "report_ready" ||
        job.phase === "report_staged"
      )
        this.clear(job, "cancelled");
      else if (job.phase === "reported") job.controller.abort();
    }
    this.jobs.clear();
  }

  private defaultHost(): PrimaryChildHost {
    const { current, approve, authorize, run, live, reportInterruptedWrites } =
      this.host;
    if (!approve || !authorize || !run)
      throw new Error("The child primary has no execution host.");
    return { current, approve, authorize, run, live, reportInterruptedWrites };
  }

  private async dispatch(job: Job, preview: ApprovalPreview): Promise<void> {
    const { signal } = job.controller;
    const watch = this.watch(job);
    try {
      if ((await job.host.approve(preview, signal)) !== true) {
        this.clear(job, "cancelled");
        return;
      }
      this.verifyDispatch(signal);
      if ((await job.host.authorize(preview, "dispatch", signal)) !== true) {
        this.clear(job, "cancelled");
        return;
      }
      this.verifyDispatch(signal);
      this.admitted++;
      job.phase = "running";
      const text = await job.host.run(preview, signal);
      this.verifyDispatch(signal);
      if (
        typeof text !== "string" ||
        !text.trim() ||
        text.includes("\0") ||
        Buffer.byteLength(text) > REPORT_BYTES
      ) {
        this.clear(job, "failed");
        return;
      }
      job.report = text;
      job.phase = "report_ready";
    } catch (error) {
      if (!signal.aborted)
        this.clear(
          job,
          error instanceof DOMException && error.name === "AbortError"
            ? "cancelled"
            : "failed",
        );
    } finally {
      clearInterval(watch);
      this.inFlight.delete(job.id);
      if (job.phase === "failed" || job.phase === "cancelled")
        job.host.reportInterruptedWrites?.();
    }
  }

  private watch(job: Job): ReturnType<typeof setInterval> | undefined {
    const check = job.host.live;
    if (!check) return undefined;
    let checking = false;
    const { signal } = job.controller;
    const revoke = (): void => {
      if (active(job)) this.clear(job, "cancelled");
    };
    return setInterval(() => {
      if (checking || signal.aborted || !active(job)) return;
      checking = true;
      void Promise.resolve()
        .then(() => check(signal))
        .then((allowed) => {
          if (allowed !== true) revoke();
        }, revoke)
        .finally(() => {
          checking = false;
        });
    }, 500);
  }

  private verifyDispatch(signal: AbortSignal): void {
    signal.throwIfAborted();
    this.requireCurrent();
    signal.throwIfAborted();
  }

  private requireCurrent(): void {
    try {
      if (!this.closed && sameBinding(this.host.current(), this.owner)) return;
    } catch {
      // An unavailable host binding cannot keep a branch alive.
    }
    this.close();
    throw new Error("The primary branch is not available.");
  }

  private get(id: string): Job {
    this.requireCurrent();
    const job = this.jobs.get(id);
    if (!job) throw new Error("The primary assignment is not available.");
    return job;
  }

  private progress(job: Job): Progress {
    return { id: job.id, child: job.child, phase: job.phase };
  }

  private clear(job: Job, phase: Phase): void {
    job.phase = phase;
    delete job.preview;
    delete job.report;
    job.controller.abort();
    if (phase === "failed" || phase === "cancelled")
      job.host.reportInterruptedWrites?.();
  }
}
