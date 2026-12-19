import type { ChildProcessByStdio } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

export type SshChild = ChildProcessByStdio<Writable, Readable, null>;
const Response = Type.Union([
  Type.Object(
    {
      status: Type.Literal("exited"),
      code: Type.Integer(),
      output: Type.String(),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    { status: Type.Literal("unknown") },
    { additionalProperties: false },
  ),
]);
type Response = Static<typeof Response>;

export interface CommandPipe {
  isOpen(): boolean;
  close(): void;
  run(index: number, signal?: AbortSignal): Promise<Response>;
  list(path: string, signal?: AbortSignal): Promise<Response>;
  execute(command: string, signal?: AbortSignal): Promise<Response>;
}

export function commandPipe(child: SshChild): CommandPipe {
  let open = true;
  let active: ((response: Response) => void) | undefined;
  let chunks: Buffer[] = [];
  let size = 0;
  const expiry = setTimeout(close, 30 * 60_000);
  expiry.unref();
  function close(): void {
    if (!open) return;
    open = false;
    clearTimeout(expiry);
    child.kill("SIGKILL");
    active?.({ status: "unknown" });
  }
  child.on("error", close);
  child.stdin.on("error", close);
  child.on("close", close);
  child.stdout.on("data", (chunk: Buffer) => {
    if (!open) return;
    if (!active || size + chunk.length > 65_536) {
      close();
      return;
    }
    chunks.push(chunk);
    size += chunk.length;
    const end = chunk.indexOf(10);
    if (end === -1) return;
    if (end !== chunk.length - 1) {
      close();
      return;
    }
    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(
        Buffer.concat(chunks).subarray(0, size - 1),
      );
      const value: unknown = JSON.parse(text);
      if (!Value.Check(Response, value) || value.status === "unknown") {
        close();
        return;
      }
      active(value);
    } catch {
      close();
    }
  });
  function submit(frame: Buffer, signal?: AbortSignal): Promise<Response> {
    if (!open || active || signal?.aborted) {
      return Promise.resolve({ status: "unknown" });
    }
    expiry.refresh();
    return new Promise((resolve) => {
      const timeout = setTimeout(close, 12_000);
      active = (response) => {
        active = undefined;
        chunks = [];
        size = 0;
        clearTimeout(timeout);
        signal?.removeEventListener("abort", close);
        resolve(response);
        if (open) expiry.refresh();
      };
      signal?.addEventListener("abort", close, { once: true });
      if (signal?.aborted) close();
      else child.stdin.write(frame);
    });
  }
  function submitText(
    opcode: number,
    text: string,
    maxBytes: number,
    signal?: AbortSignal,
  ): Promise<Response> {
    const bytes = Buffer.from(text, "utf8");
    if (bytes.length < 1 || bytes.length > maxBytes)
      return Promise.resolve({ status: "unknown" });
    const header = Buffer.alloc(3);
    header[0] = opcode;
    header.writeUInt16BE(bytes.length, 1);
    return submit(Buffer.concat([header, bytes]), signal);
  }
  return {
    isOpen: () => open,
    close,
    run(index, signal): Promise<Response> {
      return Number.isInteger(index) && index >= 0 && index < 8
        ? submit(Buffer.from([index]), signal)
        : Promise.resolve({ status: "unknown" });
    },
    list: (path, signal) => submitText(255, path, 512, signal),
    execute: (command, signal) => submitText(254, command, 120, signal),
  };
}
