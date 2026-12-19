import assert from "node:assert/strict";
import { test } from "bun:test";
import {
  hasLegacyTerminalOutput,
  POLICY_CHANGED,
  RESERVED_OUTPUT,
} from "../../../src/terminal/delivery.ts";
import {
  parseTerminalResult,
  parseTerminalReview,
  parseTerminalStatus,
  parseTerminalStop,
  supportsTerminalJobs,
  supportsTerminalReview,
} from "../../../src/terminal/schema.ts";

test("terminal control acknowledgments match the expected review and session", () => {
  const expected = {
    cwd: "/work",
    command: "printf fixture",
    shell: "sh",
    tty: false,
    timeout_ms: 100,
  } as const;
  const review = { ...expected, ticket: "a-b-review-1" };
  assert.deepEqual(parseTerminalReview(review, expected), review);
  assert.throws(
    () => parseTerminalReview({ ...review, cwd: "/different" }, expected),
    /No command was started/,
  );
  assert.throws(
    () => parseTerminalReview({ ...review, shell: "bash" }, expected),
    /No command was started/,
  );
  assert.equal(
    supportsTerminalReview({ terminal_review_lifetime: "connection" }),
    true,
  );
  assert.equal(
    supportsTerminalReview({ terminal_review_lifetime: true }),
    false,
  );

  const session = { session_id: "a-b-2", state: "running" };
  const redacted = { ...session, output_redacted: true };
  assert.deepEqual(parseTerminalResult(redacted, 0, "a-b-2"), redacted);
  assert.throws(
    () => parseTerminalResult({ ...redacted, output: "not authorized" }, 0),
    /outcome is unknown/,
  );
  assert.throws(
    () => parseTerminalResult(redacted, 0, "a-b-3"),
    /outcome is unknown/,
  );

  const snapshot = {
    ...session,
    exit_code: null,
    signal: null,
    output: "",
    more_output: false,
    dropped_bytes: 0,
    bytes_written: 1,
    input_status: "queued",
    bytes_accepted: 4,
    pending_input_bytes: 3,
    discarded_input_bytes: 0,
  };
  assert.deepEqual(parseTerminalResult(snapshot, 4, "a-b-2"), snapshot);
  assert.throws(() => parseTerminalResult(snapshot, 5), /outcome is unknown/);
  assert.throws(
    () => parseTerminalResult({ ...snapshot, bytes_written: 5 }, 4),
    /outcome is unknown/,
  );
  assert.throws(
    () => parseTerminalResult({ ...snapshot, state: "unknown" }, 4),
    /outcome is unknown/,
  );
});

test("system tools require a matching isolated capability and attestation", () => {
  const capability = {
    terminal_review_lifetime: "connection",
    terminal_isolation: "bubblewrap-v1",
  };
  assert.equal(supportsTerminalReview(capability, true, "system"), false);
  const withSystem = { ...capability, terminal_toolchain: "system-v1" };
  assert.equal(supportsTerminalReview(withSystem, false, "system"), false);
  assert.equal(supportsTerminalReview(withSystem, true, "system"), true);
  const expected = {
    shell: "sh" as const,
    cwd: "/work",
    command: "printf fixture",
    tty: false,
    timeout_ms: 100,
    isolatedFiles: [],
  };
  const { isolatedFiles: files, ...fields } = expected;
  const minimal = {
    ...fields,
    ticket: "a-b-review-1",
    isolation: { mode: "bubblewrap-v1", files },
  };
  const system = {
    ...minimal,
    isolation: { ...minimal.isolation, toolchain: "system" },
  };
  const requested = { ...expected, toolchain: "system" as const };
  assert.deepEqual(parseTerminalReview(system, requested), system);
  for (const home_tools of [
    { bun: "a".repeat(64), cargo: "b".repeat(64) },
    { uv: "0".repeat(64) },
  ]) {
    const attested = {
      ...system,
      isolation: { ...system.isolation, home_tools },
    };
    assert.deepEqual(parseTerminalReview(attested, requested), attested);
    assert.throws(() =>
      parseTerminalReview(
        { ...minimal, isolation: { ...minimal.isolation, home_tools } },
        expected,
      ),
    );
  }
  for (const home_tools of [
    { unexpected: "a".repeat(64) },
    { bun: "invalid" },
  ]) {
    assert.throws(() =>
      parseTerminalReview(
        { ...system, isolation: { ...system.isolation, home_tools } },
        requested,
      ),
    );
  }
  assert.throws(
    () => parseTerminalReview(system, expected),
    /No command was started/,
  );
  assert.throws(
    () => parseTerminalReview(minimal, requested),
    /No command was started/,
  );
});

