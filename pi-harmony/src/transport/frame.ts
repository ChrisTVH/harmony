import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

export const MAX_LINE_BYTES = 64 * 1024;
export const RESPONSE_TOO_LARGE = "Harmony response exceeds 65536 bytes.";

const ErrorBody = Type.Object(
  {
    code: Type.String(),
    message: Type.String(),
    data: Type.Optional(Type.Unknown()),
  },
  { additionalProperties: false },
);
const Success = Type.Object(
  {
    id: Type.String(),
    status: Type.Literal("ok"),
    result: Type.Unknown(),
  },
  { additionalProperties: false },
);
const Failure = Type.Object(
  {
    id: Type.String(),
    status: Type.Literal("error"),
    error: ErrorBody,
  },
  { additionalProperties: false },
);
const RetryData = Type.Object({
  retry_after_seconds: Type.Integer({
    minimum: 0,
    maximum: Number.MAX_SAFE_INTEGER,
  }),
});

type Response = Static<typeof Success> | Static<typeof Failure>;
type Decoded = Response | { status: "invalid" } | { status: "oversized" };

export class HarmonyError extends Error {
  constructor(
    readonly id: string,
    readonly code: string,
    message: string,
    readonly retryAfterSeconds?: number,
    readonly data?: unknown,
  ) {
    super(`${code}: ${message}`);
    this.name = "HarmonyError";
  }
}

/** Build a public error without forwarding backend payloads or private diagnostics. */
export function publicTransportError(message: string, reason: string): Error {
  return new Error(message, { cause: reason });
}

export function encodeRequest(
  id: string,
  operation: string,
  params: unknown,
  requirePolicy: boolean,
  label: string,
  errorId = id,
): string {
  const line = JSON.stringify({
    id,
    version: 1,
    operation,
    params,
    require_policy: requirePolicy ? true : undefined,
  });
  if (Buffer.byteLength(line, "utf8") > MAX_LINE_BYTES) {
    throw new HarmonyError(
      errorId,
      "limit_exceeded",
      `${label} request exceeds 65536 bytes.`,
    );
  }
  return line + "\n";
}

/** Decode one frame without its delimiter. The payload remains unknown to the transport. */
export function decodeResponse(bytes: Buffer, expectedId: string): Decoded {
  if (bytes.length > MAX_LINE_BYTES) return { status: "oversized" };
  if (bytes.includes(10)) return { status: "invalid" };
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return { status: "invalid" };
  }
  if (
    Value.Check(Success, value) &&
    value.id === expectedId &&
    Object.hasOwn(value, "result")
  )
    return value;
  if (Value.Check(Failure, value) && value.id === expectedId) return value;
  return { status: "invalid" };
}

export function responseError(
  id: string,
  body: Static<typeof ErrorBody>,
): HarmonyError {
  const retry = Value.Check(RetryData, body.data)
    ? body.data.retry_after_seconds
    : undefined;
  return new HarmonyError(id, body.code, body.message, retry, body.data);
}
