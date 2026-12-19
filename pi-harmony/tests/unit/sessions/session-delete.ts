import assert from "node:assert/strict";
import { test } from "bun:test";
import {
  access,
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { codeModeSessionKey } from "../../../src/codemode/checkpoints/session-state.ts";
import {
  SessionAuxiliaryCleanupError,
  archiveReviewedSession,
  deleteReviewedSession,
  findRemovableSession,
  listRemovableSessions,
  sessionRemovalEligible,
  suggestSessionIds,
} from "../../../src/sessions/session-delete.ts";

import {
  createRestoreSuggestions,
  findRestoreCandidateById,
  restoreSession,
} from "../../../src/sessions/retention/restore.ts";

test.skipIf(process.platform !== "linux")(
  "a failed library cleanup does not strand Code Mode state after deletion",
  async () => {
    const home = await mkdtemp(join(tmpdir(), "harmony-delete-partial-"));
    const root = join(home, ".pi", "harmony", "sessions");
    const cwd = join(home, "project");
    const id = "delete-partial";
    const file = join(root, "2026-12-16T00-00-00-000Z_" + id + ".jsonl");
    const state = join(
      home,
      ".pi",
      "harmony",
      "codemode",
      "lexical",
      codeModeSessionKey(id, file),
    );
    try {
      await mkdir(root, { recursive: true, mode: 0o700 });
      await writeFile(
        file,
        JSON.stringify({ type: "session", version: 3, id, cwd }) + "\n",
        { mode: 0o600 },
      );
      await mkdir(state, { recursive: true, mode: 0o700 });
      await writeFile(join(root, ".library"), "unavailable", { mode: 0o600 });
      const entry = await findRemovableSession(home, cwd, id);
      assert.ok(entry);
      await assert.rejects(
        deleteReviewedSession(
          home,
          cwd,
          entry,
          { id: "active", filename: "active.jsonl" },
          () => true,
        ),
        SessionAuxiliaryCleanupError,
      );
      await assert.rejects(access(file), { code: "ENOENT" });
      await assert.rejects(access(state), { code: "ENOENT" });
      assert.equal(
        await readFile(join(root, ".library"), "utf8"),
        "unavailable",
      );
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform !== "linux")(
  "manual session removal protects current, linked, foreign and changed files",
  async () => {
    const home = await mkdtemp(join(tmpdir(), "harmony-delete-"));
    const root = join(home, ".pi", "harmony", "sessions");
    const cwd = join(home, "project");
    try {
      await mkdir(root, { recursive: true, mode: 0o700 });
      const seed = async (id: string, more: object = {}, contents = "") => {
        const path = join(root, "2026-12-16T00-00-00-000Z_" + id + ".jsonl");
        const header = { type: "session", version: 3, id, cwd, ...more };
        await writeFile(path, JSON.stringify(header) + "\n" + contents, {
          mode: 0o600,
        });
        return path;
      };
      const open = await seed("open");
      const other = await seed("other");
      const stale = await seed("stale");
      const foreign = await seed("foreign", { cwd: "/fake/other/project" });
      const newer = await seed("newer", { version: 99 });
      const parent = await seed("parent");
      const child = await seed("child", { parentSession: parent });
      const retained = await seed(
        "retained",
        {},
        '{"type":"custom","customType":"harmony-secondary-session"}\n',
      );
      const active = { id: "open", filename: basename(open) };
      const { entries } = await listRemovableSessions(home, cwd, active);
      assert.deepEqual(
        entries.map((item) => item.id),
        ["open", "stale", "retained", "other"],
      );
      const current = entries[0]!;
      assert.equal(
        await deleteReviewedSession(home, cwd, current, active, () => true),
        false,
      );
      assert.equal(await sessionRemovalEligible(home, cwd, entries[2]!), false);
      await appendFile(stale, "{}\n");
      assert.equal(
        await deleteReviewedSession(home, cwd, entries[1]!, active, () => true),
        false,
      );
      assert.equal(
        await deleteReviewedSession(
          home,
          cwd,
          entries[3]!,
          active,
          () => false,
        ),
        false,
      );
      assert.equal(
        await deleteReviewedSession(home, cwd, entries[3]!, active, () => true),
        true,
      );
      await assert.rejects(access(other), { code: "ENOENT" });
      await Promise.all(
        [open, foreign, newer, parent, child, retained, stale].map((path) =>
          access(path),
        ),
      );
      const replacement = { id: "replacement", filename: "replacement.jsonl" };
      assert.equal(
        await deleteReviewedSession(
          home,
          cwd,
          current,
          replacement,
          () => true,
        ),
        true,
      );
      await assert.rejects(access(open), { code: "ENOENT" });
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform !== "linux")(
  "exact session IDs round-trip through archive and restore only in their project",
  async () => {
    const home = await mkdtemp(join(tmpdir(), "harmony-session-actions-"));
    const root = join(home, ".pi", "harmony", "sessions");
    const cwd = join(home, "project");
    const file = join(root, "2026-12-16T00-00-00-000Z_saved-exact.jsonl");
    const active = { id: "elsewhere", filename: "elsewhere.jsonl" };
    const current = () => true;
    const raw =
      JSON.stringify({ type: "session", version: 3, id: "saved-exact", cwd }) +
      "\n";
    try {
      await mkdir(dirname(file), { recursive: true, mode: 0o700 });
      await writeFile(file, raw, { mode: 0o600 });
      assert.equal(await findRemovableSession(home, cwd, "saved"), undefined);
      assert.equal(
        await findRemovableSession(home, cwd, "../saved-exact"),
        undefined,
      );
      assert.equal(
        await findRemovableSession(home, "/other", "saved-exact"),
        undefined,
      );
      assert.deepEqual(await suggestSessionIds(home, cwd, "saved", active), [
        "saved-exact",
      ]);
      const selected = await findRemovableSession(home, cwd, "saved-exact");
      assert.ok(selected);
      assert.equal(
        await archiveReviewedSession(
          home,
          cwd,
          selected,
          { id: selected.id, filename: selected.name },
          current,
        ),
        false,
      );
      assert.equal(
        await archiveReviewedSession(home, cwd, selected, active, current),
        true,
      );
      assert.equal(
        await findRemovableSession(home, cwd, selected.id),
        undefined,
      );
      assert.deepEqual(await suggestSessionIds(home, cwd, "saved", active), []);
      const restoreSuggestions = createRestoreSuggestions(home);
      assert.deepEqual(await restoreSuggestions(cwd, "saved", active), [
        "saved-exact",
      ]);
      assert.deepEqual(await restoreSuggestions("/other", "saved", active), []);
      assert.deepEqual(await restoreSuggestions(cwd, "saved-", active), [
        "saved-exact",
      ]);
      const archive = await findRestoreCandidateById(home, selected.id);
      assert.ok(archive);
      assert.equal(
        await restoreSession(home, archive, active, current, "/other"),
        "invalid",
      );
      await assert.rejects(access(file), { code: "ENOENT" });
      assert.deepEqual(await readdir(join(root, "archived")), [archive.name]);
      assert.equal(
        await restoreSession(home, archive, active, current, cwd),
        "restored",
      );
      assert.equal(await readFile(file, "utf8"), raw);
      assert.deepEqual(await readdir(join(root, "archived")), []);
      assert.deepEqual(await restoreSuggestions(cwd, "saved", active), []);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform !== "linux")(
  "an old active session appears once across deletion pages",
  async () => {
    const home = await mkdtemp(join(tmpdir(), "harmony-delete-pages-"));
    const root = join(home, ".pi", "harmony", "sessions");
    try {
      await mkdir(root, { recursive: true, mode: 0o700 });
      const filenames = Array.from(
        { length: 20 },
        (_, i) =>
          "2026-12-16T00-00-00-000Z_saved-" +
          String(i).padStart(2, "0") +
          ".jsonl",
      );
      for (const filename of filenames) {
        await writeFile(
          join(root, filename),
          JSON.stringify({
            type: "session",
            version: 3,
            id: filename.slice(25, -6),
            cwd: "/project",
          }) + "\n",
          { mode: 0o600 },
        );
      }
      const active = { id: "saved-00", filename: filenames[0]! };
      const first = await listRemovableSessions(home, "/project", active);
      assert.equal(first.entries[0]?.id, active.id);
      assert.ok(first.next);
      const second = await listRemovableSessions(
        home,
        "/project",
        active,
        first.next,
      );
      assert.equal(second.next, undefined);
      assert.equal(
        new Set([...first.entries, ...second.entries].map((entry) => entry.id))
          .size,
        20,
      );
      assert.equal(first.entries.length + second.entries.length, 20);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
);
