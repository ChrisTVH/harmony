import assert from "node:assert/strict";
import { test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  mkdtemp,
  readFile,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  admitChildTurn,
  completeChildTurn,
  readChildJournal,
  type ChildJournal,
  type ChildJournalIdentity,
} from "../../../../src/sessions/children/journal.ts";

test.skipIf(process.platform !== "linux")(
  "child journal persists full native history, binds a worker pin and publishes each revision once",
  async () => {
    const home = await mkdtemp(join(tmpdir(), "harmony-child-journal-"));
    const identity: ChildJournalIdentity = {
      id: randomUUID(),
      cwd: "/synthetic-workspace",
      parentSession: "/synthetic-parent.jsonl",
      provider: "fixture-provider",
      model: "fixture-model",
      thinking: "high",
    };
    const dir = join(
      home,
      ".pi",
      "harmony",
      "sessions",
      "children",
      identity.id,
    );
    const completed = (round: number) => join(dir, round + ".completed.jsonl");
    try {
      let parent: ChildJournal | undefined;
      for (const round of [1, 2, 3]) {
        const admitted = await admitChildTurn(
          home,
          identity,
          round,
          "Prompt " + round,
          parent,
        );
        assert.equal(admitted.messages.length, 2 * round - 1);
        assert.deepEqual(admitted.messages.at(-1), {
          role: "user",
          content: "Prompt " + round,
        });
        await assert.rejects(
          admitChildTurn(home, identity, round, "Conflicting prompt", parent),
          { code: "EEXIST" },
        );
        parent = await completeChildTurn(
          home,
          identity,
          admitted,
          "Answer " + round,
        );
        assert.deepEqual(
          await readChildJournal(home, identity, round, "completed"),
          parent,
        );
        await assert.rejects(
          completeChildTurn(home, identity, admitted, "Conflicting answer"),
          { code: "EEXIST" },
        );
      }
      const expected = [1, 2, 3].flatMap((round) => [
        { role: "user", content: "Prompt " + round },
        { role: "assistant", content: "Answer " + round },
      ]);
      assert.deepEqual(parent?.messages, expected);
      assert.equal((await stat(dir)).mode & 0o777, 0o700);
      for (const round of [1, 2, 3]) {
        const prefix = round === 1 ? 3 : 0;
        const admitted = join(dir, round + ".admitted.jsonl");
        assert.equal(
          (await readFile(admitted, "utf8")).trimEnd().split("\n").length,
          prefix + 1,
        );
        assert.equal(
          (await readFile(completed(round), "utf8")).trimEnd().split("\n")
            .length,
          prefix + 2,
        );
        const metadata = await stat(completed(round));
        assert.equal(metadata.mode & 0o777, 0o600);
        assert.equal(metadata.nlink, 1);
      }
      assert.doesNotMatch(
        await readFile(completed(3), "utf8"),
        /Prompt 1|Answer 1/u,
      );
      for (const altered of [
        { ...identity, model: "different" },
        { ...identity, parentSession: "/foreign.jsonl" },
      ]) {
        await assert.rejects(
          readChildJournal(home, altered, 3, "completed"),
          /does not match/,
        );
      }
      const original = await readFile(completed(3), "utf8");
      await writeFile(completed(3), original.replace("Answer 3", "Changed!"));
      await assert.rejects(
        admitChildTurn(home, identity, 4, "Should not publish", parent),
        /changed before admission/,
      );
      await writeFile(
        completed(3),
        original.replace(/"parentId":"[^"]+"/u, '"parentId":null'),
      );
      await assert.rejects(
        readChildJournal(home, identity, 3, "completed"),
        /not linear/,
      );
      await writeFile(completed(3), original);
      const first = await readFile(completed(1), "utf8");
      await writeFile(
        completed(1),
        first.replace("Answer 1", "Tampered prior segment"),
      );
      await assert.rejects(
        admitChildTurn(home, identity, 4, "Should not publish", parent),
        /changed before admission/,
      );
      await writeFile(completed(1), " " + first);
      await assert.rejects(
        readChildJournal(home, identity, 3, "completed"),
        /Noncanonical/,
      );
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform !== "linux")(
  "a revoked child publication is not left available for use",
  async () => {
    const home = await mkdtemp(join(tmpdir(), "harmony-child-revoked-"));
    const identity: ChildJournalIdentity = {
      id: randomUUID(),
      cwd: "/synthetic-workspace",
      parentSession: "/synthetic-parent.jsonl",
      provider: "fixture-provider",
      model: "fixture-model",
      thinking: "off",
    };
    try {
      let checks = 0;
      await assert.rejects(
        admitChildTurn(
          home,
          identity,
          1,
          "Should not be retained",
          undefined,
          () => {
            if (++checks === 4)
              throw new Error("Fixture revoked before finalization.");
          },
        ),
        /Fixture revoked/,
      );
      await assert.rejects(readChildJournal(home, identity, 1, "admitted"), {
        code: "ENOENT",
      });
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform !== "linux")(
  "maximal JSON escaping fits both the header segment and subsequent turns",
  async () => {
    const home = await mkdtemp(join(tmpdir(), "harmony-child-size-"));
    const identity: ChildJournalIdentity = {
      id: randomUUID(),
      cwd: "/" + "\u0001".repeat(4095),
      parentSession: "/" + "\u0002".repeat(4095),
      provider: "fixture-provider",
      model: "fixture-model",
      thinking: "off",
    };
    const prompt = "\u0001".repeat(2048);
    const answer = "\u0002".repeat(8192);
    const dir = join(
      home,
      ".pi",
      "harmony",
      "sessions",
      "children",
      identity.id,
    );
    try {
      const first = await completeChildTurn(
        home,
        identity,
        await admitChildTurn(home, identity, 1, prompt),
        answer,
      );
      for (const round of [2, 3]) {
        const prior = await readChildJournal(
          home,
          identity,
          round - 1,
          "completed",
        );
        await completeChildTurn(
          home,
          identity,
          await admitChildTurn(home, identity, round, prompt, prior),
          answer,
        );
      }
      assert.equal(
        (await readChildJournal(home, identity, 3, "completed")).messages
          .length,
        6,
      );
      assert.deepEqual(first.messages.at(-1), {
        role: "assistant",
        content: answer,
      });
      const sizes = await Promise.all(
        [1, 2, 3].map(
          async (round) =>
            (await stat(join(dir, round + ".completed.jsonl"))).size,
        ),
      );
      assert.ok(sizes[0]! > 64 * 1024 && sizes[0]! < 128 * 1024);
      assert.ok(sizes[1]! < 64 * 1024 && sizes[2]! < 64 * 1024);
      assert.equal(sizes[1], sizes[2]);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform !== "linux")(
  "publication failure preserves a replacement inode and rejects its partial contents",
  async () => {
    const home = await mkdtemp(join(tmpdir(), "harmony-child-interrupted-"));
    const identity: ChildJournalIdentity = {
      id: randomUUID(),
      cwd: "/synthetic-workspace",
      parentSession: "/synthetic-parent.jsonl",
      provider: "fixture-provider",
      model: "fixture-model",
      thinking: "off",
    };
    const candidate = join(
      home,
      ".pi",
      "harmony",
      "sessions",
      "children",
      identity.id,
      "1.admitted.jsonl",
    );
    try {
      let checks = 0;
      await assert.rejects(
        admitChildTurn(
          home,
          identity,
          1,
          "Should not be acknowledged",
          undefined,
          async () => {
            if (++checks === 4) {
              await unlink(candidate);
              await writeFile(candidate, '{"type":"session"', { mode: 0o600 });
              throw new Error("Fixture publication interrupted.");
            }
          },
        ),
        /Fixture publication interrupted/,
      );
      assert.equal(await readFile(candidate, "utf8"), '{"type":"session"');
      await assert.rejects(
        readChildJournal(home, identity, 1, "admitted"),
        /Invalid child journal segment/,
      );
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
);
