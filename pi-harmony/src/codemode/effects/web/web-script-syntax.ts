import { readFile } from "node:fs/promises";
import { QuickJS } from "quickjs-wasi";

export async function validateWebScriptSyntax(
  code: string,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  const wasm = await readFile(
    new URL(import.meta.resolve("quickjs-wasi/quickjs.wasm")),
  );
  const vm = await QuickJS.create({
    wasm,
    memoryLimit: 4 * 1024 * 1024,
    maxStackSize: 256 * 1024,
  });
  try {
    signal.throwIfAborted();
    // The same async body wrapper as Pi. Compile only; no user code or host calls run here.
    try {
      vm.compile("(async () => {" + code + "\n})", "harmony-web.js");
    } catch {
      throw new Error(
        "Could not compile JavaScript in Code Mode web request. Nothing was sent.",
      );
    }
  } finally {
    vm.dispose();
  }
}
