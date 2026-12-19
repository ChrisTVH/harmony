import { startBroker, type BrokerTarget } from "../broker.ts";
import { PROBE_FLAG } from "../contract.ts";

export async function deliverProbe(
  target: BrokerTarget,
  bytes: Uint8Array,
  signal: AbortSignal,
): Promise<boolean> {
  signal.throwIfAborted();
  return new Promise((resolve) => {
    const child = startBroker(
      target,
      [PROBE_FLAG],
      AbortSignal.any([signal, AbortSignal.timeout(5000)]),
    );
    const expected = Buffer.from("verified\n");
    let length = 0;
    let valid = true;
    child.stdout.on("data", (chunk: Buffer) => {
      for (const byte of chunk) {
        if (expected[length++] !== byte) {
          valid = false;
          child.kill("SIGKILL");
          break;
        }
      }
    });
    child.once("error", () => resolve(false));
    child.stdin.once("error", () => {
      valid = false;
    });
    child.once("close", (code) =>
      resolve(
        valid && code === 0 && length === expected.length && !signal.aborted,
      ),
    );
    child.stdin.end(bytes);
  });
}
