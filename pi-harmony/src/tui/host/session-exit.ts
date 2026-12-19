import { readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { stripVTControlCharacters } from "node:util";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";

import { replaceMethod } from "./presentation-binding.ts";

type ExitSettings = {
  getSettings(): ReturnType<ExtensionAPI["getSettings"]>;
  getFullscreenExitOutput(): "resume-hint" | "transcript";
};
type Release = () => void;
const installed = Symbol.for("harmony.tui.cleanExit");

export function bindCleanExitDefault(
  prototype: ExitSettings,
): Release | undefined {
  const previous = prototype.getFullscreenExitOutput;
  if (
    typeof previous !== "function" ||
    installed in previous ||
    typeof prototype.getSettings !== "function"
  )
    return;
  function getOutput(this: ExitSettings) {
    return this.getSettings().fullscreenExitOutput === undefined
      ? "resume-hint"
      : previous.call(this);
  }
  Object.defineProperty(getOutput, installed, { value: true });
  return replaceMethod(prototype, "getFullscreenExitOutput", getOutput);
}

/** Pi exposes the exit preference in Settings, but not a per-extension setter.
 * Change only the running Pi's default; do not write global or project settings. */
export async function installCleanExitDefault(
  entry = process.argv[1],
): Promise<Release | undefined> {
  if (!entry) return;
  try {
    const cli = realpathSync(entry);
    const dist = dirname(cli);
    const pkg = JSON.parse(
      readFileSync(join(dirname(dist), "package.json"), "utf8"),
    );
    if (
      pkg.name !== "@earendil-works/pi-coding-agent" ||
      !/^1\.10\./u.test(pkg.version ?? "")
    )
      return;
    const { SettingsManager } = (await import(
      pathToFileURL(join(dist, "core/settings-manager.js")).href
    )) as {
      SettingsManager?: { prototype: ExitSettings };
    };
    if (SettingsManager?.prototype)
      return bindCleanExitDefault(SettingsManager.prototype);
  } catch {
    // Unknown native installation: retain Pi's own behavior.
  }
}

type Profile = "standard" | "mcp-only" | "custom";
const excluded =
  "read,bash,powershell,edit,write,grep,find,ls,codemode,tool_search";
const mcpTools =
  "mcp__*,list_mcp_resources,list_mcp_resource_templates,read_mcp_resource";
const codeModeDefaults = new Set([
  "HARMONY_CODEMODE",
  "HARMONY_CODEMODE_WEB",
  "HARMONY_CODEMODE_PATCH",
  "HARMONY_CODEMODE_PATCH_STATUS",
  "HARMONY_CODEMODE_TERMINAL",
  "HARMONY_CODEMODE_DELEGATE",
  "HARMONY_CODEMODE_COMPOSE",
  "HARMONY_CODEMODE_WORKER",
  "HARMONY_CODEMODE_REPL",
  "HARMONY_CODEMODE_CONTINUATION",
]);
const fullToolsetDefaults = [
  "HARMONY_FULL_TOOLSET",
  "HARMONY_WEBFETCH_ENABLED",
  "HARMONY_ORCHESTRATION_ENABLED",
  "HARMONY_SKILLS_ENABLED",
  "HARMONY_SECRET_LOCAL_SUDO",
  "HARMONY_SECRET_API",
  "HARMONY_SECRET_SSH",
] as const;

function matchesLauncherDefaults(
  env: NodeJS.ProcessEnv,
  only: boolean,
  cwd: string,
): ReadonlyMap<string, string> {
  const defaults = new Map<string, string>();
  if (only) return defaults;
  for (const key of fullToolsetDefaults) defaults.set(key, "1");
  if (env.HARMONY_READ_ROOT !== cwd || cwd === "/") return defaults;
  const plainDirectory = env.HARMONY_DEFAULT_READ_ROOT === "cwd";
  if (!plainDirectory) defaults.set("HARMONY_PROJECT_KNOWLEDGE", "1");
  const bundles = [
    [
      ["HARMONY_TERMINAL_MODE", "isolated"],
      ["HARMONY_TERMINAL_ROOT", cwd],
      ["HARMONY_TERMINAL_FILES", "[]"],
    ],
    [
      ["HARMONY_APPLY_PATCH_TRUSTED", "1"],
      ["HARMONY_APPLY_PATCH_ROOT", cwd],
    ],
  ] as const;
  for (const bundle of bundles) {
    if (
      (!plainDirectory || bundle[0][0] !== "HARMONY_TERMINAL_MODE") &&
      bundle.every(([key, value]) => env[key] === value)
    ) {
      for (const [key, value] of bundle) defaults.set(key, value);
      if (
        bundle[0][0] === "HARMONY_TERMINAL_MODE" &&
        env.HARMONY_TERMINAL_PROJECT_PREFERENCES === "1"
      )
        defaults.set("HARMONY_TERMINAL_PROJECT_PREFERENCES", "1");
    }
  }
  return defaults;
}

// Pi's printed resume command omits restrictions. Recognize the launcher
// prefix, not arbitrary --tools values, and never print argv or environment data.
export function resumeProfile(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  home: string,
  cwd: string,
): Profile {
  if (
    env.PI_CODING_AGENT_DIR !== undefined ||
    env.HARMONY_PRIMARY_AGENT !== "harmony" ||
    env.HARMONY_MCP_DEFAULT !== "1" ||
    env.HARMONY_REQUIRE_READ_ROOT !== "1" ||
    (env.HARMONY_DEFAULT_READ_ROOT !== "1" &&
      env.HARMONY_DEFAULT_READ_ROOT !== "cwd") ||
    env.HARMONY_BIN !== join(home, ".local/bin/harmony") ||
    env.HARMONY_READ_ROOT !== cwd ||
    cwd === "/" ||
    (env.HARMONY_MCP_ONLY !== "0" && env.HARMONY_MCP_ONLY !== "1")
  )
    return "custom";
  const only = env.HARMONY_MCP_ONLY === "1";
  // The launcher exports these even when the operator supplies no options.
  // Accept only its exact defaults, not arbitrary feature flags or roots.
  const defaults = matchesLauncherDefaults(env, only, cwd);
  for (const key of Object.keys(env)) {
    if (!key.startsWith("HARMONY_") || env[key] === undefined) continue;
    if (
      defaults.get(key) === env[key] ||
      (codeModeDefaults.has(key) && env[key] === "1")
    )
      continue;
    if (
      !/^HARMONY_(PRIMARY_AGENT|MCP_DEFAULT|MCP_ONLY|BIN|READ_ROOT|REQUIRE_READ_ROOT|DEFAULT_READ_ROOT|PERMISSION_RULES|RETENTION_LEASE)$/u.test(
        key,
      )
    )
      return "custom";
  }
  const prefix = [
    "--no-builtin-tools",
    "--exclude-tools",
    excluded,
    ...(only ? ["--tools", mcpTools] : []),
  ];
  if (prefix.some((value, index) => args[index] !== value)) return "custom";
  for (let index = prefix.length; index < args.length; index++) {
    const arg = args[index]!;
    if (
      arg === "--tui-mode" &&
      ["regular", "fullscreen"].includes(args[index + 1] ?? "")
    ) {
      index++;
      continue;
    }
    if (
      arg.startsWith("-") &&
      ![
        "--session",
        "--session-dir",
        "--session-id",
        "--fork",
        "--continue",
        "-c",
        "--resume",
        "-r",
        "--name",
        "-n",
        "--model",
        "--provider",
        "--thinking",
        "--use-theme",
        "--verbose",
      ].includes(arg)
    )
      return "custom";
  }
  return only ? "mcp-only" : "standard";
}

type Session = Pick<
  ExtensionContext["sessionManager"],
  "getHeader" | "getCwd" | "getSessionId" | "getSessionDir" | "getSessionFile"
>;
interface ResumeContext {
  profile: Profile;
  sameFolder: boolean;
  shortcut?: string;
}

export function resumeContext(
  session: Session,
  cwd: string,
  launchCwd: string,
  root: string,
  profile: Profile,
): ResumeContext {
  const header = session.getHeader();
  const file = session.getSessionFile();
  const sameFolder = Boolean(
    header?.cwd &&
    header.cwd === cwd &&
    cwd === session.getCwd() &&
    cwd === launchCwd,
  );
  const shortcut =
    sameFolder &&
    file &&
    dirname(file) === root &&
    session.getSessionDir() === root &&
    header?.id === session.getSessionId() &&
    /^[A-Za-z0-9][A-Za-z0-9._-]{0,219}$/u.test(header.id)
      ? header.id
      : undefined;
  return { profile, sameFolder, shortcut };
}

export function formatHarmonyExitNotice(
  chunk: string,
  heading: string,
  defaultRoot: string,
  context: ResumeContext,
): string | undefined {
  const lines = chunk.split("\n");
  const command = lines[1];
  if (
    lines.length !== 3 ||
    lines[2] !== "" ||
    stripVTControlCharacters(lines[0] ?? "") !== "To resume this session:" ||
    !command?.startsWith("pi --") ||
    !command.includes("--session ") ||
    /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(command)
  )
    return;
  const folder = context.sameFolder
    ? ""
    : "Return to the original session folder before resuming.\n";
  if (context.profile === "custom") {
    return (
      heading +
      "\n" +
      folder +
      "Reopen with the same launcher settings and restrictions, then select the saved session.\n"
    );
  }
  const launcher = context.profile === "mcp-only" ? "pi --mcp-only" : "pi";
  // Keep Pi's own quoting for custom directories and sessions opened by path.
  const id = context.shortcut;
  const shorten =
    context.sameFolder &&
    id &&
    command === "pi --session-dir " + defaultRoot + " --session " + id;
  const resume = launcher + (shorten ? " --session " + id : command.slice(2));
  const alternative = shorten
    ? "Or run " +
      launcher +
      " --continue from this folder to resume the latest session.\n"
    : "";
  return heading + "\n" + folder + resume + "\n" + alternative;
}

/** Replace only Pi 1.10's final resume notice, after normal shutdown stops
 * the TUI. Preserve the native stream and all other output/callbacks. */
export function styleNextResumeNotice(
  ctx: Pick<ExtensionContext, "ui" | "sessionManager" | "cwd">,
): Release | undefined {
  const stream = process.stdout;
  if (!stream.isTTY) return;
  const original = stream.write;
  const home = homedir();
  const root = join(home, ".pi", "harmony", "sessions");
  const theme = ctx.ui.theme;
  const heading =
    theme.fg("accent", "▌ ") +
    theme.bold(theme.fg("text", "Resume Harmony session"));
  let context: ResumeContext = { profile: "custom", sameFolder: false };
  try {
    const cwd = process.cwd();
    context = resumeContext(
      ctx.sessionManager,
      ctx.cwd,
      cwd,
      root,
      resumeProfile(process.argv.slice(2), process.env, home, cwd),
    );
  } catch {
    // A missing directory or unavailable session is not proof that a shortcut is safe.
  }
  const write = ((...args: unknown[]) => {
    const notice =
      typeof args[0] === "string"
        ? formatHarmonyExitNotice(args[0], heading, root, context)
        : undefined;
    if (notice !== undefined) {
      restore?.();
      args[0] = notice;
    }
    return Reflect.apply(original, stream, args) as boolean;
  }) as typeof stream.write;
  const restore = replaceMethod(stream, "write", write);
  return restore;
}
