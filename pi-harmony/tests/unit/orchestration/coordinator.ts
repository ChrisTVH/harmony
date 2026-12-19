import assert from "node:assert/strict";
import { test } from "bun:test";
import {
  PrimaryCoordinator,
  type BranchBinding,
  type PrimaryChildHost,
} from "../../../src/agents/coordination/coordinator.ts";

const binding: BranchBinding = {
  session: "root-session",
  branch: "approved-branch",
  workspaceRevision: "workspace:1",
  authorityRevision: "policy:1",
  recipient: "root-model",
};
const assignment = {
  child: "review-notes",
  profileRevision: "child:1",
  recipient: "child-model",
  task: "Summarize the note",
  inputs: [{ resource: "public.txt", revision: "bytes:1", text: "original" }],
};

function fixture(overrides: Partial<PrimaryChildHost> = {}): {
  coordinator: PrimaryCoordinator;
  setBinding: (next: BranchBinding) => void;
} {
  let live = binding;
  const coordinator = new PrimaryCoordinator(binding, {
    current: () => live,
    approve: async () => true,
    authorize: async () => true,
    run: async () => "verified report",
    ...overrides,
  });
  return {
    coordinator,
    setBinding: (next) => {
      live = next;
    },
  };
}

async function drain(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

test("each assignment gets an immutable preview and an independent one-shot report", async () => {
  const seen: string[] = [];
  const { coordinator } = fixture({
    approve: async (preview) => {
      assert.ok(Object.isFrozen(preview.assignment.inputs[0]));
      return true;
    },
    run: async (preview) => {
      seen.push(preview.assignment.inputs[0]?.text ?? "");
      return preview.assignment.task;
    },
  });
  const input = structuredClone(assignment);
  const first = coordinator.open(input);
  const second = coordinator.open({ ...assignment, task: "Separate task" });
  assert.equal(first.phase, "awaiting_approval");
  assert.notEqual(first.id, second.id);
  if (input.inputs[0]) input.inputs[0].text = "changed";
  assert.throws(() => coordinator.open(assignment), /capacity/);
  await drain();
  assert.deepEqual(seen, ["original", "original"]);
  const replies = await Promise.all([
    coordinator.follow(first.id),
    coordinator.follow(first.id),
  ]);
  assert.deepEqual(
    replies
      .filter((reply) => reply.phase === "report")
      .map((reply) => reply.text),
    [assignment.task],
  );
  assert.deepEqual(await coordinator.follow(second.id), {
    id: second.id,
    child: assignment.child,
    phase: "report",
    text: "Separate task",
  });
});

test("a stale branch or denied dispatch never reaches the runner", async () => {
  const approval = Promise.withResolvers<boolean>();
  let runs = 0;
  const f = fixture({
    approve: () => approval.promise,
    run: async () => {
      runs++;
      return "unexpected";
    },
  });
  const job = f.coordinator.open(assignment);
  f.setBinding({ ...binding, branch: "another-branch" });
  approval.resolve(true);
  await drain();
  assert.equal(runs, 0);
  await assert.rejects(() => f.coordinator.follow(job.id), /not available/);
  const denied = fixture({
    authorize: async () => false,
    run: async () => {
      runs++;
      return "unexpected";
    },
  });
  const second = denied.coordinator.open(assignment);
  await drain();
  assert.equal((await denied.coordinator.follow(second.id)).phase, "cancelled");
  assert.equal(runs, 0);
});

test("stop propagates cancellation and discards late results without freeing a live slot early", async () => {
  const pending = Promise.withResolvers<string>();
  const cancelled: boolean[] = [];
  const { coordinator } = fixture({
    run: async (_preview, signal) => {
      signal.addEventListener("abort", () => cancelled.push(true), {
        once: true,
      });
      return pending.promise;
    },
  });
  const first = coordinator.open(assignment);
  const second = coordinator.open(assignment);
  await drain();
  coordinator.stop(first.id);
  assert.deepEqual(cancelled, [true]);
  assert.throws(() => coordinator.open(assignment), /capacity/);
  pending.resolve("late report");
  await drain();
  assert.equal((await coordinator.follow(first.id)).phase, "cancelled");
  assert.equal((await coordinator.follow(second.id)).phase, "report");
});

test("recipient and authority changes withhold reports, and a reopened host cannot reclaim them", async () => {
  const gate = Promise.withResolvers<boolean>();
  const f = fixture({
    authorize: (_preview, stage) =>
      stage === "dispatch" ? Promise.resolve(true) : gate.promise,
  });
  const job = f.coordinator.open(assignment);
  await drain();
  const delivery = f.coordinator.follow(job.id);
  f.setBinding({
    ...binding,
    recipient: "new-route",
    authorityRevision: "policy:2",
  });
  gate.resolve(true);
  assert.equal((await delivery).phase, "cancelled");
  await assert.rejects(
    () => fixture().coordinator.follow(job.id),
    /not available/,
  );
});

test("admission budget is not refunded after completion and malformed reports are not delivered", async () => {
  const { coordinator } = fixture({
    run: async () => ({ report: "wrong contract" }),
  });
  for (let i = 0; i < 4; i++) {
    const job = coordinator.open(assignment);
    await drain();
    assert.equal((await coordinator.follow(job.id)).phase, "failed");
  }
  assert.throws(() => coordinator.open(assignment), /capacity/);
});

test("invalid and oversized inputs fail before approval", () => {
  const { coordinator } = fixture({
    approve: async () => assert.fail("invalid input must not be shown"),
  });
  assert.throws(
    () =>
      coordinator.open({
        ...assignment,
        credentials: "not an assignment field",
      }),
    /Invalid/,
  );
  assert.throws(
    () => coordinator.open({ ...assignment, task: "🟢".repeat(3000) }),
    /input limit/,
  );
  assert.throws(
    () =>
      coordinator.open({
        ...assignment,
        inputs: [...assignment.inputs, ...assignment.inputs],
      }),
    /Invalid/,
  );
});

test("revoking branch authority interrupts a running child without waiting for a follow call", async () => {
  const aborted = Promise.withResolvers<void>();
  const f = fixture({
    run: (_preview, signal) =>
      new Promise((resolve) => {
        signal.addEventListener(
          "abort",
          () => {
            aborted.resolve();
            resolve("late");
          },
          { once: true },
        );
      }),
  });
  const job = f.coordinator.open(assignment);
  await drain();
  f.setBinding({ ...binding, authorityRevision: "new-policy" });
  assert.equal(f.coordinator.refresh(), false);
  await aborted.promise;
  await assert.rejects(() => f.coordinator.follow(job.id), /not available/);
});

test("an operator can stop a staged report before the next provider projection", async () => {
  const { coordinator } = fixture();
  const job = coordinator.open(assignment);
  await drain();
  let check: ((signal: AbortSignal) => Promise<void>) | undefined;
  const staged = await coordinator.follow(job.id, (_text, recheck) => {
    check = recheck;
  });
  assert.equal(staged.phase, "report_staged");
  coordinator.stop(job.id);
  assert.ok(check);
  const verify = check;
  await assert.rejects(() => verify(new AbortController().signal));
  assert.equal((await coordinator.follow(job.id)).phase, "cancelled");
});

test("revocation clears a pending approval without dispatching", async () => {
  let valid = true;
  let ran = false;
  const reviewing = Promise.withResolvers<void>();
  const cancelled = Promise.withResolvers<void>();
  const { coordinator } = fixture({
    live: async () => valid,
    approve: (_preview, signal) => {
      reviewing.resolve();
      return new Promise((resolve) =>
        signal.addEventListener(
          "abort",
          () => {
            cancelled.resolve();
            resolve(false);
          },
          { once: true },
        ),
      );
    },
    run: async () => {
      ran = true;
      return "unexpected";
    },
  });
  const job = coordinator.open(assignment);
  await reviewing.promise;
  valid = false;
  await cancelled.promise;
  assert.equal((await coordinator.follow(job.id)).phase, "cancelled");
  assert.equal(ran, false);
});

test("a discarded report receipt closes its job", async () => {
  const { coordinator } = fixture();
  const job = coordinator.open(assignment);
  await drain();
  const result = await coordinator.follow(
    job.id,
    (_text, _check, _projected, discard) => discard(),
  );
  assert.equal(result.phase, "cancelled");
  assert.equal((await coordinator.follow(job.id)).phase, "cancelled");
});

test("a projected primary report keeps its final provider authority check", async () => {
  let authorized = true;
  const { coordinator } = fixture({ authorize: async () => authorized });
  const job = coordinator.open(assignment);
  await drain();
  let finalCheck: ((signal: AbortSignal) => Promise<void>) | undefined;
  let accepted: (() => void) | undefined;
  await coordinator.follow(job.id, (_text, recheck, onAccepted) => {
    finalCheck = recheck;
    accepted = onAccepted;
  });
  assert.equal((await coordinator.follow(job.id)).phase, "report_staged");
  assert.ok(finalCheck && accepted);
  await finalCheck(new AbortController().signal);
  accepted();
  assert.equal((await coordinator.follow(job.id)).phase, "reported");
  authorized = false;
  await assert.rejects(
    finalCheck(new AbortController().signal),
    /no longer authorized/,
  );
  assert.equal((await coordinator.follow(job.id)).phase, "reported");
});

test("a failed primary job notifies its host about interrupted effects", async () => {
  const noticed = Promise.withResolvers<void>();
  const { coordinator } = fixture({
    run: async () => {
      throw new Error("fixture interruption");
    },
    reportInterruptedWrites: () => noticed.resolve(),
  });
  const job = coordinator.open(assignment);
  await noticed.promise;
  assert.equal((await coordinator.follow(job.id)).phase, "failed");
});
