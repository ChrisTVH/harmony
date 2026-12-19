import { setTimeout as delay } from "node:timers/promises";
import type { TerminalClient } from "./client.ts";
import {
  parseCapturedStdout,
  parseTerminalStatus,
  type TerminalResult,
} from "./schema.ts";

export const CAPTURE_TIMEOUT = 10_000;

/** Keep the artifact path and payload separate from the ordinary terminal output. */
export async function collectScratchArtifact(
  connection: Pick<TerminalClient, "request">,
  started: TerminalResult,
  path: string,
  save: (text: string, assertCurrent: () => void) => Promise<void>,
  timeout: number,
  assertCurrent: () => void,
  signal?: AbortSignal,
) {
  const receipt = (status: string) => ({ path, status });
  if ("output_redacted" in started)
    return { result: started, receipt: receipt("unavailable") };
  const until = performance.now() + timeout + 750;
  const id = started.session_id;
  const session = { session_id: id };
  const getStatus = async () =>
    parseTerminalStatus(
      await connection.request(
        "terminal.status",
        session,
        signal,
        assertCurrent,
      ),
      id,
    );
  let status = await getStatus();
  while (
    (status.state === "running" || status.state === "stopping") &&
    performance.now() < until
  ) {
    await delay(40, undefined, { signal });
    status = await getStatus();
  }
  const result = { ...started, ...status, output: "" };
  if (status.state === "running" || status.state === "stopping") {
    // Do not turn a timed-out foreground save into a background import.
    return { result, receipt: receipt("not_saved") };
  }
  const captured = parseCapturedStdout(
    await connection.request(
      "terminal.take_stdout",
      session,
      signal,
      assertCurrent,
    ),
    id,
  );
  assertCurrent();
  if (captured.status !== "ready")
    return { result, receipt: receipt(captured.status) };
  if (
    status.state !== "exited" ||
    status.exit_code !== 0 ||
    status.signal !== null
  ) {
    throw new Error("Terminal completion did not match the scratch artifact.");
  }
  try {
    await save(captured.text, assertCurrent);
    return { result, receipt: receipt("saved") };
  } catch {
    assertCurrent();
    return { result, receipt: receipt("not_saved") };
  }
}
