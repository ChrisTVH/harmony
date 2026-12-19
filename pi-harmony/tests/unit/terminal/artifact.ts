import assert from "node:assert/strict";
import { test } from "bun:test";
import { collectScratchArtifact } from "../../../src/terminal/artifact.ts";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { TerminalJobs } from "../../../src/terminal/jobs.ts";
import { TerminalClient } from "../../../src/terminal/client.ts";

const session_id = "a-b-1";
const started = {
  session_id,
  state: "exited",
  exit_code: 0,
  signal: null,
  output: "mixed output",
  more_output: false,
  dropped_bytes: 0,
  bytes_written: 0,
  input_status: "none",
  bytes_accepted: 0,
  pending_input_bytes: 0,
  discarded_input_bytes: 0,
} as const;
const destination = "/tmp/harmony/result.txt";
const check = () => {};

test("only a complete successful session can publish captured stdout", async () => {
  let saved: string | undefined;
  const fixture = (exit_code: number) => ({
    async request(operation: string) {
      if (operation === "terminal.status")
        return { session_id, state: "exited", exit_code, signal: null };
      return { session_id, status: "ready", text: "synthetic text" };
    },
  });
  const save = async (text: string) => {
    saved = text;
  };
  await assert.rejects(
    collectScratchArtifact(fixture(1), started, destination, save, 1, check),
    /did not match/,
  );
  assert.equal(saved, undefined);
  const result = await collectScratchArtifact(
    fixture(0),
    started,
    destination,
    save,
    1,
    check,
  );
  assert.equal(saved, "synthetic text");
  assert.deepEqual(result.receipt, { path: destination, status: "saved" });
  assert.ok("output" in result.result);
  assert.equal(result.result.output, "");
});

test("failed preparation discards an allocated ticket without running it", async () => {
  const calls: string[] = [];
  class Fixture extends TerminalClient {
    override async request(
      operation: string,
      params: unknown,
    ): Promise<unknown> {
      calls.push(operation);
      if (operation === "terminal.prepare")
        return {
          cwd: "/work",
          command: "different command",
          shell: "sh",
          tty: false,
          timeout_ms: 100,
          ticket: "a-b-review-7",
        };
      assert.deepEqual(params, { ticket: "a-b-review-7" });
      return { discarded: true };
    }
  }
  await assert.rejects(
    new Fixture("/work", "/work").prepareReviewed(
      {},
      {
        cwd: "/work",
        command: "expected command",
        shell: "sh",
        tty: false,
        timeout_ms: 100,
      },
      check,
    ),
    /No command was started/,
  );
  assert.deepEqual(calls, ["terminal.prepare", "terminal.discard_prepared"]);
});

test("an observation failure keeps the authorized stop control without polling again", async () => {
  const calls: string[] = [];
  const notice = Promise.withResolvers<void>();
  class Fixture extends TerminalClient {
    override async request(
      operation: string,
      params: unknown,
      _signal?: AbortSignal,
      authorize?: () => void,
    ): Promise<unknown> {
      authorize?.();
      calls.push(operation);
      assert.deepEqual(params, { session_id });
      if (operation === "terminal.status")
        throw new Error("Observation unavailable.");
      assert.equal(operation, "terminal.stop");
      return { session_id, state: "stopping", output_redacted: true };
    }
  }
  let allowed = true;
  const ctx = {
    hasUI: true,
    isIdle: () => true,
    ui: {
      setWidget() {},
      notify(message: string) {
        if (message.includes("Status unavailable")) notice.resolve();
      },
    },
  } as unknown as ExtensionContext;
  const jobs = new TerminalJobs(
    new Fixture("/work", "/work"),
    { appendEntry() {} },
    () => 1,
    () => true,
    () => true,
    async () => {},
  );
  try {
    jobs.track(
      { ...started, state: "running", exit_code: null },
      ctx,
      60_000,
      () => allowed,
    );
    await notice.promise;
    assert.deepEqual(jobs.stopChoices(), [{ value: "1", label: "#1" }]);
    allowed = false;
    assert.deepEqual(jobs.stopChoices(), []);
    allowed = true;
    await jobs.stop("1", ctx);
    assert.deepEqual(calls, ["terminal.status", "terminal.stop"]);
    assert.deepEqual(jobs.stopChoices(), []);
  } finally {
    jobs.clear();
  }
});
