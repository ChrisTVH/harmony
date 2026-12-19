import assert from "node:assert/strict";
import { test } from "bun:test";
import {
  evidenceRevision,
  reviewRevision,
  sealCandidate,
} from "../../../src/agents/delegation/artifact.ts";
import {
  secondarySelection,
  selectSecondary,
} from "../../../src/agents/delegation/config.ts";

const patch =
  "*** Begin Patch\n*** Update File: source.txt\n*** Move to: output/dest.txt\n*** End Patch";
const syntax = {
  operations: [
    {
      kind: "move",
      path: "source.txt",
      to: "output/dest.txt",
      hunks: 0,
      line: 2,
    },
  ],
};
const targets = ["source.txt", "output", "output/dest.txt"];

test("secondary proposal scope requires explicit grants on the source, destination and possible new parents", () => {
  for (const target of targets) {
    assert.throws(
      () =>
        sealCandidate(
          patch,
          syntax,
          targets.filter((path) => path !== target),
          "base",
          "job",
        ),
      /approved/,
    );
  }
  assert.throws(
    () => sealCandidate(patch, { operations: [] }, targets, "base", "job"),
    /no operations/,
  );
  const candidate = sealCandidate(patch, syntax, targets, "base", "job");
  assert.deepEqual(candidate.resources, [
    "output",
    "output/dest.txt",
    "source.txt",
  ]);
  assert.ok(Object.isFrozen(candidate) && Object.isFrozen(candidate.resources));
});

test("candidate and textual review identities change when evidence bytes or job change", () => {
  const first = evidenceRevision([{ path: "source.txt", text: "one" }]);
  const second = evidenceRevision([{ path: "source.txt", text: "two" }]);
  const candidate = sealCandidate(patch, syntax, targets, first, "job");
  assert.notEqual(
    candidate.id,
    sealCandidate(patch, syntax, targets, second, "job").id,
  );
  assert.notEqual(
    candidate.id,
    sealCandidate(patch, syntax, targets, first, "other-job").id,
  );
  assert.notEqual(
    reviewRevision(candidate, first),
    reviewRevision(candidate, second),
  );
});

test("secondary proposal and review require separate profile grants", () => {
  const selection = secondarySelection(
    JSON.stringify([
      {
        id: "implementer",
        files: [],
        question: false,
        proposal_targets: targets,
      },
      { id: "reviewer", files: [], question: false, review: true },
    ]),
  );
  assert.ok(selection);
  assert.throws(() =>
    selectSecondary(selection, "reviewer", [], { kind: "propose", targets }),
  );
  assert.throws(() =>
    selectSecondary(selection, "implementer", [], { kind: "review" }),
  );
  assert.throws(() =>
    selectSecondary(selection, "implementer", [], {
      kind: "propose",
      targets: [],
    }),
  );
  assert.equal(
    selectSecondary(selection, "reviewer", [], { kind: "review" }).id,
    "reviewer",
  );
  assert.equal(
    selectSecondary(selection, "implementer", [], { kind: "propose", targets })
      .id,
    "implementer",
  );
});

test("numbered evidence cannot keep the same revision when snapshot indices change", () => {
  const a = { path: "alpha.txt", text: "A" };
  const b = { path: "beta.txt", text: "B" };
  const before = evidenceRevision([a, b]);
  const reversed = evidenceRevision([b, a]);
  assert.notEqual(before, reversed);
  assert.notEqual(before, evidenceRevision([{ ...a, disclose: false }, b]));
  const candidate = sealCandidate(patch, syntax, targets, before, "job");
  assert.notEqual(
    reviewRevision(candidate, before),
    reviewRevision(candidate, reversed),
  );
});
