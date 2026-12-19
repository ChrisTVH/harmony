import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

const closed = { additionalProperties: false } as const;
const Count = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const NullableStatus = Type.Union([
  Type.Integer({ minimum: -2147483648, maximum: 2147483647 }),
  Type.Null(),
]);
const Shell = Type.Union([Type.Literal("bash"), Type.Literal("sh")]);
const ToolIdentity = Type.Optional(
  Type.String({ pattern: "^[a-f0-9]{64}(?![\\s\\S])" }),
);
const HomeTools = Type.Object(
  {
    bun: ToolIdentity,
    bunx: ToolIdentity,
    uv: ToolIdentity,
    uvx: ToolIdentity,
    ruff: ToolIdentity,
    cargo: ToolIdentity,
    rustc: ToolIdentity,
  },
  closed,
);
const ImportReceipt = Type.Object(
  {
    path: Type.String({ minLength: 1, maxLength: 228 }),
    bytes: Type.Integer({ minimum: 0, maximum: 8192 }),
    sha256: Type.String({ pattern: "^[a-f0-9]{64}(?![\\s\\S])" }),
  },
  closed,
);
export type TerminalImport = Static<typeof ImportReceipt>;
const ReviewTicket = Type.String({
  pattern: "^[0-9a-f]+-[0-9a-f]+-review-[0-9]+(?![\\s\\S])",
});
const TicketEnvelope = Type.Object({ ticket: ReviewTicket });
const Review = Type.Object(
  {
    shell: Shell,
    ticket: ReviewTicket,
    cwd: Type.String(),
    command: Type.String(),
    tty: Type.Boolean(),
    timeout_ms: Type.Integer({ minimum: 1, maximum: 600000 }),
    review_required: Type.Optional(Type.Boolean()),
    isolation: Type.Optional(
      Type.Object(
        {
          mode: Type.Literal("bubblewrap-v1"),
          toolchain: Type.Optional(Type.Literal("system")),
          scratch: Type.Optional(
            Type.Object(
              {
                path: Type.Literal("/tmp/harmony"),
                tmpfs_bytes: Type.Literal(32 * 1024 * 1024),
              },
              { additionalProperties: false },
            ),
          ),
          files: Type.Array(Type.String({ minLength: 1, maxLength: 512 }), {
            maxItems: 16,
          }),
          home_tools: Type.Optional(HomeTools),
          network_origins: Type.Optional(
            Type.Array(Type.String(), {
              minItems: 1,
              maxItems: 8,
              uniqueItems: true,
            }),
          ),
          stdout_capture: Type.Optional(Type.Literal(true)),
          imports: Type.Optional(
            Type.Array(ImportReceipt, { minItems: 1, maxItems: 4 }),
          ),
        },
        closed,
      ),
    ),
  },
  closed,
);
const Capability = Type.Object({
  terminal_review_lifetime: Type.Literal("connection"),
  terminal_isolation: Type.Optional(Type.Literal("bubblewrap-v1")),
  terminal_toolchain: Type.Optional(Type.Literal("system-v1")),
});
const Files = Type.Array(Type.String({ minLength: 1, maxLength: 512 }), {
  maxItems: 16,
});
const State = Type.Union([
  Type.Literal("running"),
  Type.Literal("stopping"),
  Type.Literal("exited"),
  Type.Literal("cancelled"),
  Type.Literal("timed_out"),
]);
const InputStatus = Type.Union([
  Type.Literal("none"),
  Type.Literal("closed"),
  Type.Literal("would_block"),
  Type.Literal("queued"),
  Type.Literal("eof_queued"),
  Type.Literal("sent"),
]);
const Session = {
  session_id: Type.String({ pattern: "^[0-9a-f]+-[0-9a-f]+-[0-9]+$" }),
  state: State,
};
const CompletionStatus = Type.Object(
  { ...Session, exit_code: NullableStatus, signal: NullableStatus },
  closed,
);
const TerminalJobsCapability = Type.Object({
  operations: Type.Array(Type.Object({ operation: Type.String() })),
});
const Redacted = Type.Object(
  { ...Session, output_redacted: Type.Literal(true) },
  closed,
);
const Snapshot = Type.Object(
  {
    ...Session,
    exit_code: NullableStatus,
    signal: NullableStatus,
    output: Type.String(),
    more_output: Type.Boolean(),
    dropped_bytes: Count,
    bytes_written: Count,
    input_status: InputStatus,
    bytes_accepted: Count,
    pending_input_bytes: Count,
    discarded_input_bytes: Count,
  },
  closed,
);
export type TerminalStatus = Static<typeof CompletionStatus>;
export type TerminalResult = Static<typeof Redacted> | Static<typeof Snapshot>;
export interface ExpectedReview {
  shell: Static<typeof Shell>;
  command: string;
  tty: boolean;
  timeout_ms: number;
  cwd: string;
  isolatedFiles?: string[];
  toolchain?: "system";
  networkOrigins?: readonly string[];
  imports?: readonly TerminalImport[];
  capture?: true;
}

