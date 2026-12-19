import { restrictedDelivery } from "../../../src/interaction/delivery.ts";
import assert from "node:assert/strict";
import { expect, test } from "bun:test";
import { fixtureModel } from "../../fixtures/pi.ts";
import { directReview, reviewPages } from "../../../src/interaction/review.ts";
import {
  cancelInteraction,
  type InteractionContext,
} from "../../../src/interaction/lifecycle.ts";

test("approval stays open without a UI deadline and requires an exact choice", async () => {
  const input = Promise.withResolvers<string>();
  const ctx: InteractionContext = {
    cwd: "/tmp",
    hasUI: true,
    ui: {
      select(_title, _options, opts) {
        assert.equal(opts?.timeout, undefined);
        assert.equal(opts?.signal?.aborted, false);
        return input.promise;
      },
    },
  };
  const decision = reviewPages(ctx, "Review", "Example", "Allow");
  const marker = Symbol();
  assert.equal(
    await Promise.race([
      decision,
      new Promise((resolve) => setTimeout(() => resolve(marker), 35)),
    ]),
    marker,
  );
  input.resolve("Allow");
  assert.equal(await decision, true);
});

test("cancellation discards a pending decision and releases a session", async () => {
  const first = Promise.withResolvers<string>();
  const second = Promise.withResolvers<string>();
  const replies = [first.promise, second.promise];
  let aborts = 0;
  const ctx: InteractionContext = {
    cwd: "/tmp",
    hasUI: true,
    abort() {
      aborts++;
    },
    ui: {
      async select() {
        return replies.shift();
      },
    },
  };
  const decision = reviewPages(ctx, "Review", "Example", "Allow");
  await Promise.resolve();
  await assert.rejects(
    reviewPages(ctx, "Review", "Second", "Allow"),
    /already pending/,
  );
  cancelInteraction(ctx);
  assert.equal(await decision, false);
  first.resolve("Allow");
  assert.equal(aborts, 1);
  const next = reviewPages(ctx, "Review", "Next", "Allow");
  await Promise.resolve();
  second.resolve("Allow");
  assert.equal(await next, true);
});

test("the caller cannot reply affirmatively after abort", async () => {
  const caller = new AbortController();
  const ctx: InteractionContext = {
    cwd: "/tmp",
    hasUI: true,
    ui: {
      async select() {
        caller.abort();
        return "Allow";
      },
    },
  };
  assert.equal(
    await reviewPages(ctx, "Review", "Example", "Allow", caller.signal),
    false,
  );
});

test("a reply from the previous branch is not an approval", async () => {
  let leaf = "before";
  const input = Promise.withResolvers<string>();
  const ctx: InteractionContext = {
    cwd: "/tmp",
    hasUI: true,
    sessionManager: { getLeafId: () => leaf },
    ui: {
      select: () => input.promise,
    },
  };
  const decision = reviewPages(ctx, "Review", "Example", "Allow");
  await Promise.resolve();
  leaf = "after";
  input.resolve("Allow");
  assert.equal(await decision, false);
});

test("delivery fences cannot survive a branch or destination reset", () => {
  let leaf = "a";
  const ctx = { sessionManager: { getLeafId: () => leaf } };
  const delivery = restrictedDelivery("marker", "withheld", () => true);
  const start = delivery.fence(ctx);
  expect(start()).toBe(true);
  leaf = "b";
  expect(start()).toBe(false);
  leaf = "a";
  delivery.clear(ctx);
  expect(start()).toBe(false);
  expect(delivery.fence(ctx)()).toBe(true);
});

test("changing the model invalidates a pending approval", async () => {
  const input = Promise.withResolvers<string>();
  const ctx: InteractionContext = {
    cwd: "/tmp",
    hasUI: true,
    model: fixtureModel("one", ["text"]),
    ui: {
      select: () => input.promise,
    },
  };
  const decision = reviewPages(ctx, "Review", "Example", "Allow");
  await Promise.resolve();
  ctx.model = fixtureModel("two", ["text"]);
  input.resolve("Allow");
  await assert.rejects(decision, /selected model changed/);
});

test("approval cannot skip unread pages or accept a choice that was not offered", async () => {
  const ctx: InteractionContext = {
    cwd: "/tmp",
    hasUI: true,
    ui: {
      async select() {
        return "Allow";
      },
    },
  };
  assert.equal(
    await reviewPages(ctx, "Review", "Line\n".repeat(9), "Allow"),
    false,
  );
  ctx.ui.select = async () => "unexpected";
  assert.equal(await reviewPages(ctx, "Review", "Line", "Allow"), false);
});

test("a direct review distinguishes dismissal from lifecycle cancellation", async () => {
  const review = directReview("Review interrupted.");
  const ctx: InteractionContext = {
    cwd: "/tmp",
    hasUI: true,
    ui: {
      async select() {
        return "Cancel";
      },
    },
  };
  assert.equal(await review(ctx, "Review", "Example", "Allow"), undefined);
  ctx.ui.select = async () => {
    cancelInteraction(ctx);
    return "Allow";
  };
  await assert.rejects(
    review(ctx, "Review", "Example", "Allow"),
    /Review interrupted/,
  );
});
