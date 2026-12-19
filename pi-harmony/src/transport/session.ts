import { backendRules } from "../codemode/authority.ts";
import { spawn, type ChildProcessByStdio } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import {
  decodeResponse,
  encodeRequest,
  MAX_LINE_BYTES,
  responseError,
} from "./frame.ts";

const EXIT_WAIT_MS = 1000;

interface RequestOptions {
  /** Mutations may be cancelled only before dispatch. */
  lifecycle?: "mutation";
  onDispatch?: () => void;
}

type Child = ChildProcessByStdio<Writable, Readable, null>;
interface Pending {
  id: string;
  timer: ReturnType<typeof setTimeout>;
  removeAbort?: () => void;
  resolve: (result: unknown) => void;
  reject: (error: unknown) => void;
}

/** One stream for this Pi extension instance. It is never restarted implicitly. */
export class JsonlSessionClient {
  private child?: Child;
  private pending?: Pending;
  private fragments: Buffer[] = [];
  private size = 0;
  private counter = 0;
  private closed = false;
  private exited = false;
  private tail: Promise<unknown> = Promise.resolve();
  private exit?: Promise<void>;

  constructor(
    private readonly cwd: string,
    private readonly envOverrides: NodeJS.ProcessEnv = {},
    private readonly label = "Harmony",
    private readonly abortInFlight = false,
    private readonly timeoutMs = 5000,
    private readonly args: readonly string[] = [],
  ) {}

  public get isClosed(): boolean {
    return this.closed;
  }

  public request(
    operation: string,
    params: unknown,
    signal?: AbortSignal,
    authorize?: () => void,
    options: RequestOptions = {},
  ): Promise<unknown> {
    const result = this.tail.then(() => {
      if (signal?.aborted)
        throw new DOMException(
          `${this.label} request cancelled before sending.`,
          "AbortError",
        );
      authorize?.();
      return this.exchange(operation, params, signal, options);
    });
    this.tail = result.catch(() => {});
    return result;
  }

  private exchange(
    operation: string,
    params: unknown,
    signal: AbortSignal | undefined,
    options: RequestOptions,
  ): Promise<unknown> {
    if (this.closed) throw new Error(`${this.label} connection closed.`);
    if (signal?.aborted)
      throw new DOMException(
        `${this.label} request cancelled before sending.`,
        "AbortError",
      );
    const id = `session-${++this.counter}`;
    const frame = encodeRequest(
      id,
      operation,
      params,
      (this.envOverrides.HARMONY_PERMISSION_RULES ??
        process.env.HARMONY_PERMISSION_RULES) !== undefined,
      this.label,
    );
    const child = this.child ?? this.start();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => this.fail(`${this.label} response timed out.`),
        this.timeoutMs,
      );
      const pending: Pending = { id, timer, resolve, reject };
      this.pending = pending;
      if (this.abortInFlight && signal && options.lifecycle !== "mutation") {
        const onAbort = (): void => {
          this.fail(`${this.label} request cancelled.`);
          child.kill("SIGKILL");
        };
        pending.removeAbort = () =>
          signal.removeEventListener("abort", onAbort);
        signal.addEventListener("abort", onAbort, { once: true });
        if (signal.aborted) {
          onAbort();
          return;
        }
      }
      child.stdin.write(frame, (error) => {
        if (error) this.fail("Could not send the JSONL request.");
      });
      options.onDispatch?.();
    });
  }

  private start(): Child {
    const child = spawn(process.env.HARMONY_BIN || "harmony", [...this.args], {
      cwd: this.cwd,
      env: {
        ...process.env,
        HARMONY_SECONDARY_TOKEN: undefined,
        HARMONY_TERMINAL_MODE: "disabled",
        HARMONY_TERMINAL_TRUSTED: "0",
        ...this.envOverrides,
        HARMONY_PERMISSION_RULES: backendRules(
          this.envOverrides.HARMONY_PERMISSION_RULES ??
            process.env.HARMONY_PERMISSION_RULES,
        ),
      },
      stdio: ["pipe", "pipe", "ignore"],
    });
    this.child = child;
    this.exit = new Promise((resolve) =>
      child.once("close", () => {
        this.exited = true;
        this.fail(`${this.label} backend exited.`);
        resolve();
      }),
    );
    child.once("error", () =>
      this.fail("Could not start the Harmony backend."),
    );
    child.stdin.on("error", () =>
      this.fail(`${this.label} input stream closed.`),
    );
    child.stdout.on("data", (chunk: Buffer) => this.receive(chunk));
    return child;
  }

  private receive(chunk: Buffer): void {
    if (this.closed) return;
    const lf = chunk.indexOf(10);
    const part = lf === -1 ? chunk : chunk.subarray(0, lf);
    this.size += part.length;
    if (this.size > MAX_LINE_BYTES || (lf !== -1 && lf !== chunk.length - 1)) {
      this.fail("Invalid Harmony response frame.");
      return;
    }
    this.fragments.push(part);
    if (lf === -1) return;
    const pending = this.pending;
    if (!pending) {
      this.fail("Invalid Harmony response.");
      return;
    }
    const response = decodeResponse(Buffer.concat(this.fragments), pending.id);
    switch (response.status) {
      case "ok":
        pending.resolve(response.result);
        break;
      case "error":
        pending.reject(responseError(pending.id, response.error));
        break;
      case "invalid":
      case "oversized":
        this.fail("Invalid Harmony response.");
        return;
    }
    clearTimeout(pending.timer);
    pending.removeAbort?.();
    this.pending = undefined;
    this.fragments = [];
    this.size = 0;
  }

  private fail(reason: string): void {
    this.closed = true;
    if (this.pending) {
      clearTimeout(this.pending.timer);
      this.pending.removeAbort?.();
      this.pending.reject(
        new Error(
          `${reason} Request outcome is unknown; check before retrying.`,
        ),
      );
      this.pending = undefined;
    }
    this.fragments = [];
    this.size = 0;
    // EOF lets the backend cancel and reap its process groups. Do not kill it.
    this.child?.stdin.end();
  }

  public releaseRetired(): void {
    if (!this.closed || this.exited) return;
    // The owner is exiting. EOF was already requested; do not kill the supervisor.
    this.child?.unref();
    this.child?.stdout.destroy();
  }

  public async close(force = false): Promise<void> {
    await this.finishClose(force);
  }

  public retire(): Promise<boolean> {
    return this.finishClose(false);
  }

  private async finishClose(force: boolean): Promise<boolean> {
    this.fail(`${this.label} session closed.`);
    if (force && !this.exited) this.child?.kill("SIGKILL");
    if (!this.exit || this.exited) return true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        this.exit.then(() => true),
        new Promise<false>((resolve) => {
          timer = setTimeout(() => resolve(false), EXIT_WAIT_MS);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
}
