import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { expect, test } from "bun:test";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { codeModeSessionKey } from "../../../src/codemode/checkpoints/session-state.ts";
import { defaultSnapshot } from "../../../src/preferences/schema.ts";
import {
  advanceEmptyRetentionScan,
  applyRetention,
  planRetention,
} from "../../../src/sessions/retention/archive.ts";

const day = 86_400_000;
const policy = {
  ...defaultSnapshot.session_retention!,
  archive_after_days: 2,
  delete_after_days: 4,
};
const id = (n: number) => "test-" + n;
const name = (n: number) => "2026-12-10T12-00-00-000Z_" + id(n) + ".jsonl";
const active = { id: id(0), filename: name(0) };

test("archives exact bytes, protects active and forked histories, and purges only after a second retention window", async () => {
  const home = await mkdtemp(join(tmpdir(), "harmony-session-archive-"));
  const root = join(home, ".pi", "harmony", "sessions");
  const archived = join(root, "archived");
  const now = Date.now();
  try {
    await mkdir(root, { mode: 0o700, recursive: true });
    const add = async (
      n: number,
      lastWrite: number,
      parentSession?: string,
      record = "",
    ) => {
      const data =
        JSON.stringify({
          type: "session",
          id: id(n),
          version: 3,
          cwd: "/project",
          parentSession,
        }) +
        "\n" +
        record;
      await writeFile(join(root, name(n)), data, { mode: 0o600 });
      await utimes(join(root, name(n)), lastWrite / 1000, lastWrite / 1000);
      return data;
    };
    await add(0, now - 3 * day);
    const bytes = await add(
      1,
      now - 3 * day,
      undefined,
      JSON.stringify({
        type: "message",
        message: {
          content: "synthetic naïve mention of harmony-secondary-session",
        },
      }) + "\n",
    );
    const state = join(
      home,
      ".pi",
      "harmony",
      "codemode",
      "lexical",
      codeModeSessionKey(id(1), join(root, name(1))),
    );
    await mkdir(state, { recursive: true, mode: 0o700 });
    await writeFile(join(state, "fixture"), "only in Code Mode", {
      mode: 0o600,
    });
    await add(2, now - 3 * day);
    await add(3, now - 3 * day, join(root, name(2)));
    await add(4, now, undefined);
    await add(
      5,
      now - 3 * day,
      undefined,
      '{"type":"custom","customType":"harmony-secondary-session"}\n',
    );
    const plan = await planRetention(home, active, policy, now);
    expect(plan.archive.map((a) => a.name)).toEqual([name(1)]);
    expect(
      await applyRetention(home, active, policy, now, plan, () => false),
    ).toMatchObject({ archived: 0, deleted: 0 });
    expect(
      await applyRetention(home, active, policy, now, plan, () => true),
    ).toEqual({ archived: 1, deleted: 0, skipped: 0, stopped: false });
    const [archive] = await readdir(archived);
    assert.ok(archive);
    expect(archive.endsWith(name(1) + ".gz")).toBe(true);
    expect((await lstat(archived)).mode & 0o777).toBe(0o700);
    expect((await lstat(join(archived, archive))).mode & 0o777).toBe(0o600);
    expect(
      gunzipSync(await readFile(join(archived, archive))).toString("utf8"),
    ).toBe(bytes);
    expect(existsSync(state)).toBe(true);
    expect(
      (await readdir(root)).filter((n) => n.endsWith(".jsonl")).sort(),
    ).toEqual([0, 2, 3, 4, 5].map(name));

    const deadline = Number(archive.split("_", 1)[0]) + 4 * day;
    expect(
      (await planRetention(home, active, policy, deadline - 1)).purge,
    ).toHaveLength(0);
    let expiring = await planRetention(home, active, policy, deadline);
    expect(expiring.purge).toHaveLength(1);
    await chmod(join(archived, archive), 0o640);
    expect(
      await applyRetention(
        home,
        active,
        policy,
        deadline,
        expiring,
        () => true,
      ),
    ).toMatchObject({ stopped: true, deleted: 0 });
    await chmod(join(archived, archive), 0o600);
    const laterName =
      String(Number(archive.split("_", 1)[0]) + day) + "_" + name(1) + ".gz";
    await writeFile(
      join(archived, laterName),
      await readFile(join(archived, archive)),
      { mode: 0o600 },
    );
    expiring = await planRetention(home, active, policy, deadline);
    expect(
      await applyRetention(
        home,
        active,
        policy,
        deadline,
        expiring,
        () => true,
      ),
    ).toMatchObject({ deleted: 1 });
    expect((await readdir(archived)).includes(archive)).toBe(false);
    expect(existsSync(state)).toBe(true); // Another copy is recoverable.
    expiring = await planRetention(home, active, policy, deadline + day);
    expect(expiring.purge.some((item) => item.name === laterName)).toBe(true);
    await writeFile(join(root, ".library"), "unavailable", { mode: 0o600 });
    const result = await applyRetention(
      home,
      active,
      policy,
      deadline + day,
      expiring,
      () => true,
    );
    expect(result.deleted).toBeGreaterThan(0);
    expect(result.auxiliaryPending).toBe(result.deleted);
    expect((await readdir(archived)).includes(laterName)).toBe(false);
    expect(existsSync(state)).toBe(false);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}, 10_000);

test("keeps the original and blocks purge when interrupted after publishing a verified copy", async () => {
  const home = await mkdtemp(join(tmpdir(), "harmony-session-interrupted-"));
  const root = join(home, ".pi", "harmony", "sessions");
  const archived = join(root, "archived");
  const source = join(root, name(1));
  const now = Date.now();
  const bytes =
    JSON.stringify({
      type: "session",
      id: id(1),
      version: 3,
      cwd: "/project",
    }) + "\n";
  try {
    await mkdir(root, { mode: 0o700, recursive: true });
    await writeFile(source, bytes, { mode: 0o600 });
    await utimes(source, new Date(), new Date(now - 3 * day));
    const plan = await planRetention(home, active, policy, now);
    const beforePublish = () =>
      !existsSync(archived) ||
      !readdirSync(archived).some((path) => path.endsWith(".gz"));
    expect(
      await applyRetention(home, active, policy, now, plan, beforePublish),
    ).toMatchObject({ archived: 0, deleted: 0 });
    expect(await readFile(source, "utf8")).toBe(bytes);
    const [copy] = await readdir(archived);
    assert.ok(copy);
    expect(gunzipSync(await readFile(join(archived, copy))).toString()).toBe(
      bytes,
    );
    const later = await planRetention(home, active, policy, now + 10 * day);
    expect(later.archive).toHaveLength(0);
    expect(later.purge).toHaveLength(0);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("a bounded retention scan advances beyond protected histories across passes", async () => {
  const home = await mkdtemp(join(tmpdir(), "harmony-retention-cursor-"));
  const root = join(home, ".pi", "harmony", "sessions");
  const now = Date.now();
  try {
    await mkdir(root, { mode: 0o700, recursive: true });
    for (const n of [1, 2, 3]) {
      await writeFile(
        join(root, name(n)),
        JSON.stringify({
          type: "session",
          id: id(n),
          version: 3,
          cwd: "/project",
        }) +
          "\n" +
          (n < 3
            ? JSON.stringify({
                type: "custom",
                customType: "harmony-secondary-session",
              }) + "\n"
            : ""),
        { mode: 0o600 },
      );
      await utimes(join(root, name(n)), new Date(), new Date(now - 3 * day));
    }
    for (const n of [1, 2]) {
      const plan = await planRetention(home, active, policy, now, 1);
      expect(plan.archive).toHaveLength(0);
      expect(plan.next).toBe(name(n));
      await advanceEmptyRetentionScan(home, plan, () => true);
    }
    const plan = await planRetention(home, active, policy, now, 1);
    expect(plan.archive.map((item) => item.name)).toEqual([name(3)]);
    expect(
      (await applyRetention(home, active, policy, now, plan, () => true))
        .archived,
    ).toBe(1);
    expect(
      (await planRetention(home, active, policy, now, 1)).after,
    ).toBeUndefined();
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
