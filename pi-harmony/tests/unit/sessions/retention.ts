import { expect, test } from "bun:test";
import {
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  defaultSnapshot,
  parsePreferences,
} from "../../../src/preferences/schema.ts";
import {
  previewRetention,
  startupPreviewDue,
} from "../../../src/sessions/retention/policy.ts";

const hour = 3_600_000,
  day = 24 * hour;
const now = Date.UTC(2026, 11, 16);
const policy = {
  ...defaultSnapshot.session_retention!,
  archive_after_days: 2,
  startup_check_hours: 3,
};

test("accepts configured retention and returns field-specific range diagnostics", () => {
  expect(
    parsePreferences({
      ...defaultSnapshot,
      source: "file",
      session_retention: policy,
    }).session_retention,
  ).toEqual(policy);
  expect(
    parsePreferences({
      ...defaultSnapshot,
      source: "file",
      session_retention: { ...policy, archive_after_days: 0 },
    }).source,
  ).toBe("invalid");
  const diagnostic = {
    code: "range",
    field: "session_retention.startup_check_hours",
  } as const;
  expect(
    parsePreferences({ ...defaultSnapshot, source: "invalid", diagnostic })
      .diagnostic,
  ).toEqual(diagnostic);
});

test("uses the configured startup interval at its exact boundary", () => {
  expect(startupPreviewDue(now, undefined, 3)).toBe(true);
  expect(startupPreviewDue(now, undefined, 0)).toBe(false);
  expect(startupPreviewDue(now, now - 3 * hour + 1, 3)).toBe(false);
  expect(startupPreviewDue(now, now - 3 * hour, 3)).toBe(true);
  expect(startupPreviewDue(now, now + 1, 3)).toBe(true);
});

test("retention previews are metadata-only and ignore the open session, subsessions and links", async () => {
  const home = await mkdtemp(join(tmpdir(), "harmony-retention-"));
  const dir = join(home, ".pi", "harmony", "sessions");
  const id = (number: number) => `11111111-1111-4111-8111-00000000000${number}`;
  const name = (number: number) =>
    `2026-12-10T12-00-00-000Z_${id(number)}.jsonl`;
  const active = { id: id(2), filename: name(6) };
  const keep = "fixture contents";
  try {
    const secondary = join(dir, "secondary");
    await mkdir(secondary, { recursive: true, mode: 0o700 });
    const add = async (dir: string, number: number, time: number) => {
      const path = join(dir, name(number));
      await writeFile(path, keep, { mode: 0o600 });
      await utimes(path, new Date(time), new Date(time));
    };
    await add(dir, 1, now - 2 * day);
    await add(dir, 2, now - 10 * day); // Excluded by session ID.
    await add(dir, 6, now - 10 * day); // Excluded by exact filename, even with a different header ID.
    await add(dir, 3, now - 2 * day + 1_000);
    await add(secondary, 4, now - 10 * day);
    await symlink(join(dir, name(1)), join(dir, name(5)));
    const before = (await readdir(dir)).sort();
    expect(await previewRetention(home, active, policy, now)).toEqual({
      candidates: 1,
      truncated: false,
    });
    expect(
      await previewRetention(
        home,
        active,
        { ...policy, archive_after_days: 3 },
        now,
      ),
    ).toEqual({ candidates: 0, truncated: false });
    expect(
      await previewRetention(
        home,
        active,
        { ...policy, startup_check_hours: 0 },
        now,
        () => true,
      ),
    ).toBeUndefined();
    expect(
      await previewRetention(home, active, policy, now, () => false),
    ).toBeUndefined();
    expect((await readdir(dir)).sort()).toEqual(before);
    expect(
      (await previewRetention(home, active, policy, now, () => true))
        ?.candidates,
    ).toBe(1);
    expect(
      await previewRetention(home, active, policy, now + 2 * hour, () => true),
    ).toBeUndefined();
    expect(
      (await previewRetention(home, active, policy, now + 3 * hour, () => true))
        ?.candidates,
    ).toBe(2);
    const marker = join(dir, ".retention-preview-ms");
    await writeFile(marker, "damaged");
    expect(
      (await previewRetention(home, active, policy, now, () => true))
        ?.candidates,
    ).toBe(1);
    expect(await readFile(marker, "utf8")).toBe(String(now));
    expect(await readFile(join(dir, name(1)), "utf8")).toBe(keep);
    expect(
      (await readdir(dir))
        .filter((entry) => entry !== ".retention-preview-ms")
        .sort(),
    ).toEqual(before);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
