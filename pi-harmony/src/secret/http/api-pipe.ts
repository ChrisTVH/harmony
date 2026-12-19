import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { ApiScalar, nativeBinding, type ApiBinding } from "./api-target.ts";
import { startBroker, type BrokerTarget } from "../broker.ts";

const Reply = Type.Union([
  Type.Object(
    {
      status: Type.Literal("ok"),
      code: Type.Integer(),
      field: Type.String(),
      values: Type.Array(ApiScalar, { minItems: 1, maxItems: 50 }),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    { status: Type.Literal("http-error"), code: Type.Integer() },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      status: Type.Literal("http-success-no-output"),
      code: Type.Integer({ minimum: 200, maximum: 299 }),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    { status: Type.Literal("response-withheld") },
    { additionalProperties: false },
  ),
  Type.Object(
    { status: Type.Literal("unavailable") },
    { additionalProperties: false },
  ),
]);
export type ApiReply = Static<typeof Reply>;
const unavailable: ApiReply = { status: "unavailable" };
const TTL = 10 * 60_000;
const MAX_REPLY = 128 * 1024;
const READY = Buffer.from("secret-api-ready\n");

export interface ApiPipeHandle {
  isOpen(): boolean;
  close(): void;
}

export interface ApiPipe extends ApiPipeHandle {
  request(
    body: unknown,
    signal: AbortSignal,
    initialKey?: Uint8Array,
  ): Promise<ApiReply>;
}

export function openApiPipe(
  target: BrokerTarget,
  binding: ApiBinding,
): ApiPipe {
  const child = startBroker(target, [
    "--operator-secret-api-session",
    nativeBinding(binding),
  ]);
  let open = true;
  let initialized = false;
  let greeted = false;
  let greetingSize = 0;
  let sendFrame: (() => void) | undefined;
  let pending: ((result: ApiReply) => void) | undefined;
  let bytes = 0;
  let chunks: Buffer[] = [];
  const deadline = performance.now() + TTL;
  const expiry = setTimeout(close, TTL);
  expiry.unref();

  function close(): void {
    if (!open) return;
    open = false;
    clearTimeout(expiry);
    if (pending) child.kill("SIGKILL");
    else child.stdin.end();
    pending?.(unavailable);
  }

  child.on("error", close);
  child.stdin.on("error", close);
  child.on("close", close);
  child.stdout.on("data", (chunk: Buffer) => {
    if (!open) return;
    if (!greeted) {
      if (
        greetingSize + chunk.length > READY.length ||
        !READY.subarray(greetingSize, greetingSize + chunk.length).equals(chunk)
      ) {
        close();
        return;
      }
      greetingSize += chunk.length;
      if (greetingSize === READY.length) {
        greeted = true;
        sendFrame?.();
      }
      return;
    }
    const newline = chunk.indexOf(10);
    bytes += chunk.length;
    if (
      !pending ||
      bytes > MAX_REPLY ||
      (newline >= 0 && newline !== chunk.length - 1)
    ) {
      close();
      return;
    }
    chunks.push(chunk);
    if (newline < 0) return;
    try {
      const value: unknown = JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(
          Buffer.concat(chunks).subarray(0, bytes - 1),
        ),
      );
      if (!Value.Check(Reply, value)) {
        close();
        return;
      }
      pending(value);
    } catch {
      close();
    }
  });

  return {
    isOpen: () => open && performance.now() < deadline,
    close,
    request(body, signal, initialKey): Promise<ApiReply> {
      if (
        !open ||
        performance.now() >= deadline ||
        pending ||
        signal.aborted ||
        (initialized
          ? initialKey !== undefined
          : !initialKey || initialKey.length < 1 || initialKey.length > 512)
      ) {
        initialKey?.fill(0);
        return Promise.resolve(unavailable);
      }
      const json = Buffer.from(
        JSON.stringify({ target: binding.id, body }),
        "utf8",
      );
      const offset = initialKey ? 2 + initialKey.length : 0;
      const frame = Buffer.alloc(offset + 4 + json.length);
      if (initialKey) {
        frame.writeUInt16BE(initialKey.length);
        frame.set(initialKey, 2);
        initialKey.fill(0);
      }
      frame.writeUInt32BE(json.length, offset);
      frame.set(json, offset + 4);
      initialized = true;
      return new Promise<ApiReply>((resolve) => {
        const timeout = setTimeout(close, 14_000);
        pending = (result) => {
          frame.fill(0);
          clearTimeout(timeout);
          signal.removeEventListener("abort", close);
          pending = undefined;
          sendFrame = undefined;
          chunks = [];
          bytes = 0;
          resolve(result);
        };
        sendFrame = () => {
          sendFrame = undefined;
          if (signal.aborted) close();
          else child.stdin.write(frame, () => frame.fill(0));
        };
        signal.addEventListener("abort", close, { once: true });
        if (signal.aborted) close();
        else if (greeted) sendFrame();
      });
    },
  };
}
