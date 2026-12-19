import { execFile } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { access, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import type { KeybindingsManager } from "@earendil-works/pi-coding-agent";

interface StartupHost {
  version: string;
  keys: Pick<KeybindingsManager, "getKeys">;
}

/** Resolve against the running CLI, not Harmony's separate peer dependencies. */
export async function startupHost(): Promise<StartupHost | undefined> {
  try {
    const entry = process.argv[1];
    if (!entry) return undefined;
    const cli = realpathSync(entry);
    const pkg = JSON.parse(
      readFileSync(join(dirname(dirname(cli)), "package.json"), "utf8"),
    );
    if (
      pkg.name !== "@earendil-works/pi-coding-agent" ||
      typeof pkg.version !== "string" ||
      !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/.test(pkg.version)
    )
      return undefined;
    const location = createRequire(cli).resolve("@earendil-works/pi-tui");
    const tui = (await import(
      pathToFileURL(location).href
    )) as typeof import("@earendil-works/pi-tui");
    return { version: pkg.version, keys: tui.getKeybindings() };
  } catch {
    // If the runtime layout is different, keep Pi's built-in header intact.
    return undefined;
  }
}

const exec = promisify(execFile);

export function parseHarmonyReleaseVersion(value: string): string | undefined {
  const version = value.trim();
  return version.length <= 48 &&
    /^[0-9]{2}\.(?:1[0-2]|[1-9])\.(?:0|[1-9][0-9]*)$/u.test(version)
    ? "v" + version
    : undefined;
}

/** Use the release calculator for this checkout, never the project Pi opened. */
export async function harmonyWelcomeVersion(
  pkgRoot = fileURLToPath(new URL("../../../", import.meta.url)),
): Promise<string> {
  const repo = join(pkgRoot, "..");
  const script = join(repo, "tools", "utils", "release-version.sh");
  try {
    await Promise.all([access(join(repo, ".git")), access(script)]);
    const { stdout } = await exec("bash", [script, "--commit", "HEAD"], {
      cwd: repo,
      timeout: 1000,
      maxBuffer: 1024,
      encoding: "utf8",
      env: { PATH: process.env.PATH, GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" },
    });
    const version = parseHarmonyReleaseVersion(stdout);
    if (version) return version;
  } catch {
    // A packaged build may sit under an unrelated Git worktree.
  }
  try {
    const pkg = JSON.parse(
      await readFile(join(pkgRoot, "package.json"), "utf8"),
    );
    return pkg?.name === "harmony-pi" && typeof pkg.version === "string"
      ? (parseHarmonyReleaseVersion(pkg.version) ?? "dev")
      : "dev";
  } catch {
    return "dev";
  }
}
