import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "bun:test";
import {
  admitChildTurn,
  completeChildTurn,
} from "../../../src/sessions/children/journal.ts";
import {
  quarantineOrphanJournal,
  reviewOrphanJournal,
} from "../../../src/sessions/children/orphan-journals.ts";

const current = () => true;
const now = Date.now();
const old = new Date(now - 8 * 86_400_000);

async function fixture(home: string) {
  const root = join(home, ".pi", "harmony", "sessions");
  const cwd = join(home, "project");
  await mkdir(root, { recursive: true, mode: 0o700 });
  const parentId = randomUUID(),
    id = randomUUID();
  const parent = join(root, "2026-12-01T00-00-00-000Z_" + parentId + ".jsonl");
  const identity = {
    id,
    cwd,
    parentSession: parent,
    provider: "fixture",
    model: "reader",
    thinking: "off",
  };
  const admitted = await admitChildTurn(
    home,
    identity,
    1,
    "Synthetic abandoned prompt",
  );
  await completeChildTurn(
    home,
    identity,
    admitted,
    "Synthetic abandoned answer",
  );
  const journal = join(root, "children", id);
  const admission = join(journal, "1.admitted.jsonl"),
    complete = join(journal, "1.completed.jsonl");
  await Promise.all(
    [admission, complete, journal].map((path) => utimes(path, old, old)),
  );
  return {
    root,
    cwd,
    id,
    parent,
    parentId,
    journal,
    admission,
    complete,
    quarantine: join(root, "quarantined-children", id),
  };
}

test.skipIf(process.platform !== "linux")(
  "orphan quarantine preserves exact journal bytes and will not overwrite private quarantine",
  async () => {
    const home = await mkdtemp(join(tmpdir(), "harmony-orphan-move-"));
    try {
      const f = await fixture(home);
      const before = await readFile(f.complete);
      assert.equal(
        await reviewOrphanJournal(home, home, f.id, now, current),
        undefined,
      );
      const reviewed = await reviewOrphanJournal(
        home,
        f.cwd,
        f.id,
        now,
        current,
      );
      assert.ok(reviewed);
      assert.equal(reviewed.files, 2);
      assert.equal(
        await quarantineOrphanJournal(home, reviewed, now, () => false),
        "changed",
      );
      await mkdir(f.quarantine, { recursive: true, mode: 0o700 });
      await writeFile(join(f.quarantine, "keep"), "do not overwrite", {
        mode: 0o600,
      });
      assert.equal(
        await quarantineOrphanJournal(home, reviewed, now, current),
        "changed",
      );
      assert.deepEqual(await readFile(f.complete), before);
      assert.equal(
        await readFile(join(f.quarantine, "keep"), "utf8"),
        "do not overwrite",
      );
      await rm(f.quarantine, { recursive: true });
      const ino = (await stat(f.journal)).ino;
      assert.equal(
        await quarantineOrphanJournal(home, reviewed, now, current),
        "done",
      );
      await assert.rejects(stat(f.journal), { code: "ENOENT" });
      assert.equal((await stat(f.quarantine)).ino, ino);
      assert.deepEqual(
        await readFile(join(f.quarantine, "1.completed.jsonl")),
        before,
      );
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform !== "linux")(
  "orphan quarantine refuses live, archived, stale, and ambiguous child records",
  async () => {
    const home = await mkdtemp(join(tmpdir(), "harmony-orphan-protect-"));
    try {
      const f = await fixture(home);
      const review = () => reviewOrphanJournal(home, f.cwd, f.id, now, current);
      const original = await review();
      assert.ok(original);
      const writeSession = (
        filename: string,
        id: string,
        tail = "",
        parentSession?: string,
      ) =>
        writeFile(
          filename,
          JSON.stringify({
            type: "session",
            version: 3,
            id,
            cwd: f.cwd,
            parentSession,
          }) +
            "\n" +
            tail,
          { mode: 0o600 },
        );
      const alias = join(
        f.root,
        "2026-12-02T00-00-00-000Z_" + f.parentId + ".jsonl",
      );
      await writeSession(alias, f.parentId);
      assert.equal(
        await quarantineOrphanJournal(home, original, now, current),
        "changed",
      );
      await rm(alias);
      const other = join(f.root, "2026-12-02T00-00-00-000Z_other.jsonl");
      await writeSession(
        other,
        "other",
        JSON.stringify({ type: "custom", child: f.id }) + "\n",
      );
      assert.equal(await review(), undefined);
      await writeSession(other, "other", "", f.parent);
      assert.equal(await review(), undefined);
      await writeSession(other, "other", "", "unrecognized-parent.jsonl");
      await assert.rejects(review(), /Unverified live session parent/u);
      await rm(other);

      const dir = join(f.root, "archived-families");
      await mkdir(dir, { mode: 0o700 });
      const archive = join(dir, f.parentId + ".family.gz");
      await writeFile(archive, "ambiguous backup", { mode: 0o600 });
      assert.equal(await review(), undefined);
      await rm(archive);

      const plain = join(f.root, "archived");
      await mkdir(plain, { mode: 0o700 });
      const single = join(
        plain,
        "1797350400000_2026-12-02T00-00-00-000Z_" + f.parentId + ".jsonl.gz",
      );
      await writeFile(single, "older backup", { mode: 0o600 });
      assert.equal(await review(), undefined);
      await rm(single);

      await chmod(f.complete, 0o644);
      await assert.rejects(review(), /Unsafe or recent/u);
      await chmod(f.complete, 0o600);
      await utimes(f.admission, new Date(now), new Date(now));
      await assert.rejects(review(), /Unsafe or recent/u);
      await utimes(f.admission, old, old);
      assert.equal(
        await quarantineOrphanJournal(home, original, now, current),
        "changed",
      );
      assert.ok((await stat(f.journal)).isDirectory());
      await assert.rejects(stat(f.quarantine), { code: "ENOENT" });
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
);