export function supportsTerminalReview(
  value: unknown,
  isolated = false,
  toolchain?: "system",
): boolean {
  return (
    Value.Check(Capability, value) &&
    (!isolated || value.terminal_isolation === "bubblewrap-v1") &&
    (toolchain === undefined ||
      (isolated && value.terminal_toolchain === "system-v1"))
  );
}

export function supportsStdoutCapture(value: unknown): boolean {
  return (
    Value.Check(TerminalJobsCapability, value) &&
    value.operations.some((item) => item.operation === "terminal.take_stdout")
  );
}

const CapturedStdout = Type.Union([
  Type.Object(
    {
      session_id: Session.session_id,
      status: Type.Literal("ready"),
      text: Type.String({ maxLength: 8192 }),
    },
    closed,
  ),
  Type.Object(
    {
      session_id: Session.session_id,
      status: Type.Union([
        Type.Literal("pending"),
        Type.Literal("unavailable"),
        Type.Literal("unsuccessful"),
        Type.Literal("oversized"),
        Type.Literal("incomplete"),
        Type.Literal("invalid_text"),
      ]),
    },
    closed,
  ),
]);

export function parseCapturedStdout(
  value: unknown,
  id: string,
): Static<typeof CapturedStdout> {
  if (
    !Value.Check(CapturedStdout, value) ||
    value.session_id !== id ||
    (value.status === "ready" &&
      (Buffer.byteLength(value.text) > 8192 || value.text.includes("\0")))
  ) {
    throw new Error("Invalid captured stdout. No scratch artifact was saved.");
  }
  return value;
}

export function supportsTerminalJobs(value: unknown): boolean {
  if (!Value.Check(TerminalJobsCapability, value)) return false;
  const operations = new Set(
    value.operations.map((capability) => capability.operation),
  );
  return operations.has("terminal.status") && operations.has("terminal.stop");
}

export function parseTerminalStatus(
  value: unknown,
  id: string,
): TerminalStatus {
  if (Value.Check(CompletionStatus, value) && value.session_id === id)
    return value;
  throw new Error("Invalid terminal status response.");
}

export function parseTerminalStop(
  value: unknown,
  id: string,
): Static<typeof Redacted> {
  if (
    Value.Check(Redacted, value) &&
    value.session_id === id &&
    value.state !== "running"
  )
    return value;
  throw new Error("Invalid terminal stop response.");
}

export function parseTerminalFiles(
  input: string | undefined,
): string[] | undefined {
  try {
    const value: unknown = JSON.parse(input ?? "[]");
    if (Value.Check(Files, value)) return value;
  } catch {
    /* A missing or invalid declaration has no file list. */
  }
  return undefined;
}

export function terminalReviewTicket(value: unknown): string | undefined {
  if (Value.Check(TicketEnvelope, value) && Object.hasOwn(value, "ticket"))
    return value.ticket;
}

export function parseTerminalReview(
  value: unknown,
  expected: ExpectedReview,
): Static<typeof Review> {
  const invalid = () =>
    new Error("Invalid terminal review. No command was started.");
  if (
    !Value.Check(Review, value) ||
    JSON.stringify(value.isolation?.files) !==
      JSON.stringify(expected.isolatedFiles) ||
    value.isolation?.toolchain !== expected.toolchain ||
    (value.isolation?.home_tools !== undefined &&
      expected.toolchain !== "system") ||
    JSON.stringify(value.isolation?.network_origins) !==
      JSON.stringify(expected.networkOrigins) ||
    (expected.networkOrigins !== undefined &&
      (expected.toolchain !== "system" || value.review_required !== true)) ||
    value.cwd !== expected.cwd ||
    value.command !== expected.command ||
    value.shell !== expected.shell ||
    value.tty !== expected.tty ||
    value.timeout_ms !== expected.timeout_ms
  )
    throw invalid();

  const actual = value.isolation?.imports ?? [];
  const requested = expected.imports ?? [];
  if (
    value.isolation?.stdout_capture !== expected.capture ||
    actual.length !== requested.length ||
    ((actual.length > 0 || expected.capture) &&
      value.review_required !== true) ||
    actual.some((item, i) => {
      const known = requested[i];
      return (
        !known ||
        item.path !== known.path ||
        item.bytes !== known.bytes ||
        item.sha256 !== known.sha256
      );
    })
  )
    throw invalid();
  return value;
}

export function parseTerminalResult(
  value: unknown,
  inputBytes: number,
  session?: string,
): TerminalResult {
  const matchesSession = (id: string): boolean =>
    session === undefined || session === id;
  if (Value.Check(Redacted, value) && matchesSession(value.session_id))
    return value;
  if (
    Value.Check(Snapshot, value) &&
    matchesSession(value.session_id) &&
    value.bytes_written <= value.bytes_accepted &&
    (value.bytes_accepted === 0 || value.bytes_accepted === inputBytes)
  )
    return value;
  throw new Error(
    "Invalid Harmony terminal result. Request outcome is unknown; check the session before retrying.",
  );
}
