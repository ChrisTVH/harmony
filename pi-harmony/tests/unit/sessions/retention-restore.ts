import assert from "node:assert/strict";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import {
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { test } from "bun:test";
import { archiveOne } from "../../../src/sessions/retention/archive.ts";
import {
  identity,
  withDirectories,
} from "../../../src/sessions/retention/files.ts";
import {
  purgeUnreferencedPatchSnapshot,
  restorePatchSnapshot,
} from "../../../src/sessions/retention/patch-snapshots.ts";
import {
  listRestoreCandidates,
  restoreSession,
  validArchiveName,
} from "../../../src/sessions/retention/restore.ts";

const original = "2026-12-10T12-00-00-000Z_fixture.jsonl";
const archived = "1796913600000_" + original + ".gz";
const active = { id: "open", filename: "2026-12-10T12-00-00-000Z_open.jsonl" };
const row = (id = "fixture", extra = {}) =>
  JSON.stringify({ type: "session", version: 3, id, cwd: "/tmp", ...extra }) +
  "\n";
const bytes = row() + '{"type":"custom","data":"synthetic ñ"}\n';
const live = () => true;

async function fixture(
  testCase: (home: string, root: string, dir: string) => Promise<void>,
) {
  const home = await mkdtemp(join(tmpdir(), "harmony-restore-"));
  const root = join(home, ".pi", "harmony", "sessions"),
    dir = join(root, "archived");
  try {
    await mkdir(dir, { mode: 0o700, recursive: true });
    await testCase(home, root, dir);
  } finally {
    await rm(home, { force: true, recursive: true });
  }
}

test("restore publishes a private exact transcript with a fresh timestamp before consuming the archive", async () => {
  await fixture(async (home, root, dir) => {
    const openedAt = Date.now();
    await writeFile(join(dir, archived), gzipSync(bytes), { mode: 0o600 });
    await symlink(
      join(dir, archived),
      join(dir, "1796913600001_" + original + ".gz"),
    );
    const { entries } = await listRestoreCandidates(home);
    assert.equal(entries.length, 1);
    const candidate = entries[0]!;
    assert.equal(
      await restoreSession(home, candidate, active, () => false),
      "changed",
    );
    assert.deepEqual(await readdir(root), ["archived"]);
    assert.equal(
      await restoreSession(home, candidate, active, live),
      "restored",
    );
    assert.equal(await readFile(join(root, original), "utf8"), bytes);
    assert.equal((await lstat(join(root, original))).mode & 0o777, 0o600);
    assert.ok((await lstat(join(root, original))).mtimeMs >= openedAt - 1);
    assert.ok(!existsSync(join(dir, archived)));
    assert.ok(!validArchiveName("../" + archived));
    assert.ok(!validArchiveName(archived + "\n"));
  });
});

test("restore refuses corrupt, mismatched, stale or duplicate sessions and never overwrites", async () => {
  await fixture(async (home, root, dir) => {
    const copy = join(dir, archived);
    for (const data of [
      gzipSync(bytes).subarray(0, 20),
      gzipSync(row("other")),
      gzipSync(row("fixture", { version: 999 })),
    ]) {
      await writeFile(copy, data, { mode: 0o600 });
      const {
        entries: [candidate],
      } = await listRestoreCandidates(home, archived);
      assert.ok(candidate);
      assert.equal(
        await restoreSession(home, candidate, active, live),
        "invalid",
      );
      assert.deepEqual(await readFile(copy), data);
    }
    await writeFile(copy, gzipSync(bytes), { mode: 0o600 });
    let {
      entries: [selected],
    } = await listRestoreCandidates(home, archived);
    assert.ok(selected);
    await writeFile(copy, gzipSync(bytes + "late update"), { mode: 0o600 });
    assert.equal(await restoreSession(home, selected, active, live), "changed");
    ({
      entries: [selected],
    } = await listRestoreCandidates(home, archived));
    assert.ok(selected);
    const alternate = join(root, "alternate.jsonl");
    await writeFile(alternate, row(), { mode: 0o600 });
    assert.equal(
      await restoreSession(home, selected, active, live),
      "conflict",
    );
    await writeFile(join(root, original), "newer content", { mode: 0o600 });
    assert.equal(
      await restoreSession(home, selected, active, live),
      "conflict",
    );
    assert.equal(await readFile(join(root, original), "utf8"), "newer content");
  });
});

test("archive picker and exact filenames respect the current project", async () => {
  await fixture(async (home, _root, dir) => {
    await writeFile(join(dir, archived), gzipSync(bytes), { mode: 0o600 });
    const scope = { cwd: "/another-project", current: live };
    assert.deepEqual(
      (await listRestoreCandidates(home, undefined, scope)).entries,
      [],
    );
    assert.deepEqual(
      (await listRestoreCandidates(home, archived, scope)).entries,
      [],
    );
    const {
      entries: [selected],
    } = await listRestoreCandidates(home, archived, {
      cwd: "/tmp",
      current: live,
    });
    assert.ok(selected);
    assert.equal(
      await restoreSession(home, selected, active, live, scope.cwd),
      "invalid",
    );
    assert.deepEqual(await readdir(dir), [archived]);
  });
});

test("restore interrupted after publication keeps the gzip for recovery", async () => {
  await fixture(async (home, root, dir) => {
    const copy = join(dir, archived);
    await writeFile(copy, gzipSync(bytes), { mode: 0o600 });
    const {
      entries: [candidate],
    } = await listRestoreCandidates(home);
    assert.ok(candidate);
    assert.equal(
      await restoreSession(
        home,
        candidate,
        active,
        () => !existsSync(join(root, original)),
      ),
      "archive-unconfirmed",
    );
    assert.equal(await readFile(join(root, original), "utf8"), bytes);
    assert.deepEqual(await readFile(copy), gzipSync(bytes));
  });
});

test("restore revalidates alternative filenames immediately before publication", async () => {
  await fixture(async (home, root, dir) => {
    const copy = join(dir, archived);
    const replacement = join(root, "different-name.jsonl");
    await writeFile(copy, gzipSync(bytes), { mode: 0o600 });
    const {
      entries: [candidate],
    } = await listRestoreCandidates(home);
    assert.ok(candidate);
    const current = () => {
      if (
        !existsSync(replacement) &&
        readdirSync(root).some((name) => name.startsWith(".restore-"))
      ) {
        writeFileSync(replacement, row(), { mode: 0o600 });
      }
      return true;
    };
    assert.equal(
      await restoreSession(home, candidate, active, current),
      "conflict",
    );
    assert.ok(!existsSync(join(root, original)));
    assert.equal(await readFile(replacement, "utf8"), row());
    assert.deepEqual(await readFile(copy), gzipSync(bytes));
  });
});

test("Patch journal retries recover verified stages before and after publication", async () => {
  await fixture(async (home, root) => {
    const folder = join(root, ".snapshots", "fixture");
    const journal = join(folder, "journal.json");
    const payload = Buffer.from('{"fixture":true}');
    const restore = (current: () => boolean) =>
      withDirectories(home, false, (dir) =>
        restorePatchSnapshot(dir, "fixture", payload, current),
      );
    let checks = 0;
    assert.equal(await restore(() => ++checks < 3), false);
    assert.deepEqual(await readdir(folder), []);
    const stage = join(root, ".snapshots", ".restore-fixture");
    const unrelated = join(root, "unrelated");
    await writeFile(unrelated, "preserve", { mode: 0o600 });
    await symlink(unrelated, stage);
    await assert.rejects(restore(live), /Unsafe Patch restore stage/u);
    await rm(stage);
    await link(unrelated, stage);
    await assert.rejects(restore(live), /Unsafe Patch restore stage/u);
    assert.equal(await readFile(unrelated, "utf8"), "preserve");
    await rm(stage);
    await writeFile(stage, "partial", { mode: 0o600 });
    assert.equal(await restore(() => !existsSync(journal)), false);
    assert.deepEqual(await readdir(folder), ["journal.json"]);
    assert.equal((await lstat(journal)).nlink, 1);
    await link(journal, stage); // Interrupted after the no-replace publication.
    assert.equal((await lstat(journal)).nlink, 2);
    assert.equal(await restore(live), true);
    assert.equal(existsSync(stage), false);
    assert.equal((await lstat(journal)).nlink, 1);
    assert.deepEqual(await readFile(journal), payload);
  });
});

test("standalone archive preserves active files when the Patch journal is empty", async () => {
  await fixture(async (home, root, dir) => {
    const filepath = join(root, original);
    const folder = join(root, ".snapshots", "fixture");
    const journal = join(folder, "journal.json");
    await mkdir(folder, { mode: 0o700, recursive: true });
    await writeFile(journal, "", { mode: 0o600 });
    await writeFile(filepath, bytes, { mode: 0o600 });
    const fingerprint = identity(await lstat(filepath, { bigint: true }));
    await assert.rejects(
      withDirectories(home, false, async (source, archive) =>
        archiveOne(
          source,
          archive!,
          { name: original, source: original, identity: fingerprint },
          live,
        ),
      ),
      /Unsafe Patch snapshot journal/u,
    );
    assert.equal(await readFile(filepath, "utf8"), bytes);
    assert.equal((await readFile(journal)).length, 0);
    assert.deepEqual(await readdir(dir), []);
  });
});

test("standalone archive carries its private Patch journal and restores it before the transcript", async () => {
  await fixture(async (home, root, dir) => {
    const filepath = join(root, original);
    const folder = join(root, ".snapshots", "fixture");
    const journal = join(folder, "journal.json");
    const payload = Buffer.from(
      JSON.stringify({ fixture: "Patch preimage ñ" }),
    );
    await mkdir(folder, { mode: 0o700, recursive: true });
    await writeFile(journal, payload, { mode: 0o600 });
    await writeFile(filepath, bytes, { mode: 0o600 });
    const fingerprint = identity(await lstat(filepath, { bigint: true }));
    const alias = join(root, "alternative.jsonl");
    await writeFile(alias, bytes, { mode: 0o600 });
    assert.equal(
      await withDirectories(home, false, async (source, archive) =>
        archiveOne(
          source,
          archive!,
          { name: original, source: original, identity: fingerprint },
          live,
        ),
      ),
      false,
    );
    assert.equal(await readFile(filepath, "utf8"), bytes);
    assert.equal(await readFile(alias, "utf8"), bytes);
    assert.deepEqual(await readFile(journal), payload);
    assert.deepEqual(await readdir(dir), []);
    await rm(alias);
    assert.equal(
      await withDirectories(home, false, async (source, archive) =>
        archiveOne(
          source,
          archive!,
          { name: original, source: original, identity: fingerprint },
          live,
        ),
      ),
      true,
    );
    await assert.rejects(lstat(filepath), { code: "ENOENT" });
    await assert.rejects(lstat(folder), { code: "ENOENT" });
    const {
      entries: [selected],
    } = await listRestoreCandidates(home, undefined, {
      cwd: "/tmp",
      current: live,
    });
    assert.ok(selected);
    await mkdir(folder, { mode: 0o700 });
    await writeFile(journal, "conflicting snapshot", { mode: 0o600 });
    assert.equal(
      await restoreSession(home, selected, active, live, "/tmp"),
      "conflict",
    );
    assert.equal(await readFile(journal, "utf8"), "conflicting snapshot");
    assert.ok(existsSync(join(dir, selected.name)));
    assert.ok(!existsSync(filepath));
    await rm(journal);
    const archivePath = join(dir, selected.name);
    const valid = await readFile(archivePath);
    const damaged = gunzipSync(valid);
    damaged[damaged.length - 1] = damaged[damaged.length - 1]! ^ 1;
    await writeFile(archivePath, gzipSync(damaged));
    const {
      entries: [corrupt],
    } = await listRestoreCandidates(home, selected.name);
    assert.ok(corrupt);
    assert.equal(
      await restoreSession(home, corrupt, active, live, "/tmp"),
      "invalid",
    );
    assert.ok(!existsSync(filepath));
    assert.ok(!existsSync(journal));
    assert.ok(existsSync(archivePath));
    await writeFile(archivePath, valid);
    const {
      entries: [checked],
    } = await listRestoreCandidates(home, selected.name);
    assert.ok(checked);
    assert.equal(
      await restoreSession(home, checked, active, live, "/tmp"),
      "restored",
    );
    assert.deepEqual(await readFile(journal), payload);
    assert.equal((await lstat(journal)).mode & 0o777, 0o600);
    assert.equal(await readFile(filepath, "utf8"), bytes);
    await purgeUnreferencedPatchSnapshot(home, "fixture");
    assert.deepEqual(await readFile(journal), payload);

    // Definitive deletion respects an alternative recoverable copy.
    await rm(filepath);
    await writeFile(join(dir, archived), gzipSync(bytes), { mode: 0o600 });
    await purgeUnreferencedPatchSnapshot(home, "fixture");
    assert.ok(existsSync(journal));
    await rm(join(dir, archived));
    await purgeUnreferencedPatchSnapshot(home, "fixture");
    assert.ok(!existsSync(folder));
  });
});
