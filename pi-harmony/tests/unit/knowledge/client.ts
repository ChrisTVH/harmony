import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "bun:test";
import {
  projectRequest,
  reviewedMaintenanceRequest,
  type Launch,
} from "../../../src/knowledge/client.ts";
import type { DelegationWorkspace } from "../../../src/agents/delegation/workspace.ts";
import { MutationOutcomeUnknown } from "../../../src/transport/request.ts";

test("Knowledge mutation receipt deadlines release Pi without killing local writers", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "harmony-knowledge-receipt-"));
  try {
    const binary = join(cwd, "writer");
    const marker = join(cwd, "finished");
    await writeFile(
      binary,
      `#!${process.execPath}
import { createInterface } from "node:readline";
const lines = createInterface({ input: process.stdin });
const iterator = lines[Symbol.asyncIterator]();
const first = await iterator.next();
const request = JSON.parse(first.value);
if (process.argv.includes("--operator-knowledge-maintenance")) {
  console.log(JSON.stringify({ok:{preview:{},challenge:"a".repeat(64)}}));
  await iterator.next();
}
if (request.action === "overflow") {
  for (let i = 0; i < 48; ++i) {
    await new Promise((resolve, reject) => process.stdout.write("x".repeat(32_768),
      error => error ? reject(error) : resolve()));
  }
}
await Bun.sleep(180);
await Bun.write(${JSON.stringify(marker)}, request.action === "overflow" ? "overflow" : process.argv.at(-1));
console.log(JSON.stringify({ok:{saved:true}}));
lines.close();
`,
      { mode: 0o700 },
    );
    const scope = { cwd } as DelegationWorkspace;
    const launch: Launch = { binary, root: cwd, home: cwd, rules: "{}" };
    async function finished(expected: string) {
      for (let i = 0; i < 100; ++i) {
        const value = await readFile(marker, "utf8").catch(() => undefined);
        if (value === expected) return;
        await Bun.sleep(10);
      }
      assert.fail("The dispatched writer did not finish.");
    }
    await assert.rejects(
      projectRequest(
        launch,
        scope,
        "notepad",
        { action: "create" },
        undefined,
        undefined,
        25,
      ),
      MutationOutcomeUnknown,
    );
    await finished("--operator-knowledge");
    let confirmed = false;
    await assert.rejects(
      reviewedMaintenanceRequest(
        launch,
        scope,
        { action: "preview" },
        undefined,
        async () => {
          // The receipt deadline must not include time spent in the operator review.
          await Bun.sleep(60);
          confirmed = true;
          return true;
        },
        25,
      ),
      MutationOutcomeUnknown,
    );
    assert.equal(confirmed, true);
    await finished("--operator-knowledge-maintenance");
    await assert.rejects(
      reviewedMaintenanceRequest(
        launch,
        scope,
        { action: "overflow" },
        undefined,
        async () => true,
        4000,
      ),
      MutationOutcomeUnknown,
    );
    assert.notEqual(
      await readFile(marker, "utf8"),
      "overflow",
      "The capped receipt must not wait for the writer.",
    );
    await finished("overflow");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
