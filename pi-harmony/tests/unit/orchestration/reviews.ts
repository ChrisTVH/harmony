import assert from "node:assert/strict";
import { test } from "bun:test";
import { ChildReviews } from "../../../src/agents/coordination/reviews.ts";

test("a queued descendant review is not shown if its authority has been withdrawn", async () => {
  const reviews = new ChildReviews();
  const job = new AbortController();
  let allowed = true;
  const pending = reviews.request(
    "leaf",
    "Reviewed synthetic report",
    job.signal,
    async () => allowed,
  );
  allowed = false;
  assert.equal(
    await reviews.show("leaf", async () =>
      assert.fail("A stale review must not display its body."),
    ),
    true,
  );
  assert.equal(await pending, false);
  assert.equal(await reviews.show("leaf", async () => true), false);
});

test("a descendant approval is rejected if permission is lost while it is visible", async () => {
  const reviews = new ChildReviews();
  const job = new AbortController();
  let allowed = true;
  const pending = reviews.request(
    "leaf",
    "Reviewed synthetic task",
    job.signal,
    async () => allowed,
  );
  assert.equal(
    await reviews.show("leaf", async (body) => {
      assert.equal(body, "Reviewed synthetic task");
      allowed = false;
      return true;
    }),
    true,
  );
  assert.equal(await pending, false);
});

test("an aborted review cannot be accepted while its authorization check is pending", async () => {
  const reviews = new ChildReviews();
  const job = new AbortController();
  const authorizing = Promise.withResolvers<void>();
  const allow = Promise.withResolvers<boolean>();
  const pending = reviews.request(
    "leaf",
    "Reviewed synthetic task",
    job.signal,
    () => {
      authorizing.resolve();
      return allow.promise;
    },
  );
  const shown = reviews.show("leaf", async () =>
    assert.fail("An aborted review must not display its body."),
  );
  await authorizing.promise;
  job.abort();
  assert.equal(await pending, false);
  allow.resolve(true);
  assert.equal(await shown, true);
});
