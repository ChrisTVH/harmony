import assert from "node:assert/strict";
import { writeOldSecondaryFixture } from "../../fixtures/legacy-secondary.ts";
import { test } from "bun:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
  admitChildTurn,
  completeChildTurn,
  readChildJournal,
} from "../../../src/sessions/children/journal.ts";
import {
  claimSecondaryRound,
  prepareSecondaryRound,
  protectChildParent,
  saveSecondaryRound,
} from "../../../src/sessions/children/rounds.ts";
import {
  FAMILY_MAX_BYTES,
  readFamilyInventory,
  verifyFamilyInventoryBytes,
} from "../../../src/sessions/families/inventory.ts";

const seal = "a".repeat(64);
const pin = {
  provider: "fixture-provider",
  model: "fixture-model",
  thinking: "low" as const,
};
const noop = () => {};

async function fixture(home: string) {
  const cwd = join(home, "project");
  const dir = join(home, ".pi", "harmony", "sessions");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const manager = SessionManager.create(cwd, dir);
  const root = manager.appendMessage({
    role: "user",
    content: "Synthetic parent",
    timestamp: Date.now(),
  });
  const file = manager.getSessionFile();
  assert.ok(file);
  const name = basename(file);
  const ctx = { cwd, sessionManager: manager };
  const pi = {
    appendEntry: (type: string, data?: unknown) => {
      manager.appendCustomEntry(type, data);
    },
  };
  async function child(title: string, childId?: string) {
    const round = await prepareSecondaryRound(ctx, home, seal, childId, title, {
      initial: pin,
      bind: () => seal,
    });
    await claimSecondaryRound(ctx, home, round, noop);
    protectChildParent(pi, ctx, round, noop);
    const identity = { id: round.sessionId, cwd, parentSession: file!, ...pin };
    const previous = childId
      ? await readChildJournal(home, identity, round.number - 1, "completed")
      : undefined;
    const admitted = await admitChildTurn(
      home,
      identity,
      round.number,
      "Synthetic child prompt",
      previous,
    );
    const complete = await completeChildTurn(
      home,
      identity,
      admitted,
      "Synthetic child answer",
    );
    await saveSecondaryRound(pi, ctx, home, round, seal, noop, complete.digest);
    return round.sessionId;
  }
  return { cwd, dir, manager, file, name, root, ctx, pi, child };
}

