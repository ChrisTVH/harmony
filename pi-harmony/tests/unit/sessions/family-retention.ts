import assert from "node:assert/strict";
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
import { basename, dirname, join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { test } from "bun:test";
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
  decodeFamilyBundle,
  encodeFamilyBundle,
} from "../../../src/sessions/families/bundle.ts";
import {
  applyFamilyAutoRetention,
  planFamilyAutoRetention,
} from "../../../src/sessions/families/auto-retention.ts";
import { defaultSnapshot } from "../../../src/preferences/schema.ts";
import {
  archiveFamily,
  FamilyArchiveQuotaReached,
  MAX_ARCHIVED_FAMILIES,
  purgeFamily,
  restoreFamily,
  reviewFamilyArchive,
  reviewStoredFamily,
} from "../../../src/sessions/families/retention.ts";

const active = { id: "another-primary", filename: "unrelated.jsonl" };
const current = () => true;

async function fixture(home: string) {
  const root = join(home, ".pi", "harmony", "sessions");
  const cwd = join(home, "project");
  await mkdir(root, { recursive: true });
  await chmod(root, 0o700);
  await mkdir(cwd);
  const manager = SessionManager.create(cwd, root);
  manager.appendMessage({
    role: "user",
    content: "Synthetic parent message",
    timestamp: Date.now(),
  });
  const ctx = { sessionManager: manager };
  const pi = {
    appendEntry: (type: string, data?: unknown): void => {
      manager.appendCustomEntry(type, data);
    },
  };
  const pin = {
    provider: "fixture",
    model: "reader",
    thinking: "off" as const,
  };
  const binding = "a".repeat(64);
  const first = await prepareSecondaryRound(
    ctx,
    home,
    binding,
    undefined,
    "Test child",
    { initial: pin, bind: () => binding },
  );
  await claimSecondaryRound(ctx, home, first);
  protectChildParent(pi, ctx, first, current);
  const parentSession = manager.getSessionFile();
  assert.ok(parentSession);
  const identity = { id: first.sessionId, parentSession, cwd, ...pin };
  const admitted = await admitChildTurn(
    home,
    identity,
    1,
    "Synthetic child prompt",
  );
  const complete = await completeChildTurn(
    home,
    identity,
    admitted,
    "Synthetic child answer",
  );
  await saveSecondaryRound(
    pi,
    ctx,
    home,
    first,
    binding,
    current,
    complete.digest,
  );
  const id = manager.getSessionId();
  const parentName = basename(parentSession);
  return {
    root,
    cwd,
    id,
    parentName,
    parentSession,
    identity,
    complete,
    archive: join(root, "archived-families", id + ".family.gz"),
    child: join(root, "children", first.sessionId, "1.completed.jsonl"),
  };
}

