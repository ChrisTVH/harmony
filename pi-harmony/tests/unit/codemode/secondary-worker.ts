import assert from "node:assert/strict";
import { test } from "bun:test";
import { ForegroundWorker } from "../../../src/codemode/effects/secondary/secondary-worker.ts";

test("an ephemeral worker admits at most two sequential turns and never queues", async () => {
  const worker = new ForegroundWorker();
  const first = Promise.withResolvers<string>();
  const running = worker.ask(() => first.promise);
  await assert.rejects(
    worker.ask(async () => "must not start"),
    /busy/u,
  );
  first.resolve("first");
  assert.equal(await running, "first");
  assert.equal(await worker.ask(async () => "second"), "second");
  await assert.rejects(
    worker.ask(async () => "must not start"),
    /out of turns/u,
  );
  worker.close();
  worker.close();
  await assert.rejects(
    worker.ask(async () => "must not start"),
    /closed/u,
  );
});

test("closing a worker aborts its active signal and discards a late result", async () => {
  const worker = new ForegroundWorker();
  const late = Promise.withResolvers<string>();
  const active = Promise.withResolvers<AbortSignal>();
  const running = worker.ask((signal) => {
    active.resolve(signal);
    return late.promise;
  });
  const rejected = assert.rejects(running, /abort/iu);
  worker.close();
  assert.equal((await active.promise).aborted, true);
  late.resolve("must be withheld");
  await rejected;
  await assert.rejects(
    worker.ask(async () => "must not start"),
    /closed/u,
  );
});
