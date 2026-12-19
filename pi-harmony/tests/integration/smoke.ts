import assert from "node:assert/strict";
import { test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { harmonyBin, piCli, searchFixtureBin } from "../fixtures/paths.ts";

type Fixture = {
  name: string;
  extension: string;
  marker: string;
  linux?: true;
  args?: string[];
  env?: (cwd: string) => Record<string, string>;
  setup?: (cwd: string) => Promise<void>;
};

const fixtures: Fixture[] = [
  {
    name: "virtual scratch",
    extension: "scratch/scratch-pi.ts",
    marker:
      "Pi virtual scratch is bounded, private and cleared on branch changes",
  },
  {
    name: "permissive mode",
    extension: "preferences/permissive-pi.ts",
    linux: true,
    marker:
      "managed reviews, exact external grants and strict fallback verified",
    env: (cwd) => ({
      HARMONY_READ_ROOT: cwd,
      HARMONY_EXTERNAL_READ_ROOT: join(cwd, "..", "external"),
      HARMONY_APPLY_PATCH_ROOT: cwd,
      HARMONY_APPLY_PATCH_TRUSTED: "1",
      HARMONY_TERMINAL_ROOT: cwd,
      HARMONY_TERMINAL_MODE: "isolated",
      HARMONY_TERMINAL_FILES: "[]",
      HARMONY_PERMISSION_RULES: JSON.stringify({
        profile: "fixture",
        profiles: {
          fixture: [
            { action: "read", resource: "*", effect: "allow" },
            {
              action: "read",
              resource: "managed-dir/within.txt",
              effect: "ask",
            },
            { action: "read", resource: "optional.txt", effect: "ask" },
            { action: "discover", resource: "*", effect: "allow" },
            { action: "discover", resource: "review-list", effect: "ask" },
            { action: "discover", resource: "managed-dir", effect: "ask" },
            { action: "patch.apply", resource: "*", effect: "ask" },
            { action: "terminal.exec", resource: "*", effect: "ask" },
            { action: "terminal.observe", resource: "*", effect: "allow" },
            { action: "web.fetch", resource: "*", effect: "ask" },
            {
              action: "external_directory",
              resource: join(cwd, "..", "external"),
              effect: "ask",
            },
          ],
        },
        force_ask: [
          { action: "read", resource: "managed.txt", effect: "ask" },
          {
            action: "web.fetch",
            resource: "https://managed.example/",
            effect: "ask",
          },
        ],
        hard_deny: [
          {
            action: "web.fetch",
            resource: "https://denied.example/",
            effect: "deny",
          },
        ],
        no_save: [{ action: "read", resource: "managed-dir", effect: "deny" }],
      }),
    }),
    async setup(cwd) {
      const external = join(cwd, "..", "external");
      await Promise.all([
        mkdir(external),
        mkdir(join(cwd, "review-list")),
        mkdir(join(cwd, "managed-dir")),
        mkdir(join(cwd, ".harmony")),
      ]);
      await Promise.all([
        writeFile(join(cwd, "optional.txt"), "optional fixture"),
        writeFile(join(cwd, ".harmony", ".gitignore"), "/*\n"),
        writeFile(join(cwd, "managed.txt"), "managed fixture"),
        writeFile(
          join(cwd, "managed-dir", "within.txt"),
          "managed shared fixture",
        ),
        writeFile(join(external, "first.txt"), "first fixture"),
        writeFile(join(external, "second.txt"), "second fixture"),
        writeFile(join(external, ".env"), "synthetic fixture"),
      ]);
    },
  },
  {
    name: "approval preferences",
    extension: "preferences/approval-pi.ts",
    linux: true,
    marker: "grouped settings, tools, harness and strict fallback verified",
    env: (cwd) => ({
      HARMONY_TERMINAL_ROOT: cwd,
      HARMONY_TERMINAL_TRUSTED: "1",
    }),
    async setup(cwd) {
      const folder = join(cwd, "..", "home", ".pi", "harmony");
      await mkdir(folder, { recursive: true });
      await writeFile(
        join(folder, "preferences.toml"),
        [
          "version = 1",
          "[approvals.low_risk]",
          "remember_questions = false",
          "[approvals.moderate_risk]",
          "confirm_ssh_listings = true",
          "[approvals.high_risk]",
          "remember_http_credentials = false",
          "[tools.read]",
          "default_lines = 2",
          "[tools.terminal]",
          "foreground_wait_ms = 0",
          "[harness]",
          "announce_instruction_reload = false",
          "announce_terminal_job_start = false",
        ].join("\n"),
      );
      await writeFile(
        join(cwd, "sample.txt"),
        "first\nsecond\nthird\nfourth\n",
      );
    },
  },
  {
    name: "operator commands",
    extension: "commands/router-pi.ts",
    marker: "operator commands and editor completion",
    env: () => ({ HARMONY_ORCHESTRATION_ENABLED: "1" }),
  },
  {
    name: "office documents",
    extension: "read/office-pi.ts",
    marker: "sections and restricted embedded assets verified",
    linux: true,
  },
  {
    name: "standalone status",
    extension: "status/standalone-pi.ts",
    marker: "standalone Harmony Status registered",
    args: [
      "-e",
      fileURLToPath(new URL("../../extensions/status.ts", import.meta.url)),
    ],
  },
  {
    name: "patch syntax",
    extension: "patch/syntax-pi.ts",
    marker: "grammar error and UTF-8 JSONL limits",
  },
  {
    name: "patch apply",
    extension: "patch/apply-pi.ts",
    marker: "authorized change",
    linux: true,
  },
  {
    name: "plan state",
    extension: "plan/plan-pi.ts",
    marker: "branch, revision, clear and disk resume",
  },
  {
    name: "question form",
    extension: "questions/question-pi.ts",
    marker: "free-form answer, cancellation",
  },
  {
    name: "read formats",
    extension: "read/read-pi.ts",
    marker: "PDF text, visual page",
    linux: true,
    args: ["--provider", "harmony-fixture", "--model", "text-only"],
    env: () => ({ HARMONY_TEST_PDF: "1" }),
    setup: async (cwd) => {
      const outside = join(cwd, "..", "outside.txt");
      await writeFile(outside, "outside the project");
      await Promise.all([
        writeFile(join(cwd, "note.txt"), "first\nsecond\nthird"),
        writeFile(join(cwd, "binary"), Buffer.from([0])),
        symlink(outside, join(cwd, "shortcut")),
      ]);
    },
  },
  {
    name: "read approval",
    extension: "read/approval-pi.ts",
    marker: "exact read approval",
    linux: true,
  },
  {
    name: "exact external read and local patch approvals",
    extension: "read/external-once-pi.ts",
    linux: true,
    marker:
      "one-time external reads, scoped permissive patches, and explicit operator cancellation",
    env: (cwd) => ({
      HARMONY_READ_ROOT: cwd,
      HARMONY_REQUIRE_READ_ROOT: "1",
      HARMONY_APPLY_PATCH_ROOT: cwd,
      HARMONY_APPLY_PATCH_TRUSTED: "1",
      HARMONY_PERMISSION_RULES: JSON.stringify({
        profile: "fixture",
        profiles: {
          fixture: [
            { action: "read", resource: "*", effect: "allow" },
            { action: "external_directory", resource: "*", effect: "ask" },
            { action: "patch.apply", resource: "*", effect: "ask" },
          ],
        },
        force_ask: [
          { action: "patch.apply", resource: "managed.md", effect: "ask" },
        ],
        hard_deny: [
          {
            action: "read",
            resource: join(cwd, "..", "home", "docs", "denied.txt"),
            effect: "deny",
          },
        ],
      }),
    }),
  },
  {
    name: "visual approval",
    extension: "read/visual-approval-pi.ts",
    marker: "reviewed multiframe PNG and PDF page",
    linux: true,
  },
  {
    name: "terminal sessions",
    extension: "terminal/terminal-pi.ts",
    marker: "PTY input, result and session cleanup",
    linux: true,
    env: (cwd) => ({
      HARMONY_TERMINAL_TRUSTED: "1",
      HARMONY_TERMINAL_ROOT: cwd,
    }),
  },
  {
    name: "terminal lifecycle",
    extension: "terminal/lifecycle-pi.ts",
    marker: "model parking, revocation and approval reporting",
    linux: true,
    args: ["--provider", "terminal-lifecycle-fixture", "--model", "native"],
    env: (cwd) => ({
      HARMONY_TERMINAL_TRUSTED: "1",
      HARMONY_TERMINAL_ROOT: cwd,
    }),
  },
  {
    name: "terminal isolation",
    extension: "terminal/isolation-pi.ts",
    marker: "isolated snapshots, private tmp, PTY, and namespace cleanup",
    linux: true,
    env: (cwd) => ({
      HARMONY_TERMINAL_ROOT: cwd,
      HARMONY_TERMINAL_MODE: "isolated",
      HARMONY_TERMINAL_TRUSTED: "1",
      HARMONY_TEST_SECRET: "synthetic-fixture",
      HARMONY_PERMISSION_RULES: JSON.stringify({
        profile: "operator",
        profiles: {
          operator: [
            { action: "read", resource: "note.txt", effect: "allow" },
            { action: "terminal.exec", resource: "*", effect: "allow" },
            {
              action: "terminal.exec",
              resource: "printf denied",
              effect: "deny",
            },
            { action: "terminal.input", resource: "*", effect: "ask" },
            { action: "terminal.observe", resource: "*", effect: "allow" },
            { action: "terminal.cancel", resource: "*", effect: "allow" },
          ],
        },
      }),
      HARMONY_TERMINAL_FILES: '["note.txt"]',
      SSH_AUTH_SOCK: "/tmp/synthetic-ssh-fixture",
    }),
  },
  {
    name: "web fetch",
    extension: "webfetch/webfetch-pi.ts",
    marker: "approval and exact normalized URL",
  },
  {
    name: "web search",
    extension: "websearch/websearch-pi.ts",
    marker: "sources, empty, structured error",
    env: () => ({ HARMONY_BIN: searchFixtureBin }),
  },
];

for (const fixture of fixtures) {
  test.skipIf(
    !piCli || (fixture.linux === true && process.platform !== "linux"),
  )(
    "Pi offline smoke: " + fixture.name,
    async () => {
      assert.ok(piCli);
      const sandbox = await mkdtemp(join(tmpdir(), "harmony-pi-smoke-"));
      try {
        const cwd = join(sandbox, "project");
        const home = join(sandbox, "home");
        await Promise.all([mkdir(cwd), mkdir(home)]);
        await fixture.setup?.(cwd);
        const extension = fileURLToPath(
          new URL(fixture.extension, import.meta.url),
        );
        const child = Bun.spawn(
          [
            process.execPath,
            piCli,
            "--mode",
            "rpc",
            "--no-session",
            "--no-extensions",
            "--no-builtin-tools",
            "--no-skills",
            "--no-context-files",
            "--no-prompt-templates",
            "-e",
            extension,
            ...(fixture.args ?? []),
          ],
          {
            cwd,
            env: {
              HOME: home,
              PATH: process.env.PATH,
              TERM: "dumb",
              PI_OFFLINE: "1",
              HARMONY_BIN: harmonyBin,
              ...fixture.env?.(cwd),
            },
            stdin: "pipe",
            stdout: "pipe",
            stderr: "pipe",
          },
        );
        const timer = setTimeout(() => child.kill("SIGKILL"), 20_000);
        try {
          const [code, stdout, stderr] = await Promise.all([
            child.exited,
            new Response(child.stdout).text(),
            new Response(child.stderr).text(),
          ]);
          assert.equal(code, 0, stderr || stdout);
          assert.ok(
            stdout.includes(fixture.marker),
            "Pi did not run the expected scenario:\n" + stdout + stderr,
          );
        } finally {
          clearTimeout(timer);
          if (child.exitCode === null) child.kill("SIGKILL");
          await child.exited;
        }
      } finally {
        await rm(sandbox, { recursive: true, force: true });
      }
    },
    25_000,
  );
}
