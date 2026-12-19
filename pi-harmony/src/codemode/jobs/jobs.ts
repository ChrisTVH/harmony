import { randomUUID } from "node:crypto";
import type { AgentToolResult } from "@earendil-works/pi-coding-agent";

export const JOB_TOOL = "harmony_code_job";
const RETENTION = 5 * 60_000;
const MAX_RUNNING = 2;
const MAX_RECORDS = 8;
const RESULT_BYTES = 48_000;

type State = "running" | "completed" | "failed" | "cancelled";
export interface JobTicket {
  id: string;
  state: State;
  journaled?: boolean;
}
type Result = AgentToolResult<unknown>;
interface Job {
  id: string;
  owner: object;
  control: AbortController;
  check(): void;
  state: State;
  expiry: number;
  result?: string;
  timer?: ReturnType<typeof setTimeout>;
  journaled?: boolean;
}
interface Run {
  owner: object;
  check(): void;
  run(signal: AbortSignal, foreground: () => boolean): Promise<Result>;
  notice(ticket: JobTicket): void;
  checkpoint?(ticket: JobTicket): boolean | Promise<boolean>;
  waitMs: number;
  background: boolean;
  turn: AbortSignal;
}
export type Admission =
  | { kind: "foreground"; result: Result }
  | { kind: "background"; job: JobTicket };

function ticket(job: Job): JobTicket {
  return {
    id: job.id,
    state: job.state,
    ...(job.journaled === undefined ? {} : { journaled: job.journaled }),
  };
}

function compact(result: Result): string {
  const text = result.content
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("\n");
  const bytes = Buffer.from(text);
  return bytes.length <= RESULT_BYTES
    ? text
    : bytes.subarray(0, RESULT_BYTES).toString("utf8") +
        "\n[Result truncated.]";
}

export class CodeModeJobs {
  private readonly records = new Map<string, Job>();

  public clear(): void {
    for (const job of this.records.values()) this.remove(job);
  }

  private prune(): void {
    for (const job of this.records.values()) {
      if (Date.now() >= job.expiry) {
        this.remove(job);
      }
    }
  }

  private remove(job: Job): void {
    clearTimeout(job.timer);
    job.control.abort();
    job.result = undefined;
    if (this.records.get(job.id) === job) this.records.delete(job.id);
  }

  private retain(job: Job): void {
    if (this.records.get(job.id) !== job) return;
    job.expiry = Date.now() + RETENTION;
    job.timer = setTimeout(() => this.remove(job), RETENTION);
    job.timer.unref();
  }

  public owns(id: string, owner: object): boolean {
    this.prune();
    return this.records.get(id)?.owner === owner;
  }

  /** Bounded UI-only summary. Retrieval uses the original job's authority check. */
  public summary(owner: object): Record<State, number> {
    const now = Date.now();
    const counts = { running: 0, completed: 0, failed: 0, cancelled: 0 };
    for (const job of this.records.values()) {
      if (
        job.owner !== owner ||
        job.expiry <= now ||
        (job.state === "running" && job.control.signal.aborted)
      )
        continue;
      counts[job.state]++;
    }
    return counts;
  }

  public choices(): JobTicket[] {
    this.prune();
    return [...this.records.values()].flatMap((job) => {
      try {
        job.check();
        return [ticket(job)];
      } catch {
        this.remove(job);
        return [];
      }
    });
  }

  public async start(input: Run): Promise<Admission> {
    this.prune();
    input.turn.throwIfAborted();
    input.check();
    const active = [...this.records.values()].filter(
      (job) => job.state === "running",
    ).length;
    if (active >= MAX_RUNNING || this.records.size >= MAX_RECORDS) {
      throw new Error(
        "Harmony Code Mode job limit reached. Retrieve finished jobs or wait for them to expire.",
      );
    }
    const job: Job = {
      id: randomUUID(),
      owner: input.owner,
      control: new AbortController(),
      check: input.check,
      state: "running",
      expiry: Date.now() + 2 * RETENTION,
    };
    this.records.set(job.id, job);
    let detached = input.background;
    let detach: (() => void) | undefined;
    const handoff = new Promise<void>((resolve) => {
      detach = resolve;
    });
    const onTurnAbort = (): void => {
      if (!detached) job.control.abort();
    };
    input.turn.addEventListener("abort", onTurnAbort);
    const turnListener = (): void =>
      input.turn.removeEventListener("abort", onTurnAbort);
    const checkpoint = async (state: State): Promise<void> => {
      try {
        input.check();
        job.journaled =
          (await input.checkpoint?.({ id: job.id, state })) ?? false;
      } catch {
        job.journaled = false;
      }
    };
    let opening = detached ? checkpoint("running") : Promise.resolve();
    const publish = async (): Promise<void> => {
      if (!detached || this.records.get(job.id) !== job) return;
      try {
        await opening;
        input.check();
        if (job.journaled) await checkpoint(job.state);
        input.check();
        if (this.records.get(job.id) === job) input.notice(ticket(job));
      } catch {
        this.remove(job);
      }
    };
    const timer = detached
      ? undefined
      : setTimeout(() => {
          if (job.control.signal.aborted) return;
          detached = true;
          opening = checkpoint("running");
          turnListener();
          detach?.();
        }, input.waitMs);
    const run = (async () => {
      try {
        await opening;
        job.control.signal.throwIfAborted();
        input.check();
        const result = await input.run(job.control.signal, () => !detached);
        job.control.signal.throwIfAborted();
        input.check();
        if (!detached) {
          this.records.delete(job.id);
          return { kind: "foreground" as const, result };
        }
        job.state = result.isError === true ? "failed" : "completed";
        job.result = compact(result);
        this.retain(job);
      } catch (error) {
        if (!detached) {
          this.records.delete(job.id);
          throw error;
        }
        job.state = job.control.signal.aborted ? "cancelled" : "failed";
        job.result = undefined;
        this.retain(job);
      } finally {
        clearTimeout(timer);
        turnListener();
        await publish();
      }
      return { kind: "background" as const };
    })();
    const admitBackground = (): Admission => {
      // A checkpoint can finish after the session that requested it closed.
      // Never deliver an old ticket, even if its payload is status-only.
      if (this.records.get(job.id) !== job)
        throw new Error(
          "The Code Mode job is no longer in the active session.",
        );
      try {
        input.check();
      } catch (error) {
        this.remove(job);
        throw error;
      }
      return { kind: "background", job: ticket(job) };
    };
    if (detached) {
      turnListener();
      await opening;
      void run.catch(() => {});
      return admitBackground();
    }
    const outcome = await Promise.race([
      run,
      handoff.then(async () => {
        await opening;
        return { kind: "background" as const };
      }),
    ]);
    return outcome.kind === "foreground" ? outcome : admitBackground();
  }

  public cancel(id: string, owner: object): boolean {
    const job = this.current(id, owner);
    if (job.state !== "running") return false;
    job.control.abort();
    return true;
  }

  public read(id: string, owner: object): { job: JobTicket; result?: string } {
    const job = this.current(id, owner);
    const response = {
      job: ticket(job),
      ...(job.result === undefined ? {} : { result: job.result }),
    };
    if (job.state !== "running") this.remove(job);
    return response;
  }

  private current(id: string, owner: object): Job {
    this.prune();
    const job = this.records.get(id);
    if (!job || job.owner !== owner)
      throw new Error("No matching Code Mode job in this session.");
    job.check();
    return job;
  }
}