test("isolated review requires a matching runtime and exact exposed file list", () => {
  const capability = { terminal_review_lifetime: "connection" };
  assert.equal(supportsTerminalReview(capability, true), false);
  assert.equal(
    supportsTerminalReview(
      { ...capability, terminal_isolation: "bubblewrap-v1" },
      true,
    ),
    true,
  );
  const plain = {
    shell: "sh" as const,
    tty: false,
    cwd: "/p",
    command: "cat note.txt",
    timeout_ms: 100,
  };
  const review = {
    shell: plain.shell,
    tty: plain.tty,
    cwd: plain.cwd,
    command: plain.command,
    timeout_ms: plain.timeout_ms,
    ticket: "ab-12-review-1",
  };
  const expected = { ...plain, isolatedFiles: ["note.txt"] };
  assert.throws(
    () => parseTerminalReview(review, expected),
    /No command was started/,
  );
  assert.throws(() =>
    parseTerminalReview(
      { ...review, isolation: { mode: "bubblewrap-v1", files: ["secret"] } },
      expected,
    ),
  );
  assert.doesNotThrow(() =>
    parseTerminalReview(
      { ...review, isolation: { mode: "bubblewrap-v1", files: ["note.txt"] } },
      expected,
    ),
  );
});

test("terminal background notices require a status-only response for the exact session", () => {
  const status = {
    session_id: "a-b-2",
    state: "exited",
    exit_code: 7,
    signal: null,
  };
  assert.deepEqual(parseTerminalStatus(status, "a-b-2"), status);
  assert.throws(
    () => parseTerminalStatus({ ...status, output: "untrusted" }, "a-b-2"),
    /Invalid terminal status/,
  );
  assert.throws(
    () => parseTerminalStatus(status, "a-b-3"),
    /Invalid terminal status/,
  );
  const cap = {
    operations: [
      { operation: "terminal.status" },
      { operation: "terminal.stop" },
    ],
  };
  const stop = {
    session_id: "a-b-2",
    state: "stopping",
    output_redacted: true,
  };
  assert.deepEqual(parseTerminalStop(stop, "a-b-2"), stop);
  assert.throws(
    () => parseTerminalStop({ ...stop, state: "running" }, "a-b-2"),
    /Invalid terminal stop/,
  );
  assert.throws(
    () => parseTerminalStop({ ...stop, output: "untrusted" }, "a-b-2"),
    /Invalid terminal stop/,
  );
  assert.ok(supportsTerminalJobs(cap));
  assert.equal(supportsTerminalJobs({ ...cap, operations: [] }), false);
  assert.equal(supportsTerminalJobs({ operations: "terminal.status" }), false);
  for (const text of [POLICY_CHANGED, RESERVED_OUTPUT]) {
    const result = {
      role: "toolResult",
      toolName: "harmony_write_stdin",
      isError: true,
      content: [{ type: "text", text }],
      details: {},
    };
    assert.equal(hasLegacyTerminalOutput(result), false);
    assert.equal(
      hasLegacyTerminalOutput({
        ...result,
        content: [{ type: "text", text: text + " output" }],
      }),
      true,
    );
  }
});

test("scratch imports require exact content digests, complete paths and mandatory review", () => {
  const plain = {
    shell: "sh" as const,
    tty: false,
    cwd: "/p",
    command: "cat fixture",
    timeout_ms: 100,
  };
  const item = { path: "fixture", bytes: 3, sha256: "0".repeat(64) };
  const expected = { ...plain, isolatedFiles: [], imports: [item] };
  const isolation = { mode: "bubblewrap-v1", files: [], imports: [item] };
  const review = {
    ...plain,
    ticket: "ab-12-review-1",
    review_required: true,
    isolation,
  };
  assert.doesNotThrow(() => parseTerminalReview(review, expected));
  assert.throws(
    () => parseTerminalReview({ ...review, review_required: false }, expected),
    /No command was started/,
  );
  assert.throws(
    () =>
      parseTerminalReview(
        {
          ...review,
          isolation: {
            ...isolation,
            imports: [{ ...item, sha256: "1".repeat(64) }],
          },
        },
        expected,
      ),
    /No command was started/,
  );
  assert.throws(
    () => parseTerminalReview(review, { ...expected, imports: [] }),
    /No command was started/,
  );
});
