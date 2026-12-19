import assert from "node:assert/strict";
import { spawn, spawnSync, type SpawnSyncReturns } from "node:child_process";
import { once } from "node:events";
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { test } from "bun:test";
import { Type } from "typebox";
import { checked } from "../../fixtures/pi.ts";
import { harmonyBin, piCli } from "../../fixtures/paths.ts";
import { parseRpcEvent } from "../../fixtures/rpc.ts";
import {
  resumeProfile,
  resumeContext,
  formatHarmonyExitNotice,
} from "../../../src/tui/host/session-exit.ts";

const fish = Bun.which("fish");
const launcher = fileURLToPath(
  new URL("../../../launcher/pi", import.meta.url),
);
const fishShim = fileURLToPath(
  new URL("../../../launcher/pi.fish", import.meta.url),
);
const pkg = fileURLToPath(new URL("../../../", import.meta.url));
const State = Type.Object({
  data: Type.Object({ sessionFile: Type.Optional(Type.String()) }),
});
const Commands = Type.Object({
  data: Type.Object({
    commands: Type.Array(Type.Object({ name: Type.String() })),
  }),
});

test.skipIf(!piCli || process.platform !== "linux")(
  "portable Pi launcher separates Harmony and native sessions",
  async () => {
    assert.ok(piCli);
    const sandbox = await mkdtemp(join(tmpdir(), "harmony-pi-launcher-"));
    const home = join(sandbox, "home");
    const bin = join(home, ".bun", "bin");
    const localBin = join(home, ".local", "bin");
    const installed = join(localBin, "pi");
    const agent = join(home, ".pi", "agent");
    const cwd = join(sandbox, "project");
    const sessionDir = join(home, ".pi", "harmony", "sessions");
    async function inspect(
      command: string,
      ...args: string[]
    ): Promise<{ path?: string; harmony: boolean; mcp: boolean }> {
      const child = spawn(command, [...args, "--mode", "rpc"], {
        cwd,
        env: {
          HOME: home,
          PATH: localBin + ":" + process.env.PATH,
          PI_OFFLINE: "1",
          TERM: "dumb",
          HARMONY_BIN: harmonyBin,
        },
        stdio: ["pipe", "pipe", "pipe"],
      });
      const closed = once(child, "close");
      const lines = createInterface({ input: child.stdout });
      let diagnostics = "";
      child.stderr.setEncoding("utf8").on("data", (chunk) => {
        diagnostics += chunk;
      });
      const timeout = setTimeout(() => child.kill("SIGKILL"), 10_000);
      try {
        child.stdin.write(
          '{"id":"state","type":"get_state"}\n{"id":"commands","type":"get_commands"}\n',
        );
        let state: ReturnType<typeof checked<typeof State>> | undefined;
        let commands: ReturnType<typeof checked<typeof Commands>> | undefined;
        for await (const line of lines) {
          const event = parseRpcEvent(line);
          if (event?.success && event.id === "state")
            state = checked(State, JSON.parse(line));
          if (event?.success && event.id === "commands")
            commands = checked(Commands, JSON.parse(line));
          if (state && commands)
            return {
              path: state.data.sessionFile,
              harmony: commands.data.commands.some(
                (command) => command.name === "harmony",
              ),
              mcp: commands.data.commands.some(
                (command) => command.name === "mcp",
              ),
            };
        }
        throw new Error("The Pi launcher did not answer RPC: " + diagnostics);
      } finally {
        clearTimeout(timeout);
        lines.close();
        child.stdin.end();
        child.kill("SIGTERM");
        await closed;
      }
    }
    try {
      await Promise.all([
        mkdir(bin, { recursive: true }),
        mkdir(agent, { recursive: true }),
        mkdir(localBin, { recursive: true }),
        mkdir(cwd),
      ]);
      await Promise.all([
        symlink(process.execPath, join(bin, "bun")),
        copyFile(launcher, installed),
        symlink(piCli, join(bin, "pi")),
        writeFile(
          join(agent, "settings.json"),
          JSON.stringify({ packages: [pkg] }),
        ),
      ]);
      const standard = await inspect("/bin/sh", "-c", 'exec pi "$@"', "sh");
      assert.ok(standard.harmony && standard.mcp && standard.path);
      assert.equal(dirname(standard.path), sessionDir);
      assert.equal((await stat(sessionDir)).mode & 0o777, 0o700);
      const native = await inspect(installed, "--native");
      assert.ok(native.harmony && native.mcp && native.path);
      assert.equal(dirname(dirname(native.path)), join(agent, "sessions"));
      await chmod(sessionDir, 0o750);
      const ephemeral = fish
        ? await inspect(
            fish,
            "--no-config",
            "-c",
            'source "$argv[1]"; pi $argv[2..-1]',
            fishShim,
            "--no-session",
          )
        : await inspect(installed, "--no-session");
      assert.ok(ephemeral.harmony && ephemeral.mcp && !ephemeral.path);
      const optedIn = await inspect(installed, "--with-mcp", "--no-session");
      assert.ok(optedIn.harmony && optedIn.mcp && !optedIn.path);
      assert.equal(
        (await inspect(installed, "--with-mcp", "--no-session", "--no-mcp"))
          .mcp,
        false,
      );
      const explicit = join(sandbox, "override");
      assert.equal(
        dirname(
          (await inspect(installed, "--session-dir", explicit)).path ?? "",
        ),
        explicit,
      );
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  },
  45_000,
);

test.skipIf(process.platform !== "linux")(
  "launcher distinguishes session flags from unrelated argument values",
  async () => {
    const home = await mkdtemp(join(tmpdir(), "harmony-launcher-args-"));
    try {
      const bin = join(home, ".bun", "bin");
      const sessionDir = join(home, ".pi", "harmony", "sessions");
      await Promise.all([
        mkdir(bin, { recursive: true }),
        mkdir(sessionDir, { recursive: true, mode: 0o750 }),
      ]);
      const modes = [
        "WEB",
        "PATCH",
        "PATCH_STATUS",
        "TERMINAL",
        "DELEGATE",
        "COMPOSE",
        "WORKER",
        "REPL",
        "CONTINUATION",
      ];
      const flags = [
        "HARMONY_CODEMODE",
        ...modes.map((mode) => "HARMONY_CODEMODE_" + mode),
      ];
      const independent = [
        "HARMONY_WEBFETCH_ENABLED",
        "HARMONY_WEBSEARCH_MODE",
        "HARMONY_APPLY_PATCH_TRUSTED",
        "HARMONY_TERMINAL_MODE",
        "HARMONY_SECONDARY_ENABLED",
      ];
      const report = [...flags, ...independent, "HARMONY_PERMISSION_RULES"]
        .map((name) => `printf '%s\\000' "\${${name}-unset}"`)
        .join("\n");
      await writeFile(
        join(bin, "bun"),
        "#!/bin/sh\n" + report + '\nfor arg do printf "%s\\000" "$arg"; done\n',
        { mode: 0o700 },
      );
      const launchWith = (env: NodeJS.ProcessEnv, ...args: string[]) =>
        spawnSync("/bin/sh", [launcher, ...args], {
          cwd: home,
          env: { HOME: home, PATH: process.env.PATH, ...env },
          encoding: "utf8",
        });
      const launch = (...args: string[]) => launchWith({}, ...args);
      const reported = (result: ReturnType<typeof launch>): string[] =>
        result.stdout.split("\0").slice(0, flags.length + independent.length);
      assert.deepEqual(reported(launch("--no-session")), [
        ...flags.map(() => "1"),
        "1",
        ...independent.slice(1).map(() => "unset"),
      ]);
      const versioned = launchWith({ HARMONY_READ_ROOT: home }, "--no-session");
      assert.deepEqual(reported(versioned).slice(flags.length), [
        "1",
        "unset",
        "1",
        "isolated",
        "unset",
      ]);
      const rules = (
        result: ReturnType<typeof launch>,
      ): { force_ask?: unknown } =>
        JSON.parse(
          result.stdout.split("\0")[flags.length + independent.length]!,
        );
      assert.equal(rules(versioned).force_ask, undefined);
      assert.equal(
        rules(
          launchWith(
            {
              HARMONY_READ_ROOT: home,
              HARMONY_APPLY_PATCH_ROOT: home,
              HARMONY_APPLY_PATCH_TRUSTED: "1",
            },
            "--no-session",
          ),
        ).force_ask,
        undefined,
      );
      assert.equal(
        rules(
          launchWith(
            { HARMONY_READ_ROOT: home, HARMONY_FULL_TOOLSET: "0" },
            "--no-session",
          ),
        ).force_ask,
        undefined,
      );
      assert.deepEqual(
        reported(
          launchWith(
            { HARMONY_READ_ROOT: home, HARMONY_WEBFETCH_ENABLED: "0" },
            "--no-session",
          ),
        ).slice(flags.length),
        ["0", "unset", "1", "isolated", "unset"],
      );
      assert.deepEqual(
        reported(
          launchWith(
            { HARMONY_READ_ROOT: home, HARMONY_TERMINAL_FILES: '["note.txt"]' },
            "--no-session",
          ),
        ).slice(flags.length),
        ["1", "unset", "1", "unset", "unset"],
      );
      assert.ok(
        reported(
          launchWith(
            { HARMONY_READ_ROOT: home, HARMONY_FULL_TOOLSET: "0" },
            "--no-session",
          ),
        )
          .slice(flags.length)
          .every((value) => value === "unset"),
      );
      assert.ok(
        reported(
          launchWith(
            { HARMONY_READ_ROOT: home, HARMONY_PERMISSION_RULES: "{}" },
            "--no-session",
          ),
        )
          .slice(flags.length)
          .every((value) => value === "unset"),
      );
      assert.ok(
        reported(launch("--mcp-only", "--no-session"))
          .slice(flags.length)
          .every((value) => value === "unset"),
      );
      const worker = launchWith(
        {
          HARMONY_READ_ROOT: home,
          HARMONY_SECONDARY_ENDPOINT: "https://worker.invalid/chat/completions",
          HARMONY_SECONDARY_PROFILES:
            '[{"id":"reviewer","files":[],"question":false}]',
        },
        "--no-session",
      );
      assert.equal(reported(worker).at(-1), "1");
      assert.deepEqual(
        reported(
          launchWith(
            { HARMONY_CODEMODE: "0", HARMONY_CODEMODE_PATCH: "0" },
            "--no-session",
          ),
        ).slice(0, flags.length),
        flags.map((name) =>
          name === "HARMONY_CODEMODE" || name === "HARMONY_CODEMODE_PATCH"
            ? "0"
            : "1",
        ),
      );
      assert.ok(
        reported(launch("--native")).every((value) => value === "unset"),
      );
      assert.equal(launch("--name", "--no-session").status, 1);
      assert.equal(launch("--", "--no-session").status, 1);
      assert.equal(launch("--no-session").status, 0);
      const invalidWriterMode = launchWith(
        { HARMONY_SESSION_SINGLE_WRITER: "true" },
        "--no-session",
      );
      assert.equal(invalidWriterMode.status, 1);
      assert.match(
        invalidWriterMode.stderr,
        /HARMONY_SESSION_SINGLE_WRITER must be 0 or 1/,
      );
      assert.ok(
        !launch("--no-session").stdout.split("\0").includes("--no-mcp"),
      );
      assert.ok(
        launch("--no-session", "--no-mcp")
          .stdout.split("\0")
          .includes("--no-mcp"),
      );
      assert.ok(
        launch("--mcp-only", "--no-session")
          .stdout.split("\0")
          .includes(
            "mcp__*,list_mcp_resources,list_mcp_resource_templates,read_mcp_resource",
          ),
      );
      assert.equal(
        launch("--mcp-only", "--no-session", "--tools", "read").status,
        2,
      );
      assert.equal(launch("--mcp-only", "--no-session", "--no-mcp").status, 2);
      assert.equal(
        launch("--mcp-only", "--no-session", "--name", "--no-mcp").status,
        0,
      );
      assert.ok(
        !launch("--with-mcp", "--no-session")
          .stdout.split("\0")
          .includes("--no-mcp"),
      );
      assert.ok(
        launch("--no-session", "--name", "--with-mcp")
          .stdout.split("\0")
          .includes("--with-mcp"),
      );
      assert.ok(
        launch("--no-session", "--", "--with-mcp")
          .stdout.split("\0")
          .includes("--with-mcp"),
      );
      const named = launch(
        "--name",
        "--exclude-tools",
        "--session-dir",
        join(home, "elsewhere"),
      );
      assert.equal(named.status, 0, named.stderr);
      assert.deepEqual(named.stdout.split("\0").slice(-5), [
        "--name",
        "--exclude-tools",
        "--session-dir",
        join(home, "elsewhere"),
        "",
      ]);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform !== "linux")(
  "working directory selection preserves explicit exclusions, Git roots, and the normal no-Git resume shortcut",
  async () => {
    const box = await mkdtemp(join(tmpdir(), "harmony-workspace-"));
    try {
      const home = join(box, "home"),
        cwd = join(box, "work"),
        sub = join(cwd, "sub");
      const local = join(home, ".local/bin"),
        bin = join(home, ".bun/bin"),
        root = join(home, ".pi/harmony/sessions");
      await Promise.all([
        mkdir(local, { recursive: true }),
        mkdir(bin, { recursive: true }),
        mkdir(sub, { recursive: true }),
      ]);
      await symlink(harmonyBin, join(local, "harmony"));
      // Capture exactly the argv and environment delivered to Pi by an ordinary
      // persistent launch; no session data or real operator environment is used.
      await writeFile(
        join(bin, "bun"),
        "#!" +
          process.execPath +
          "\nconsole.log(JSON.stringify({args:process.argv.slice(5),env:process.env}));",
      );
      await chmod(join(bin, "bun"), 0o700);
      const launch = (
        where: string,
        extras: NodeJS.ProcessEnv = {},
        args: string[] = [],
      ) => {
        const result = spawnSync(launcher, args, {
          cwd: where,
          env: { HOME: home, PATH: process.env.PATH, ...extras },
          encoding: "utf8",
        });
        assert.equal(result.status, 0, result.stderr);
        return JSON.parse(result.stdout) as {
          args: string[];
          env: NodeJS.ProcessEnv;
        };
      };
      const normal = launch(cwd);
      assert.equal(normal.env.HARMONY_READ_ROOT, cwd);
      assert.equal(normal.env.HARMONY_DEFAULT_READ_ROOT, "cwd");
      assert.equal(normal.env.HARMONY_TERMINAL_MODE, undefined);
      assert.equal(normal.env.HARMONY_TERMINAL_FILES, undefined);
      assert.equal(normal.env.HARMONY_TERMINAL_PROJECT_PREFERENCES, undefined);
      assert.equal(normal.env.HARMONY_PROJECT_KNOWLEDGE, undefined);
      assert.equal(
        JSON.parse(normal.env.HARMONY_PERMISSION_RULES!).force_ask,
        undefined,
      );
      const profile = resumeProfile(normal.args, normal.env, home, cwd);
      assert.equal(profile, "standard");
      const id = "fixture-42";
      const session = {
        getCwd: () => cwd,
        getSessionId: () => id,
        getSessionFile: () => join(root, id + ".jsonl"),
        getSessionDir: () => root,
        getHeader: () => ({
          type: "session" as const,
          version: 3,
          id,
          cwd,
          timestamp: "2026-01-01",
        }),
      };
      const hint = formatHarmonyExitNotice(
        "To resume this session:\npi --session-dir " +
          root +
          " --session " +
          id +
          "\n",
        "Resume",
        root,
        resumeContext(session, cwd, cwd, root, profile),
      );
      assert.ok(hint?.includes("pi --session " + id + "\n"));
      const resumed = launch(cwd, {}, ["--session", id]);
      assert.equal(resumed.env.HARMONY_READ_ROOT, cwd);
      assert.equal(
        resumed.env.HARMONY_PERMISSION_RULES,
        normal.env.HARMONY_PERMISSION_RULES,
      );
      assert.equal(
        resumeProfile(resumed.args, resumed.env, home, cwd),
        "standard",
      );
      for (const root of [
        "",
        "relative",
        "/nonexistent/harmony-fixture",
        cwd,
      ]) {
        const custom = launch(cwd, { HARMONY_READ_ROOT: root });
        assert.equal(custom.env.HARMONY_READ_ROOT, root);
        assert.equal(custom.env.HARMONY_DEFAULT_READ_ROOT, "0");
        assert.equal(
          resumeProfile(custom.args, custom.env, home, cwd),
          "custom",
        );
      }
      for (const policy of ["--approve", "--no-approve"]) {
        const custom = launch(cwd, {}, [policy]);
        assert.equal(custom.env.HARMONY_READ_ROOT, cwd);
        assert.equal(
          resumeProfile(custom.args, custom.env, home, cwd),
          "custom",
        );
      }
      const privateDir = join(cwd, ".SSH", "sub");
      const appState = join(home, ".config", "app");
      await Promise.all([
        mkdir(privateDir, { recursive: true }),
        mkdir(appState, { recursive: true }),
      ]);
      assert.equal(
        launch(sub, { XDG_STATE_HOME: cwd }).env.HARMONY_READ_ROOT,
        "",
      );
      for (const unsafe of [
        home,
        box,
        "/",
        "/etc",
        "/tmp",
        privateDir,
        appState,
      ]) {
        const { env } = launch(unsafe);
        assert.equal(env.HARMONY_READ_ROOT, "", unsafe);
        assert.equal(env.HARMONY_PROJECT_KNOWLEDGE, undefined, unsafe);
      }
      await chmod(sub, 0o777);
      assert.equal(launch(sub).env.HARMONY_READ_ROOT, "");
      await chmod(sub, 0o700);
      assert.equal(launch(sub).env.HARMONY_READ_ROOT, sub);
      assert.equal(
        spawnSync("git", ["init", "--quiet"], {
          cwd,
          env: { HOME: home, PATH: process.env.PATH },
        }).status,
        0,
      );
      const git = launch(sub);
      assert.equal(git.env.HARMONY_READ_ROOT, cwd);
      assert.equal(git.env.HARMONY_DEFAULT_READ_ROOT, "1");
      assert.equal(git.env.HARMONY_TERMINAL_MODE, "isolated");
      assert.equal(git.env.HARMONY_TERMINAL_PROJECT_PREFERENCES, "1");
      const restricted = launch(sub, {
        HARMONY_TERMINAL_ROOT: cwd,
        HARMONY_TERMINAL_MODE: "isolated",
        HARMONY_TERMINAL_FILES: '["note.txt"]',
        HARMONY_TERMINAL_PROJECT_PREFERENCES: "1",
      });
      assert.equal(restricted.env.HARMONY_TERMINAL_FILES, '["note.txt"]');
      assert.equal(
        restricted.env.HARMONY_TERMINAL_PROJECT_PREFERENCES,
        undefined,
      );
      assert.equal(git.env.HARMONY_PROJECT_KNOWLEDGE, "1");
    } finally {
      await rm(box, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform !== "linux")(
  "opt-in Memory probe verifies the launch project without selecting another checkout or creating state",
  async () => {
    const sandbox = await mkdtemp(
      join(tmpdir(), "harmony-memory-project-launcher-"),
    );
    const home = join(sandbox, "home");
    const bin = join(home, ".bun", "bin");
    const a = join(sandbox, "first", "repo");
    const b = join(sandbox, "second", "repo");
    const subdir = join(a, "docs");
    const alias = join(sandbox, "alias");
    const env = {
      HOME: home,
      PATH: "/usr/bin:/bin",
      HARMONY_BIN: harmonyBin,
      HARMONY_MEMORY_PROJECT_PROBE: "1",
      HARMONY_MEMORY_PROJECT_BINDING: "a".repeat(64),
    };
    const denied = { error: "project_unavailable" };
    const launch = (
      cwd: string,
      extras: Record<string, string> = {},
      ...args: string[]
    ) => {
      const child = spawnSync(launcher, [...args, "--no-session"], {
        cwd,
        env: { ...env, ...extras },
        encoding: "utf8",
      });
      assert.equal(child.status, 0, child.stderr);
      return JSON.parse(child.stdout);
    };
    const verify = (cwd: string, root: string, binding: string) => {
      const child = spawnSync(harmonyBin, ["--operator-memory-project"], {
        cwd,
        encoding: "utf8",
        env: {
          ...env,
          HARMONY_MEMORY_PROJECT_BINDING: binding,
          HARMONY_READ_ROOT: root,
          HARMONY_MCP_ONLY: "0",
          HARMONY_REQUIRE_READ_ROOT: "1",
          HARMONY_PERMISSION_RULES:
            '{"profile":"harmony","profiles":{"harmony":[]}}',
        },
      });
      assert.equal(child.status, 0, child.stderr);
      return JSON.parse(child.stdout);
    };
    try {
      await Promise.all([
        mkdir(bin, { recursive: true }),
        mkdir(subdir, { recursive: true }),
        mkdir(b, { recursive: true }),
      ]);
      // Exercise the actual launcher and backend; the Bun entry point is a
      // local shim so no prompt, profile history, or model is involved.
      const shim = join(bin, "bun");
      await writeFile(
        shim,
        '#!/bin/sh\nexec "$HARMONY_BIN" --operator-memory-project\n',
        { mode: 0o700 },
      );
      const git = Bun.which("git");
      assert.ok(git, "the launcher requires Git to infer these fixture roots");
      for (const cwd of [a, b]) {
        const init: SpawnSyncReturns<string> = spawnSync(
          git,
          ["init", "--quiet"],
          { cwd, env, encoding: "utf8" },
        );
        assert.equal(init.status, 0, init.stderr);
      }
      const first = launch(a);
      const second = launch(b);
      assert.match(first.ok.project, /^[0-9a-f]{64}$/);
      assert.match(second.ok.project, /^[0-9a-f]{64}$/);
      assert.notEqual(first.ok.project, second.ok.project);
      assert.notEqual(first.ok.project, env.HARMONY_MEMORY_PROJECT_BINDING);
      assert.deepEqual(Object.keys(first.ok), ["project"]);
      assert.deepEqual(launch(subdir), first);
      assert.deepEqual(verify(b, b, first.ok.project), denied);
      assert.deepEqual(verify(b, a, first.ok.project), denied);
      assert.deepEqual(verify(a, a, "a".repeat(64)), denied);
      assert.deepEqual(
        launch(a, { HARMONY_MEMORY_PROJECT_PROBE: "0" }),
        denied,
      );
      assert.deepEqual(launch(a, {}, "--mcp-only"), denied);
      await symlink(a, alias);
      assert.deepEqual(launch(a, { HARMONY_READ_ROOT: alias }), denied);

      // Re-create the same name and path with a different directory.
      const moved = join(sandbox, "moved");
      const { rename, readdir } = await import("node:fs/promises");
      await rename(a, moved);
      await mkdir(a);
      assert.deepEqual(verify(a, a, first.ok.project), denied);
      assert.deepEqual(verify(moved, moved, first.ok.project), denied);
      assert.notEqual(
        launch(a, { HARMONY_READ_ROOT: a }).ok.project,
        first.ok.project,
      );
      assert.deepEqual(
        await readdir(join(home, ".pi/harmony")),
        [".session-writer-guard"],
        "the writer guard is independent; the identity probe never initializes Memory or preferences",
      );
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  },
);

test.skipIf(!piCli || process.platform !== "linux")(
  "the session writer guard admits only one process in strict mode and releases on crash",
  async () => {
    assert.ok(piCli);
    const sandbox = await mkdtemp(join(tmpdir(), "harmony-single-writer-"));
    const home = join(sandbox, "home"),
      bin = join(home, ".bun/bin"),
      cwd = join(sandbox, "workspace");
    const journals = join(sandbox, "journals");
    const first = join(journals, "first.jsonl"),
      second = join(journals, "second.jsonl");
    const env = {
      HOME: home,
      PATH: process.env.PATH,
      PI_OFFLINE: "1",
      TERM: "dumb",
      HARMONY_BIN: harmonyBin,
    };
    const args = [
      "--mode",
      "rpc",
      "--no-extensions",
      "--no-skills",
      "--no-context-files",
      "--session-dir",
      journals,
    ];
    const launch = (file: string, strict = false, native = false) =>
      spawnSync(
        launcher,
        [...(native ? ["--native"] : []), ...args, "--session", file],
        {
          cwd,
          env: { ...env, HARMONY_SESSION_SINGLE_WRITER: strict ? "1" : "0" },
          encoding: "utf8",
          timeout: 8_000,
        },
      );
    const active = new Set<ReturnType<typeof spawn>>();
    async function start(file: string, strict: boolean) {
      const child = spawn(launcher, [...args, "--session", file], {
        cwd,
        env: { ...env, HARMONY_SESSION_SINGLE_WRITER: strict ? "1" : "0" },
        stdio: ["pipe", "pipe", "inherit"],
      });
      active.add(child);
      const closed = once(child, "close");
      const lines = createInterface({ input: child.stdout });
      const timeout = setTimeout(() => child.kill("SIGKILL"), 12_000);
      try {
        child.stdin.write('{"id":"ready","type":"get_state"}\n');
        for await (const line of lines) {
          const event = parseRpcEvent(line);
          if (event?.type === "response" && event.id === "ready") {
            assert.ok(event.success, event.error);
            assert.equal(
              checked(State, JSON.parse(line)).data.sessionFile,
              file,
            );
            return async () => {
              child.kill("SIGKILL");
              await closed;
              active.delete(child);
            };
          }
        }
        assert.fail("Pi failed before opening its fixture journal.");
      } finally {
        clearTimeout(timeout);
        lines.close();
        child.stdout.resume();
      }
    }
    try {
      await Promise.all(
        [bin, cwd, journals].map((path) =>
          mkdir(path, { recursive: true, mode: 0o700 }),
        ),
      );
      await symlink(process.execPath, join(bin, "bun"));
      await symlink(piCli, join(bin, "pi"));
      for (const [file, id] of [
        [first, "fixture-one"],
        [second, "fixture-two"],
      ] as const) {
        await writeFile(
          file,
          JSON.stringify({
            type: "session",
            version: 3,
            id,
            cwd,
            timestamp: new Date().toISOString(),
          }) + "\n",
          { mode: 0o600 },
        );
      }
      const normal = await start(first, false);
      const conflict = launch(first, true);
      assert.equal(conflict.status, 1, conflict.stderr);
      assert.match(
        conflict.stderr,
        /another instance holds the Harmony session writer guard/,
      );
      const unrelated = launch(second);
      assert.equal(unrelated.status, 0, unrelated.stderr);
      await normal();

      const strict = await start(first, true);
      const before = await readFile(first);
      for (const outsider of [
        launch(first),
        launch(first, true),
        launch(first, false, true),
      ]) {
        assert.equal(outsider.status, 1, outsider.stderr);
        assert.match(
          outsider.stderr,
          /another instance holds the Harmony session writer guard/,
        );
        assert.doesNotMatch(outsider.stdout, /sessionFile/);
      }
      assert.deepEqual(await readFile(first), before);
      await strict();
      const afterCrash = launch(first, true);
      assert.equal(afterCrash.status, 0, afterCrash.stderr);
    } finally {
      for (const child of active) {
        const closed = once(child, "close").catch(() => {});
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
          await closed;
        }
      }
      await rm(sandbox, { recursive: true, force: true });
    }
  },
  45_000,
);
