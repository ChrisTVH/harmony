import assert from "node:assert/strict";
import { test } from "bun:test";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  asideLine,
  bindAsideSource,
  readAsideSources,
} from "../../../src/tui/aside/sources.ts";

test("aside sources are UI-only, isolate registrations and omit empty/error sections", () => {
  const ui = { mode: "tui", hasUI: true } as ExtensionContext;
  const disabled = { mode: "tui", hasUI: false } as ExtensionContext;
  const rpc = { mode: "rpc", hasUI: true } as ExtensionContext;
  const primary = {} as ExtensionAPI;
  const other = {} as ExtensionAPI;
  let reads = 0;
  bindAsideSource(primary, "Memory", () => []);
  bindAsideSource(primary, "Goals", () => {
    throw new Error("unverified");
  });
  bindAsideSource(primary, "Secrets", (ctx) => {
    assert.equal(ctx, ui);
    reads++;
    return ["1 active session grant"];
  });
  assert.deepEqual(readAsideSources(primary, disabled), []);
  assert.deepEqual(readAsideSources(primary, rpc), []);
  assert.deepEqual(readAsideSources(other, ui), []);
  assert.equal(reads, 0);
  assert.deepEqual(readAsideSources(primary, ui), [
    { label: "Secrets", rows: ["1 active session grant"] },
  ]);
  assert.equal(reads, 1);
});

test("aside lines are bounded and cannot inject terminal escapes or new rows", () => {
  assert.equal(
    asideLine("\x1b]title\u001b\\ on\r\nnext\u202e\x07"),
    "]title \\ on next",
  );
  assert.equal([...asideLine("界".repeat(400))].length, 128);
});

test("SSH grant display checks session and live pipe without walking the transcript", async () => {
  const { commandLaunch, grantCurrent, grantDisplayCurrent } =
    await import("../../../src/secret/ssh/session.ts");
  const previous = process.env.HARMONY_SECRET_SSH;
  try {
    process.env.HARMONY_SECRET_SSH = "1";
    let session = "owned";
    let open = true;
    let scans = 0;
    const model = {
      api: "openai-completions",
      provider: "fixture",
      id: "fixture",
      baseUrl: "https://example.invalid",
    };
    const ctx = {
      mode: "tui",
      hasUI: true,
      cwd: "/fixture",
      model,
      sessionManager: {
        getSessionId: () => session,
        getBranch: () => {
          scans++;
          return [];
        },
      },
    } as unknown as ExtensionContext;
    const rule = process.env.HARMONY_PERMISSION_RULES;
    process.env.HARMONY_PERMISSION_RULES = "fixture";
    try {
      const grant = {
        pipe: {
          isOpen: () => open,
          close() {},
          async run() {
            return { status: "unknown" as const };
          },
          async list() {
            return { status: "unknown" as const };
          },
          async execute() {
            return { status: "unknown" as const };
          },
        },
        model,
        cwd: ctx.cwd,
        session,
        leaf: "leaf",
        rules: "fixture",
        launch: commandLaunch(),
        config: process.env.HARMONY_SECRET_SSH_COMMANDS,
        commands: [],
        listDirectories: false,
        flexible: false,
        destination: "fixture",
        resource: "fixture",
      };
      assert.equal(grantDisplayCurrent(ctx, grant), true);
      session = "other";
      assert.equal(grantDisplayCurrent(ctx, grant), false);
      session = "owned";
      open = false;
      assert.equal(grantDisplayCurrent(ctx, grant), false);
      assert.equal(scans, 0);
      open = true;
      assert.equal(grantCurrent(ctx, grant), false);
      assert.equal(scans, 1);
    } finally {
      if (rule === undefined) delete process.env.HARMONY_PERMISSION_RULES;
      else process.env.HARMONY_PERMISSION_RULES = rule;
    }
  } finally {
    if (previous === undefined) delete process.env.HARMONY_SECRET_SSH;
    else process.env.HARMONY_SECRET_SSH = previous;
  }
});

test("Knowledge overview shows exact status counts in the 29-column budget", async () => {
  const { knowledgeOverviewRows } =
    await import("../../../src/knowledge/aside.ts");
  const fixture = {
    plans: { draft: 100, approved: 101, revision_pending: 102 },
    tasks: { pending: 121, in_progress: 122, completed: 123, cancelled: 124 },
    notes: 199,
    archived: { plans: 1234, tasks: 4321, notes: 4445 },
  };
  const rows = knowledgeOverviewRows(fixture);
  assert.deepEqual(rows, [
    "303 plans",
    "490 tasks",
    "199 notes",
    "Plans: 101 approved",
    "100 draft · 102 in review",
    "122 in progress · 121 todo",
    "123 done · 124 cancelled",
    "Archived: P1234 T4321 N4445",
  ]);
  assert.ok(rows.every((row) => row.length <= 29));
  assert.deepEqual(knowledgeOverviewRows({ ...fixture, notes: 12_000 }), []);
  assert.deepEqual(
    knowledgeOverviewRows({ ...fixture, noteContents: "Do not display" }),
    [],
  );
});

test.skipIf(process.platform !== "linux")(
  "Knowledge refresh fingerprint detects changes without creating or following storage",
  async () => {
    const { mkdir, mkdtemp, lstat, rm, symlink, writeFile } =
      await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { knowledgeAsideFingerprint } =
      await import("../../../src/knowledge/aside-fingerprint.ts");
    const root = await mkdtemp(
      join(tmpdir(), "harmony-knowledge-fingerprint-"),
    );
    try {
      const info = await lstat(root, { bigint: true });
      const id: [string, string] = [info.dev.toString(), info.ino.toString()];
      const scope = { root, cwd: root, root_identity: id, cwd_identity: id };
      const home = join(root, ".harmony");
      assert.equal(await knowledgeAsideFingerprint(scope), "missing");
      await assert.rejects(lstat(home), { code: "ENOENT" });
      await mkdir(home, { mode: 0o700 });
      const file = join(home, "knowledge.sqlite3");
      await writeFile(file, "metadata-only fixture", { mode: 0o600 });
      const initial = await knowledgeAsideFingerprint(scope);
      assert.equal(await knowledgeAsideFingerprint(scope), initial);
      const sidecar = file + "-wal";
      await writeFile(sidecar, "new", { mode: 0o600 });
      assert.notEqual(await knowledgeAsideFingerprint(scope), initial);
      await rm(sidecar);
      await symlink(file, sidecar);
      await assert.rejects(
        knowledgeAsideFingerprint(scope),
        /Unsafe Knowledge database metadata/u,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
