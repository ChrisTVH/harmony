import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { gunzipSync, gzipSync } from "node:zlib";
import { Intrinsics, QuickJS } from "quickjs-wasi";
import { MAX_CHECKPOINT, type Snapshot } from "../repl/lexical-protocol.ts";

const MAX_MEMORY_IMAGE = 8 * 1024 * 1024;

export async function openCheckpointVm(
  snapshot: Snapshot | undefined,
  deadline: number,
  kind = "lexical",
): Promise<{ vm: QuickJS; engine: string }> {
  const wasm = await readFile(
    new URL(import.meta.resolve("quickjs-wasi/quickjs.wasm")),
  );
  const engine = createHash("sha256")
    .update(`harmony-${kind}-v1:quickjs-wasi-3.6.2:`)
    .update(wasm)
    .digest("hex");
  const opts = {
    wasm,
    memoryLimit: 4 * 1024 * 1024,
    maxStackSize: 256 * 1024,
    intrinsics: Intrinsics.ALL & ~Intrinsics.PROMISE,
    timezoneOffset: 0,
    interruptHandler: () => performance.now() >= deadline,
  };
  if (!snapshot) return { vm: await QuickJS.create(opts), engine };
  if (snapshot.engine !== engine)
    throw new Error("Incompatible checkpoint engine.");
  const bytes = gunzipSync(Buffer.from(snapshot.encoded, "base64"), {
    maxOutputLength: MAX_MEMORY_IMAGE,
  });
  const decoded = QuickJS.deserializeSnapshot(bytes);
  if (decoded.extensions.length !== 0)
    throw new Error("Checkpoints cannot load VM extensions.");
  return { vm: await QuickJS.restore(decoded, opts), engine };
}

export function captureCheckpoint(
  vm: QuickJS,
  engine: string,
): Snapshot | undefined {
  vm.runGC();
  const bytes = QuickJS.serializeSnapshot(vm.snapshot());
  if (bytes.length > MAX_MEMORY_IMAGE) return;
  const encoded = gzipSync(bytes, { level: 1 }).toString("base64");
  if (encoded.length <= MAX_CHECKPOINT) return { engine, encoded };
}