test.skipIf(process.platform !== "linux")(
  "family archive and restore keep the original parent and child bytes without activating them",
  async () => {
    const home = await mkdtemp(join(tmpdir(), "harmony-family-roundtrip-"));
    try {
      const f = await fixture(home);
      const parentBefore = await readFile(f.parentSession);
      const childBefore = await readFile(f.child);
      assert.equal(
        await reviewFamilyArchive(home, f.cwd, f.id, {
          id: f.id,
          filename: f.parentName,
        }),
        undefined,
      );
      const review = await reviewFamilyArchive(home, f.cwd, f.id, active);
      assert.ok(review);
      assert.equal(review.children, 1);
      assert.equal(review.files, 5);
      assert.equal(
        await archiveFamily(
          home,
          { ...review, proof: "stale" },
          active,
          current,
        ),
        "changed",
      );
      assert.equal(await archiveFamily(home, review, active, current), "done");
      await assert.rejects(stat(f.parentSession), { code: "ENOENT" });
      await assert.rejects(stat(f.child), { code: "ENOENT" });
      assert.equal((await stat(f.archive)).mode & 0o777, 0o600);
      const stored = await reviewStoredFamily(home, f.cwd, f.id, active);
      assert.ok(stored);
      await assert.rejects(
        reviewStoredFamily(home, home, f.id, active),
        /workspace/u,
      );
      const unexpected = join(dirname(f.child), "2.admitted.jsonl");
      await writeFile(unexpected, "conflicting shadow", { mode: 0o600 });
      await assert.rejects(
        restoreFamily(home, stored, active, current),
        /Unexpected journal/u,
      );
      await assert.rejects(stat(f.parentSession), { code: "ENOENT" });
      await rm(unexpected);
      assert.equal(await restoreFamily(home, stored, active, current), "done");
      assert.deepEqual(await readFile(f.parentSession), parentBefore);
      assert.deepEqual(await readFile(f.child), childBefore);
      assert.deepEqual(
        await readChildJournal(home, f.identity, 1, "completed"),
        f.complete,
      );
      await assert.rejects(stat(f.archive), { code: "ENOENT" });
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform !== "linux")(
  "archived families purge only after checking exact leftover children",
  async () => {
    const home = await mkdtemp(join(tmpdir(), "harmony-family-purge-"));
    try {
      const f = await fixture(home);
      const childBefore = await readFile(f.child);
      const review = await reviewFamilyArchive(home, f.cwd, f.id, active);
      assert.ok(review);
      assert.equal(await archiveFamily(home, review, active, current), "done");
      const stored = await reviewStoredFamily(home, f.cwd, f.id, active);
      assert.ok(stored);
      // Simulate a conflicting leftover, not an actual session operation.
      await writeFile(f.child, "conflicting", { mode: 0o600 });
      await assert.rejects(
        purgeFamily(home, stored, active, current),
        /conflicts/u,
      );
      assert.ok((await stat(f.archive)).isFile());
      await writeFile(f.child, childBefore);
      assert.equal(await purgeFamily(home, stored, active, current), "done");
      await assert.rejects(stat(f.archive), { code: "ENOENT" });
      await assert.rejects(stat(f.child), { code: "ENOENT" });
      await assert.rejects(stat(f.parentSession), { code: "ENOENT" });
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform !== "linux")(
  "re-encoding a changed child cannot substitute for the parent-authenticated history",
  async () => {
    const home = await mkdtemp(join(tmpdir(), "harmony-family-digest-"));
    try {
      const f = await fixture(home);
      const review = await reviewFamilyArchive(home, f.cwd, f.id, active);
      assert.ok(review);
      assert.equal(await archiveFamily(home, review, active, current), "done");
      const bundle = await decodeFamilyBundle(await readFile(f.archive));
      const changed = {
        ...bundle,
        members: bundle.members.map((file) =>
          file.key.endsWith(".completed.jsonl")
            ? {
                ...file,
                bytes: Buffer.from(
                  file.bytes
                    .toString()
                    .replace(
                      "Synthetic child answer",
                      "different child answer",
                    ),
                ),
              }
            : file,
        ),
      };
      await writeFile(f.archive, await encodeFamilyBundle(changed));
      await assert.rejects(
        reviewStoredFamily(home, f.cwd, f.id, active),
        /digest|match/u,
      );
      await assert.rejects(stat(f.parentSession), { code: "ENOENT" });
      assert.ok((await stat(f.archive)).isFile());
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform !== "linux")(
  "only restore can finish clearing an exact archive after the parent was published",
  async () => {
    const home = await mkdtemp(join(tmpdir(), "harmony-family-resume-"));
    try {
      const f = await fixture(home);
      const review = await reviewFamilyArchive(home, f.cwd, f.id, active);
      assert.ok(review);
      assert.equal(await archiveFamily(home, review, active, current), "done");
      const archive = await readFile(f.archive);
      const stored = await reviewStoredFamily(home, f.cwd, f.id, active, true);
      assert.ok(stored);
      assert.equal(await restoreFamily(home, stored, active, current), "done");

      // The restored parent and children are durable, but cleanup did not run.
      await writeFile(f.archive, archive, { mode: 0o600 });
      assert.equal(
        await reviewStoredFamily(home, f.cwd, f.id, active),
        undefined,
      );
      assert.equal(await purgeFamily(home, stored, active, current), "changed");
      assert.equal(
        await restoreFamily(home, stored, active, current),
        "changed",
      );
      const resumed = await reviewStoredFamily(home, f.cwd, f.id, active, true);
      assert.ok(resumed);
      const parent = await readFile(f.parentSession);
      const before = await stat(f.parentSession);
      const child = await readFile(f.child);
      await writeFile(f.child, "a different surviving child");
      await assert.rejects(
        restoreFamily(home, resumed, active, current),
        /segment|digest/u,
      );
      assert.deepEqual(await readFile(f.archive), archive);
      await writeFile(f.child, child);
      const fresh = await reviewStoredFamily(home, f.cwd, f.id, active, true);
      assert.ok(fresh);
      assert.equal(
        await reviewStoredFamily(
          home,
          f.cwd,
          f.id,
          { id: f.id, filename: f.parentName },
          true,
        ),
        undefined,
      );
      assert.equal(await restoreFamily(home, fresh, active, current), "done");
      await assert.rejects(stat(f.archive), { code: "ENOENT" });
      assert.equal((await stat(f.parentSession)).ino, before.ino);
      assert.deepEqual(await readFile(f.parentSession), parent);
      assert.deepEqual(await readFile(f.child), child);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform !== "linux")(
  "automatic family retention requires an idle whole family and never evicts quota entries",
  async () => {
    const home = await mkdtemp(join(tmpdir(), "harmony-family-auto-"));
    try {
      const f = await fixture(home);
      const now = Date.now();
      const older = new Date(now - 2 * 86_400_000);
      const policy = {
        ...defaultSnapshot.session_retention!,
        archive_after_days: 1,
      };
      const candidates = [f.id];
      const claims = join(f.root, "secondary");
      const savedMembers = [
        f.parentSession,
        join(dirname(f.child), "1.admitted.jsonl"),
        join(claims, f.identity.id + ".1.json"),
        join(claims, f.identity.id + ".1.claim"),
      ];
      await Promise.all(savedMembers.map((path) => utimes(path, older, older)));
      assert.deepEqual(
        await planFamilyAutoRetention(
          home,
          f.cwd,
          active,
          policy,
          now,
          candidates,
          current,
        ),
        { quotaFull: false },
      );
      await utimes(f.child, older, older);
      assert.equal(
        (
          await planFamilyAutoRetention(
            home,
            home,
            active,
            policy,
            now,
            candidates,
            current,
          )
        ).archive,
        undefined,
      );
      const candidate = await planFamilyAutoRetention(
        home,
        f.cwd,
        active,
        policy,
        now,
        candidates,
        current,
      );
      assert.ok(candidate.archive);
      await utimes(f.child, new Date(now), new Date(now));
      assert.equal(
        await applyFamilyAutoRetention(home, active, candidate, current),
        "changed",
      );
      await utimes(f.child, older, older);
      const refreshed = await planFamilyAutoRetention(
        home,
        f.cwd,
        active,
        policy,
        now,
        candidates,
        current,
      );
      assert.ok(refreshed.archive);

      const archived = dirname(f.archive);
      await mkdir(archived, { mode: 0o700 });
      const slots = Array.from({ length: MAX_ARCHIVED_FAMILIES }, (_, i) =>
        join(archived, "other-" + i + ".family.gz"),
      );
      await Promise.all(
        slots.map((path) =>
          writeFile(path, "untouched quota fixture", { mode: 0o600 }),
        ),
      );
      assert.deepEqual(
        await planFamilyAutoRetention(
          home,
          f.cwd,
          active,
          policy,
          now,
          candidates,
          current,
        ),
        { quotaFull: true },
      );
      assert.deepEqual(
        await planFamilyAutoRetention(
          home,
          home,
          active,
          policy,
          now,
          candidates,
          current,
        ),
        { quotaFull: false },
      );
      await assert.rejects(
        async () => applyFamilyAutoRetention(home, active, refreshed, current),
        FamilyArchiveQuotaReached,
      );
      assert.ok((await stat(f.parentSession)).isFile());
      assert.equal(
        await readFile(slots[0]!, "utf8"),
        "untouched quota fixture",
      );
      await rm(slots[0]!);
      assert.equal(
        await applyFamilyAutoRetention(home, active, refreshed, current),
        "done",
      );
      const archive = await readFile(f.archive);
      const stored = await reviewStoredFamily(home, f.cwd, f.id, active, true);
      assert.ok(stored);
      assert.equal(await restoreFamily(home, stored, active, current), "done");
      await writeFile(f.archive, archive, { mode: 0o600 }); // A previous archive published before removing originals.
      await Promise.all(
        [...savedMembers, f.child].map((path) => utimes(path, older, older)),
      );
      const retry = await planFamilyAutoRetention(
        home,
        f.cwd,
        active,
        policy,
        now,
        candidates,
        current,
      );
      assert.ok(retry.archive);
      assert.equal(retry.quotaFull, false);
      assert.equal(
        await applyFamilyAutoRetention(home, active, retry, current),
        "done",
      );
      assert.deepEqual(await readFile(f.archive), archive);
      assert.equal(
        await readFile(slots[1]!, "utf8"),
        "untouched quota fixture",
      );
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform !== "linux")(
  "family archive restores its private Patch journal and definitive purge removes its shadow",
  async () => {
    const home = await mkdtemp(join(tmpdir(), "harmony-family-snapshot-"));
    try {
      const f = await fixture(home);
      const folder = join(f.root, ".snapshots", f.id);
      const journal = join(folder, "journal.json");
      const payload = Buffer.from(
        JSON.stringify({ fixture: "Family Patch preimage" }),
      );
      await mkdir(folder, { mode: 0o700, recursive: true });
      await writeFile(journal, payload, { mode: 0o600 });
      const alias = join(f.root, "alternative.jsonl");
      const parent = await readFile(f.parentSession);
      await writeFile(alias, parent, { mode: 0o600 });
      assert.equal(
        await reviewFamilyArchive(home, f.cwd, f.id, active),
        undefined,
      );
      assert.deepEqual(await readFile(f.parentSession), parent);
      assert.deepEqual(await readFile(alias), parent);
      assert.deepEqual(await readFile(journal), payload);
      await assert.rejects(stat(f.archive), { code: "ENOENT" });
      await rm(alias);
      const review = await reviewFamilyArchive(home, f.cwd, f.id, active);
      assert.ok(review);
      assert.equal(review.files, 6);
      assert.equal(await archiveFamily(home, review, active, current), "done");
      await assert.rejects(stat(folder), { code: "ENOENT" });
      const bundle = await decodeFamilyBundle(await readFile(f.archive));
      assert.deepEqual(
        bundle.members.find(
          (member) => member.key === "snapshots/" + f.id + "/journal.json",
        )?.bytes,
        payload,
      );
      const stored = await reviewStoredFamily(home, f.cwd, f.id, active);
      assert.ok(stored);
      assert.equal(await restoreFamily(home, stored, active, current), "done");
      assert.deepEqual(await readFile(journal), payload);
      const next = await reviewFamilyArchive(home, f.cwd, f.id, active);
      assert.ok(next);
      assert.equal(await archiveFamily(home, next, active, current), "done");
      // Simulate an interruption after the archive was safely published.
      await mkdir(folder, { mode: 0o700 });
      await writeFile(journal, payload, { mode: 0o600 });
      const purge = await reviewStoredFamily(home, f.cwd, f.id, active);
      assert.ok(purge);
      assert.equal(await purgeFamily(home, purge, active, current), "done");
      await assert.rejects(stat(folder), { code: "ENOENT" });
      await assert.rejects(stat(f.archive), { code: "ENOENT" });
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
);
