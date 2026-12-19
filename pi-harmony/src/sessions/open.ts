import {
  closeSync,
  fstatSync,
  lstatSync,
  readFileSync,
  realpathSync,
  writeSync,
  type BigIntStats,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { resumeProfile } from "../tui/host/session-exit.ts";
import {
  identity,
  NAME,
  privateRegular,
  SESSION_ID_INPUT,
} from "./retention/files.ts";
import { SESSION_DIRECTORY } from "./retention/lock.ts";

interface CrossProjectTarget {
  id: string;
  cwd: string;
  name: string;
  identity: string;
}

const SOURCE = fileURLToPath(new URL("../../launcher/pi", import.meta.url));
const LAUNCHER_ARGS = [
  "--no-builtin-tools",
  "--exclude-tools",
  "read,bash,powershell,edit,write,grep,find,ls,codemode,tool_search",
];
const UNSAFE_PATH = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

export function standardSwitchArgs(
  argv: readonly string[],
  currentId: string,
  currentFile?: string,
): string[] | undefined {
  if (LAUNCHER_ARGS.some((value, i) => argv[i] !== value)) return;
  let session = false;
  const kept: string[] = [];
  for (let i = LAUNCHER_ARGS.length; i < argv.length;) {
    const option = argv[i++];
    const value = argv[i];
    if ((option === "--continue" || option === "-c") && !session) {
      session = true;
      continue;
    }
    if (
      option === "--tui-mode" &&
      !kept.length &&
      (value === "regular" || value === "fullscreen")
    )
      kept.push(option, value);
    else if (
      option === "--session" &&
      !session &&
      ((value === currentId && SESSION_ID_INPUT.test(value)) ||
        (value !== undefined && value === currentFile))
    )
      session = true;
    else return;
    i++;
  }
  return kept;
}

function secureNode(info: BigIntStats): boolean {
  return info.uid === BigInt(process.getuid!()) && (info.mode & 0o022n) === 0n;
}

function sameNode(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

function secureSessionRoot(home: string): string {
  let path = realpathSync(home);
  if (!secureNode(lstatSync(path, { bigint: true })))
    throw new Error("Unsafe home.");
  for (const part of SESSION_DIRECTORY) {
    path = join(path, part);
    const info = lstatSync(path, { bigint: true });
    if (!info.isDirectory() || !secureNode(info))
      throw new Error("Unsafe session directory.");
  }
  if ((lstatSync(path, { bigint: true }).mode & 0o777n) !== 0o700n)
    throw new Error("Session directory is not private.");
  return path;
}

function validSource(
  ctx: ExtensionContext,
  root: string,
  file: string,
  id: string,
): boolean {
  const manager = ctx.sessionManager;
  if (
    manager.getSessionDir() !== root ||
    dirname(file) !== root ||
    NAME.exec(basename(file))?.[1] !== id
  )
    return false;
  const info = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (info) return privateRegular(info);
  // Pi reserves a filename before the first turn. A missing journal with
  // conversation or child history is not a fresh primary.
  const header = manager.getHeader();
  return (
    header?.id === id &&
    header.cwd === ctx.cwd &&
    header.parentSession === undefined &&
    manager.getCwd() === ctx.cwd &&
    manager
      .getEntries()
      .every(
        (entry) =>
          entry.type === "model_change" ||
          entry.type === "thinking_level_change" ||
          entry.type === "session_info",
      )
  );
}

function confirmedTarget(
  home: string,
  selected: CrossProjectTarget,
): BigIntStats {
  if (
    !SESSION_ID_INPUT.test(selected.id) ||
    NAME.exec(selected.name)?.[1] !== selected.id ||
    !isAbsolute(selected.cwd) ||
    UNSAFE_PATH.test(selected.cwd) ||
    realpathSync(selected.cwd) !== selected.cwd
  ) {
    throw new Error("Invalid target workspace.");
  }
  const target = lstatSync(join(secureSessionRoot(home), selected.name), {
    bigint: true,
  });
  const cwd = lstatSync(selected.cwd, { bigint: true });
  if (
    !privateRegular(target) ||
    identity(target) !== selected.identity ||
    !cwd.isDirectory()
  )
    throw new Error("Target changed.");
  return cwd;
}

function verifiedLauncher(home: string): string {
  const launcher = join(home, ".local/bin/pi");
  const runtime = realpathSync(join(home, ".bun/bin/pi"));
  const installed = lstatSync(launcher, { bigint: true });
  if (
    !privateRegular(installed) ||
    (installed.mode & 0o100n) === 0n ||
    installed.size > 65_536n ||
    !sameNode(
      lstatSync(realpathSync(process.execPath), { bigint: true }),
      lstatSync(realpathSync(join(home, ".bun/bin/bun")), { bigint: true }),
    ) ||
    !process.argv[1] ||
    realpathSync(process.argv[1]) !== runtime ||
    !readFileSync(SOURCE).equals(readFileSync(launcher)) ||
    identity(lstatSync(launcher, { bigint: true })) !== identity(installed)
  ) {
    throw new Error("Unverified installed launcher.");
  }
  const { name, version } = JSON.parse(
    readFileSync(join(dirname(runtime), "../package.json"), "utf8"),
  );
  if (name !== "@earendil-works/pi-coding-agent" || version !== "1.10.0")
    throw new Error("Unsupported Pi runtime.");
  return launcher;
}

function checkInheritedLocks(home: string, root: string): void {
  const lease = process.env.HARMONY_RETENTION_LEASE;
  if (!lease || !/^writer\.[A-Za-z0-9]{10}$/u.test(lease))
    throw new Error("Missing writer lease.");
  const checks = [
    [7, join(home, ".pi/harmony/.session-writer-guard")],
    [9, join(root, ".retention-writers", lease)],
  ] as const;
  for (const [fd, path] of checks) {
    const info = lstatSync(path, { bigint: true });
    if (
      !info.isFile() ||
      !secureNode(info) ||
      info.nlink !== 1n ||
      (info.mode & 0o777n) !== 0o600n ||
      !sameNode(info, fstatSync(fd, { bigint: true }))
    )
      throw new Error("Unverified writer lease.");
  }
}

interface Handoff {
  owner: ExtensionContext["sessionManager"];
  file: string;
  id: string;
  run: () => void;
  timer: ReturnType<typeof setTimeout>;
  listener?: (exitCode: number) => void;
}

/** Pi changes its cwd when switching a session but the launcher's roots and
 * grants belong to the original process. Open a different project only via
 * the verified normal launcher, after Pi finishes its normal TUI cleanup. */
const launchSelector = Symbol.for("harmony.sessions.originalLaunchSelector");
type LaunchProcess = NodeJS.Process & {
  [launchSelector]?: { readonly id: string; readonly file: string };
};

export function registerCrossProjectOpen(pi: ExtensionAPI) {
  pi.on("session_start", ({ reason }, ctx) => {
    if (reason !== "startup" || (process as LaunchProcess)[launchSelector])
      return;
    const file = ctx.sessionManager.getSessionFile();
    const id = ctx.sessionManager.getSessionId();
    try {
      if (file && validSource(ctx, secureSessionRoot(homedir()), file, id)) {
        Object.defineProperty(process, launchSelector, {
          value: Object.freeze({ id, file }),
        });
      }
    } catch {
      /* Nonstandard launches remain restricted. */
    }
  });
  let pending: Handoff | undefined;
  function cancel(handoff: Handoff): void {
    if (handoff.listener) process.removeListener("exit", handoff.listener);
    clearTimeout(handoff.timer);
    if (pending === handoff) pending = undefined;
  }

  pi.on("session_shutdown", ({ reason }, ctx) => {
    const requested = pending;
    if (!requested) return;
    if (
      reason !== "quit" ||
      ctx.sessionManager !== requested.owner ||
      ctx.sessionManager.getSessionId() !== requested.id ||
      ctx.sessionManager.getSessionFile() !== requested.file
    ) {
      cancel(requested);
      return;
    }
    const listener = (exitCode: number) => {
      cancel(requested);
      if (exitCode !== 0) return;
      try {
        requested.run();
      } catch {
        try {
          writeSync(
            2,
            "Harmony could not switch projects. Start Pi in the selected project with your original settings.\n",
          );
        } catch {
          /* The terminal may already be gone. */
        }
      }
    };
    requested.listener = listener;
    process.once("exit", listener);
  });

  return (
    ctx: ExtensionCommandContext,
    selected: CrossProjectTarget,
  ): boolean => {
    if (
      pending ||
      process.platform !== "linux" ||
      typeof process.execve !== "function" ||
      !ctx.hasUI ||
      ctx.mode !== "tui" ||
      !ctx.isIdle() ||
      ctx.signal?.aborted
    )
      return false;
    const owner = ctx.sessionManager;
    const id = owner.getSessionId();
    const file = owner.getSessionFile();
    const home = homedir();
    try {
      const cwd = process.cwd();
      const root = secureSessionRoot(home);
      const original = (process as LaunchProcess)[launchSelector];
      const args =
        original &&
        standardSwitchArgs(process.argv.slice(2), original.id, original.file);
      const env = { ...process.env };
      if (
        !file ||
        !validSource(ctx, root, file, id) ||
        owner.getCwd() !== cwd ||
        ctx.cwd !== cwd ||
        selected.cwd === cwd ||
        env.HOME !== home ||
        env.PI_CODING_AGENT_SESSION_DIR !== join(home, ...SESSION_DIRECTORY) ||
        Object.keys(env).some((key) => key.startsWith("GIT_")) ||
        !args ||
        resumeProfile(process.argv.slice(2), env, home, cwd) !== "standard"
      )
        return false;
      const launcher = verifiedLauncher(home);
      const target = confirmedTarget(home, selected);
      checkInheritedLocks(home, root);
      // Only strip the automatic configuration of an already verified
      // standard launch. Explicit tool, model and trust overrides do not
      // enter this path and are never silently translated into defaults.
      for (const key of Object.keys(env))
        if (key.startsWith("HARMONY_")) delete env[key];
      env.PWD = selected.cwd;
      const run = () => {
        if (
          process.cwd() !== cwd ||
          verifiedLauncher(home) !== launcher ||
          !sameNode(confirmedTarget(home, selected), target)
        ) {
          throw new Error("Project switch changed before relaunch.");
        }
        checkInheritedLocks(home, root);
        process.chdir(selected.cwd);
        const physical = lstatSync(".", { bigint: true });
        if (process.cwd() !== selected.cwd || !sameNode(target, physical))
          throw new Error("Project directory changed.");
        // Release only the verified old lock descriptors. The new launcher
        // reacquires its own guard and writer lease before opening Pi.
        closeSync(9);
        closeSync(7);
        process.execve!(
          launcher,
          [launcher, ...args, "--session", join(root, selected.name)],
          env,
        );
      };
      const requested: Handoff = {
        owner,
        id,
        file,
        run,
        timer: setTimeout(() => cancel(requested), 15_000),
      };
      requested.timer.unref();
      pending = requested;
      try {
        ctx.shutdown();
      } catch (error) {
        cancel(requested);
        throw error;
      }
      return true;
    } catch {
      return false;
    }
  };
}
