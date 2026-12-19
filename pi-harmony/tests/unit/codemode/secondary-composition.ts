import assert from "node:assert/strict";
import { test } from "bun:test";
import {
  checkedReport,
  compositionBudget,
} from "../../../src/codemode/effects/secondary/secondary-composition.ts";

test("composition admits only a bounded report with the host-owned schema", () => {
  const report = { summary: "Fixture", findings: ["An observation"] };
  assert.deepEqual(checkedReport(JSON.stringify(report)), report);
  for (const invalid of [
    "not JSON",
    "{}",
    JSON.stringify({ ...report, next: "undeclared" }),
    JSON.stringify({ ...report, findings: Array(5).fill("extra") }),
    JSON.stringify({ summary: "\0", findings: [] }),
    JSON.stringify({
      summary: "é".repeat(1024),
      findings: Array(4).fill("é".repeat(512)),
    }),
  ])
    assert.throws(() => checkedReport(invalid));
});

test("a composition reserves the exact serialized bytes and every provider call", () => {
  const charge = compositionBudget();
  for (let i = 0; i < 6; i++) charge(8192);
  assert.throws(() => charge(1), /budget/u);
  const bytes = compositionBudget();
  bytes(48 * 1024 - 1);
  assert.throws(() => bytes(2), /budget/u);
  assert.throws(() => bytes(-1), /budget/u);
  bytes(1);
  assert.throws(() => bytes(1), /budget/u);
});
