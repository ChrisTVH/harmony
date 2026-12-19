import assert from "node:assert/strict";
import { test } from "bun:test";
import { createHash } from "node:crypto";
import {
  appendFile,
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
import { gzipSync } from "node:zlib";
import {
  listLibrarySessions,
  pruneOrphanLibraryMetadata,
  recordLibraryOpen,
  recordLibraryTitle,
  removeLibraryMetadata,
  revalidateLibrarySession,
} from "../../../src/sessions/library.ts";

import { encodeFamilyBundle } from "../../../src/sessions/families/bundle.ts";

const stamp = "2026-11-10T18-00-00-000Z";
const name = (id: string) => `${stamp}_${id}.jsonl`;
const header = (id: string, cwd: string) => ({
  type: "session" as const,
  version: 3,
  timestamp: "2026-11-10T18:00:00.000Z",
  id,
  cwd,
});
const info = (title: string) => ({ type: "session_info", name: title });
const journal = (...lines: object[]) =>
  lines.map((line) => JSON.stringify(line) + "\n").join("");

async function storage<T>(
  run: (home: string, root: string, archive: string) => Promise<T>,
): Promise<T> {
  const home = await mkdtemp(join(tmpdir(), "harmony-library-"));
  const root = join(home, ".pi", "harmony", "sessions");
  const archive = join(root, "archived");
  try {
    await mkdir(archive, { mode: 0o700, recursive: true });
    return await run(home, root, archive);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

function context(root: string, id: string, cwd: string, title?: string) {
  return {
    sessionManager: {
      getSessionFile: () => join(root, name(id)),
      getSessionDir: () => root,
      getSessionId: () => id,
      getCwd: () => cwd,
      getHeader: () => header(id, cwd),
      getSessionName: () => title,
    },
  };
}

test.skipIf(process.platform !== "linux")(
  "catalog lists operator-owned journals from two projects and records actual opens separately",
  () =>
    storage(async (home, root, archive) => {
      const a = join(home, "project-a");
      const b = join(home, "project-b");
      const live = join(root, name("live"));
      const archived = join(archive, "1762800000000_" + name("saved") + ".gz");
      const original = journal(header("live", a), info("One\u001b[0m title"));
      await writeFile(live, original);
      await writeFile(
        archived,
        gzipSync(journal(header("saved", b), info("Saved title"))),
        { mode: 0o600 },
      );
      await writeFile(
        join(root, name("invalid")),
        journal(header("not-the-id", a)),
      );
      await symlink(live, join(root, name("link")));
      await recordLibraryOpen(
        home,
        context(root, "live", a, "Old title"),
        1_700_000_000_000,
      );
      const [first, second] = await listLibrarySessions(home);
      assert.equal(first?.id, "live");
      assert.equal(first?.cwd, a);
      assert.equal(first?.lastOpened, 1_700_000_000_000);
      assert.equal(first?.title, "One [0m title");
      assert.equal(second?.id, "saved");
      assert.equal(second?.cwd, b);
      assert.equal(second?.title, "Saved title");
      assert.equal(second?.lastOpened, undefined);
      assert.equal(second?.archived, true);
      assert.equal(await readFile(live, "utf8"), original);
      assert.ok(first && (await revalidateLibrarySession(home, first)));
      await appendFile(live, journal(info("New title")));
      assert.ok(first && !(await revalidateLibrarySession(home, first)));
      assert.deepEqual(
        (await listLibrarySessions(home)).map((row) => row.id),
        ["live", "saved"],
      );
      assert.deepEqual(
        (await listLibrarySessions(home, ["saved"])).map((row) => row.id),
        ["saved"],
      );
    }),
);

test.skipIf(process.platform !== "linux")(
  "retains title outside bounded journal windows without refreshing the timestamp",
  () =>
    storage(async (home, root, archive) => {
      const cwd = join(home, "project");
      const large = {
        type: "message",
        message: { fakeContent: "x".repeat(100_000) },
      };
      const id = "large";
      const original = journal(
        header(id, cwd),
        large,
        info("Long conversation title"),
        large,
      );
      await writeFile(join(root, name(id)), original);
      await recordLibraryOpen(home, context(root, id, cwd), 1_700_000_000_000);
      await recordLibraryTitle(
        home,
        context(root, id, cwd, "Long conversation title"),
      );
      await writeFile(
        join(archive, "1762800000000_" + name(id) + ".gz"),
        gzipSync(original),
        { mode: 0o600 },
      );
      await rm(join(root, name(id)));
      const [saved] = await listLibrarySessions(home);
      assert.equal(saved?.title, "Long conversation title");
      assert.equal(saved?.lastOpened, 1_700_000_000_000);
      await writeFile(join(root, name(id)), original);
      assert.deepEqual(await listLibrarySessions(home, [id]), []); // Duplicate live/archive ID, no ambiguous choice.
    }),
);

test.skipIf(process.platform !== "linux")(
  "a native title clear doesn't resurrect a prefix; deleting the journal clears metadata",
  () =>
    storage(async (home, root) => {
      const cwd = join(home, "project");
      const id = "clear-title";
      const file = join(root, name(id));
      const large = {
        type: "message",
        message: { synthetic: "x".repeat(100_000) },
      };
      const original = journal(header(id, cwd), info("Old title"), large);
      await writeFile(file, original);
      await recordLibraryOpen(home, context(root, id, cwd), 1_700_000_000_000);
      assert.equal((await listLibrarySessions(home))[0]?.title, "Old title");
      await appendFile(file, journal(info(""), large));
      await recordLibraryTitle(home, context(root, id, cwd));
      assert.equal((await listLibrarySessions(home))[0]?.title, undefined);
      await rm(file);
      await removeLibraryMetadata(home, name(id));
      await writeFile(file, original);
      const [row] = await listLibrarySessions(home);
      assert.equal(row?.lastOpened, undefined);
      assert.equal(row?.title, "Old title");
    }),
);

test.skipIf(process.platform !== "linux")(
  "a new session reserves a path without persisting library metadata",
  () =>
    storage(async (home, root) => {
      const cwd = join(home, "project");
      const ctx = context(root, "not-saved-yet", cwd);
      const opened = 1_700_000_000_000;
      assert.equal(await recordLibraryOpen(home, ctx, opened), false);
      assert.ok(!(await readdir(root)).includes(".library"));
      await writeFile(
        join(root, name("not-saved-yet")),
        journal(header("not-saved-yet", cwd)),
      );
      assert.equal(
        await recordLibraryOpen(home, ctx, opened, () => false),
        false,
      );
      assert.ok(!(await readdir(root)).includes(".library"));
      assert.equal(await recordLibraryOpen(home, ctx, opened), true);
      assert.equal((await listLibrarySessions(home))[0]?.lastOpened, opened);
    }),
);

test.skipIf(process.platform !== "linux")(
  "library pruning keeps live, archived, and family metadata and never touches transcripts or unrelated files",
  () =>
    storage(async (home, root, archive) => {
      const cwd = join(home, "project");
      const meta = join(root, ".library");
      const familyDir = join(root, "archived-families");
      await mkdir(meta, { mode: 0o700 });
      await mkdir(familyDir, { mode: 0o700 });
      const key = (id: string, prefix = "open") =>
        prefix +
        "-" +
        createHash("sha256").update(name(id)).digest("hex") +
        ".json";
      for (const id of ["live", "archive", "family", "deleted"]) {
        for (const prefix of ["open", "title"]) {
          await writeFile(join(meta, key(id, prefix)), "{}", { mode: 0o600 });
        }
      }
      const live = journal(header("live", cwd));
      await writeFile(join(root, name("live")), live);
      // Even a damaged ordinary archive is enough to keep its metadata.
      await writeFile(
        join(archive, "1762800000000_" + name("archive") + ".gz"),
        "damaged",
        { mode: 0o600 },
      );
      const family = await encodeFamilyBundle({
        id: "family",
        cwd,
        parentName: name("family"),
        members: [
          {
            key: "parent/" + name("family"),
            bytes: Buffer.from(journal(header("family", cwd))),
          },
        ],
      });
      await writeFile(join(familyDir, "family.family.gz"), family, {
        mode: 0o600,
      });
      await writeFile(join(meta, "other.json"), "leave");
      await symlink(join(root, name("live")), join(meta, key("link")));
      await writeFile(
        join(familyDir, "broken.family.gz"),
        gzipSync("invalid"),
        { mode: 0o600 },
      );
      assert.equal(await pruneOrphanLibraryMetadata(home), 0);
      await rm(join(familyDir, "broken.family.gz"));
      assert.equal(await pruneOrphanLibraryMetadata(home, () => false), 0);
      assert.equal(await pruneOrphanLibraryMetadata(home), 2);
      assert.deepEqual(
        (await readdir(meta)).sort(),
        [
          "other.json",
          key("link"),
          ...["live", "archive", "family"].flatMap((id) => [
            key(id),
            key(id, "title"),
          ]),
        ].sort(),
      );
      assert.equal(await readFile(join(root, name("live")), "utf8"), live);
      assert.deepEqual(
        await readFile(join(familyDir, "family.family.gz")),
        family,
      );
    }),
);

test.skipIf(process.platform !== "linux")(
  "orphan cleanup makes bounded progress over successive passes",
  () =>
    storage(async (home, root) => {
      const dir = join(root, ".library");
      await mkdir(dir, { mode: 0o700 });
      await Promise.all(
        Array.from({ length: 80 }, (_, i) =>
          writeFile(
            join(
              dir,
              "open-" +
                createHash("sha256")
                  .update(name(String(i)))
                  .digest("hex") +
                ".json",
            ),
            "{}",
            { mode: 0o600 },
          ),
        ),
      );
      const first = await pruneOrphanLibraryMetadata(home);
      assert.ok(first > 0 && first < 80);
      assert.equal((await readdir(dir)).length, 80 - first);
      assert.equal(await pruneOrphanLibraryMetadata(home), 80 - first);
      assert.deepEqual(await readdir(dir), []);
    }),
);

test.skipIf(process.platform !== "linux")(
  "framed archive listings use only the transcript header and title",
  () =>
    storage(async (home, _root, archive) => {
      const cwd = join(home, "project");
      const id = "saved-with-snapshot";
      const archived = join(archive, "1762800000000_" + name(id) + ".gz");
      const transcript = Buffer.from(
        journal(header(id, cwd), info("Actual title")),
      );
      const privateBytes = Buffer.from(
        journal(info("Opaque synthetic snapshot")),
      );
      const frame = (length: number) =>
        Buffer.from(
          "HARMONY-SNAPSHOT-1 " +
            length +
            " " +
            privateBytes.length +
            " " +
            createHash("sha256").update(privateBytes).digest("hex") +
            "\n",
        );
      await writeFile(
        archived,
        gzipSync(
          Buffer.concat([frame(transcript.length), transcript, privateBytes]),
        ),
        { mode: 0o600 },
      );
      const [preview] = await listLibrarySessions(home);
      assert.equal(preview?.title, "Actual title");
      assert.ok(preview && (await revalidateLibrarySession(home, preview)));

      // A truncated declared transcript must not borrow bytes from its private member.
      await writeFile(
        archived,
        gzipSync(Buffer.concat([frame(5), transcript, privateBytes])),
      );
      assert.deepEqual(await listLibrarySessions(home), []);
    }),
);
