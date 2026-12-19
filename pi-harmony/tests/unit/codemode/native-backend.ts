import assert from "node:assert/strict";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "bun:test";
import { pinBackend } from "../../../src/codemode/native-backend.ts";

test.skipIf(process.platform !== "linux")(
  "backend verification distinguishes a replacement at the same path",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "harmony-backend-identity-"));
    const previous = process.env.HARMONY_BIN;
    const backend = join(dir, "backend");
    try {
      await writeFile(backend, "first local fixture");
      process.env.HARMONY_BIN = backend;
      const check = pinBackend(backend);
      assert.doesNotThrow(check);
      const replacement = join(dir, "replacement");
      await writeFile(replacement, "second local fixture");
      await rename(replacement, backend);
      assert.throws(check, /Harmony executable changed/u);
    } finally {
      if (previous === undefined) delete process.env.HARMONY_BIN;
      else process.env.HARMONY_BIN = previous;
      await rm(dir, { recursive: true, force: true });
    }
  },
);