test.skipIf(process.platform !== "linux")(
  "family inventory verifies native children across inactive parent branches and checks the bundle in memory",
  async () => {
    const home = await mkdtemp(join(tmpdir(), "harmony-family-inventory-"));
    try {
      const { cwd, manager, file, name, root, child } = await fixture(home);
      manager.appendMessage({
        role: "user",
        content: "Branch one",
        timestamp: Date.now(),
      });
      const first = await child("Child one");
      await child("Child one, second turn", first);
      manager.branch(root);
      manager.appendMessage({
        role: "user",
        content: "Branch two",
        timestamp: Date.now(),
      });
      const second = await child("Child two");

      const inventory = await readFamilyInventory(home, name, cwd);
      assert.deepEqual(verifyFamilyInventoryBytes(inventory.files, file, cwd), {
        id: manager.getSessionId(),
        cwd,
        parentName: name,
      });
      const keys = inventory.files.map((file) => file.key).sort();
      assert.deepEqual(
        keys,
        [
          name,
          ...[
            [first, 1],
            [first, 2],
            [second, 1],
          ].flatMap(([id, round]) => [
            `children/${id}/${round}.admitted.jsonl`,
            `children/${id}/${round}.completed.jsonl`,
            `secondary/${id}.${round}.json`,
            `secondary/${id}.${round}.claim`,
          ]),
        ].sort(),
      );
      assert.ok(inventory.files.every((file) => !!file.identity));
      assert.throws(
        () =>
          verifyFamilyInventoryBytes(
            inventory.files,
            join(home, "other", name),
            cwd,
          ),
        /parent/,
      );
      assert.throws(
        () =>
          verifyFamilyInventoryBytes(
            inventory.files,
            file,
            join(home, "foreign"),
          ),
        /workspace|parent/,
      );
      assert.throws(
        () =>
          verifyFamilyInventoryBytes(
            [...inventory.files, inventory.files[0]!],
            file,
            cwd,
          ),
        /duplicated/,
      );
      assert.throws(
        () =>
          verifyFamilyInventoryBytes(
            [
              ...inventory.files,
              { key: "../other.jsonl", bytes: Buffer.from("outside") },
            ],
            file,
            cwd,
          ),
        /unexpected/,
      );
      assert.throws(
        () =>
          verifyFamilyInventoryBytes(
            [
              ...inventory.files.slice(1),
              { key: name, bytes: Buffer.alloc(FAMILY_MAX_BYTES + 1) },
            ],
            file,
            cwd,
          ),
        /size limit/,
      );
      assert.throws(
        () =>
          verifyFamilyInventoryBytes(
            inventory.files.filter(
              (file) => file.key !== `secondary/${first}.1.claim`,
            ),
            file,
            cwd,
          ),
        /missing/,
      );
      const targets = inventory.files.map((member) =>
        member.key === `children/${first}/1.admitted.jsonl`
          ? {
              ...member,
              bytes: Buffer.from(
                member.bytes
                  .toString()
                  .replace(
                    "Synthetic child prompt",
                    "Substituted child prompt",
                  ),
              ),
            }
          : member,
      );
      assert.throws(
        () => verifyFamilyInventoryBytes(targets, file, cwd),
        /admitted child segment/,
      );
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform !== "linux")(
  "family inventory rejects extra pending state, tampering and linked native siblings",
  async () => {
    const home = await mkdtemp(join(tmpdir(), "harmony-family-refused-"));
    try {
      const { cwd, dir, file, name, child } = await fixture(home);
      const id = await child("First child");
      const pending = join(dir, "secondary", `${id}.2.claim`);
      await writeFile(pending, "", { mode: 0o600 });
      await assert.rejects(readFamilyInventory(home, name, cwd), /unsettled/);
      await rm(pending);
      const completed = join(dir, "children", id, "1.completed.jsonl");
      const original = await readFile(completed);
      await writeFile(
        completed,
        original
          .toString()
          .replace("Synthetic child answer", "Substituted child answer"),
      );
      await assert.rejects(
        readFamilyInventory(home, name, cwd),
        /child journal digest/,
      );
      await writeFile(completed, original);
      const link = SessionManager.create(cwd, dir, { parentSession: file });
      link.appendMessage({
        role: "user",
        content: "Linked sibling",
        timestamp: Date.now(),
      });
      await assert.rejects(
        readFamilyInventory(home, name, cwd),
        /linked native Pi/,
      );
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform !== "linux")(
  "family inventory does not omit a legacy round or an incomplete admission",
  async () => {
    const home = await mkdtemp(join(tmpdir(), "harmony-family-legacy-"));
    try {
      const { cwd, name, pi, child } = await fixture(home);
      await child("Native child");
      await writeOldSecondaryFixture(home, pi);
      await assert.rejects(readFamilyInventory(home, name, cwd), /legacy/);
    } finally {
      await rm(home, { recursive: true, force: true });
    }

    const other = await mkdtemp(join(tmpdir(), "harmony-family-unsettled-"));
    try {
      const { cwd, name, ctx, pi, child } = await fixture(other);
      await child("Complete child");
      const next = await prepareSecondaryRound(
        ctx,
        other,
        seal,
        undefined,
        "Interrupted child",
        { initial: pin, bind: () => seal },
      );
      await claimSecondaryRound(ctx, other, next, noop);
      protectChildParent(pi, ctx, next, noop);
      await assert.rejects(
        readFamilyInventory(other, name, cwd),
        /unsettled child/,
      );
    } finally {
      await rm(other, { recursive: true, force: true });
    }
  },
);
