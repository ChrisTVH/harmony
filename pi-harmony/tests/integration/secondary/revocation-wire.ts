import assert from "node:assert/strict";
import { test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runScenario, unavailable, waitForJob } from "./scenario.ts";

const metadata = "Approved catalog fixture";
const report = "Approved isolated report";
const definition =
  "---\nrole: secondary\nname: Reader\ndescription: " +
  metadata +
  "\n---\nReview approved evidence.\n";
const start = {
  action: "start",
  agent: "reader",
  task: "Provide an isolated report",
};
const profiles = [{ id: "reader", files: [], question: false }];
const policy = {
  profile: "primary",
  profiles: {
    primary: [{ action: "delegate", resource: "reader", effect: "ask" }],
  },
};

test.skipIf(unavailable)(
  "Pi withholds catalog revoked after staging",
  async () => {
    const result = await runScenario({
      profiles,
      policy,
      revokeAtDelivery: "reader.md",
      async prepare({ agents }) {
        await writeFile(join(agents, "reader.md"), definition);
      },
      steps: [
        () => ({ action: "catalog" }),
        (previous, raw) => {
          assert.match(previous, /not retained for replay/);
          assert.doesNotMatch(raw, new RegExp(metadata));
        },
      ],
    });
    assert.equal(result.calls, 0);
    assert.equal(result.approvals, 0);
    assert.doesNotMatch(result.journal, new RegExp(metadata));
  },
  45_000,
);

test.skipIf(unavailable)(
  "Pi withholds worker report revoked after staging",
  async () => {
    const result = await runScenario({
      profiles,
      policy,
      revokeAtDelivery: "reader.md",
      async prepare({ agents }) {
        await writeFile(join(agents, "reader.md"), definition);
      },
      worker: () => report,
      steps: [
        () => start,
        waitForJob,
        (previous, raw) => {
          assert.match(previous, /not retained for replay/);
          assert.doesNotMatch(raw, new RegExp(report));
        },
      ],
    });
    assert.equal(result.calls, 1);
    assert.equal(result.approvals, 1);
    assert.doesNotMatch(result.journal, new RegExp(report));
  },
  45_000,
);

test.skipIf(unavailable)(
  "Pi discards a worker response after a policy change during the job",
  async () => {
    let path: string | undefined;
    const result = await runScenario({
      profiles,
      policy,
      async prepare({ agents }) {
        path = join(agents, "reader.md");
        await writeFile(path, definition);
      },
      async worker() {
        assert.ok(path);
        await writeFile(
          path,
          definition.replace(
            "\n---\nReview",
            '\ndeny: [{"action":"delegate","resource":"reader"}]\n---\nReview',
          ),
        );
        return report;
      },
      steps: [
        () => start,
        waitForJob,
        (previous, raw) => {
          assert.match(previous, /secondary operation refused/);
          assert.doesNotMatch(raw, new RegExp(report));
        },
      ],
    });
    assert.equal(result.calls, 1);
    assert.equal(result.approvals, 1);
    assert.doesNotMatch(result.journal, new RegExp(report));
  },
  45_000,
);

test.skipIf(unavailable)(
  "Pi discards a worker report if the approved guidance changes",
  async () => {
    const original = "Approved worker behavior fixture";
    let path: string | undefined;
    const result = await runScenario({
      profiles,
      policy,
      async prepare({ agents }) {
        path = join(agents, "..", "secondary-behavior.md");
        await writeFile(path, original);
        await writeFile(join(agents, "reader.md"), definition);
      },
      async worker(raw) {
        assert.ok(path);
        assert.match(raw, new RegExp(original));
        await writeFile(path, "Updated worker behavior fixture");
        return report;
      },
      steps: [
        () => start,
        waitForJob,
        (previous, raw) => {
          assert.match(previous, /secondary operation refused/);
          assert.doesNotMatch(raw, new RegExp(report + "|" + original));
        },
      ],
    });
    assert.equal(result.calls, 1);
    assert.equal(result.approvals, 1);
    assert.doesNotMatch(result.journal, new RegExp(report + "|" + original));
  },
  45_000,
);

test.skipIf(unavailable)(
  "Pi keeps an idle secondary's inherited effort private and pinned across recipient switches",
  async () => {
    let pending: ReturnType<typeof waitForJob> | undefined;
    const result = await runScenario({
      profiles,
      policy,
      switchRecipient: true,
      async prepare({ agents }) {
        await writeFile(join(agents, "reader.md"), definition);
      },
      worker(raw) {
        assert.deepEqual(
          {
            model: JSON.parse(raw).model,
            effort: JSON.parse(raw).reasoning_effort,
          },
          { model: "primary", effort: "max" },
        );
        return report;
      },
      steps: [
        () => start,
        (previous) => {
          pending = waitForJob(previous);
        },
        (_previous, raw) => {
          assert.match(raw, /"model":"alternate"/);
          return pending;
        },
        (previous, raw) => {
          assert.match(previous, /secondary operation refused/);
          assert.doesNotMatch(raw, new RegExp(report));
        },
        (_previous, raw) => {
          assert.match(raw, /"model":"primary"/);
          return pending;
        },
        (previous) => {
          assert.match(previous, new RegExp(report));
        },
      ],
    });
    assert.equal(result.calls, 1);
    assert.equal(result.approvals, 1);
    assert.doesNotMatch(result.journal, new RegExp(report));
  },
  45_000,
);

test.skipIf(unavailable)(
  "Pi lets the operator discard a parked secondary without changing back to its primary model",
  async () => {
    let pending: ReturnType<typeof waitForJob> | undefined;
    const result = await runScenario({
      profiles,
      policy,
      switchRecipient: true,
      cancelAsOperator: true,
      async prepare({ agents }) {
        await writeFile(join(agents, "reader.md"), definition);
      },
      steps: [
        () => start,
        (previous) => {
          pending = waitForJob(previous);
        },
        (_previous, raw) => {
          assert.match(raw, /"model":"alternate"/);
          return pending;
        },
        (previous) => {
          assert.match(previous, /secondary operation refused/);
        },
        (_previous, raw) => {
          assert.match(raw, /"model":"primary"/);
          return pending;
        },
        (previous) => {
          assert.match(previous, /secondary operation refused/);
        },
      ],
    });
    assert.equal(result.calls, 0);
    assert.equal(result.approvals, 1);
  },
  45_000,
);
