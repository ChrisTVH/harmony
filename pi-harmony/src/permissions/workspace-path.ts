import { realpathSync } from "node:fs";
import { isAbsolute, relative, sep } from "node:path";

export const OUTSIDE_LOOKUP =
  "This lookup stays inside the active working directory. For one external text file, request an exact review with harmony_read; this tool does not search or open external paths.";

/** Translate a scoped absolute spelling into the existing relative wire contract.
 * Never resolve the requested target, squash parent components, or change cwd. */
export function relativeWorkspacePath(cwd: string, path: string): string {
  if (
    !isAbsolute(path) ||
    path.includes("\0") ||
    path.split("/").includes("..")
  )
    return path;
  let physical: string;
  try {
    physical = realpathSync(cwd);
  } catch {
    return path;
  }
  if (physical === "/") return path;
  for (const anchor of new Set([cwd, physical])) {
    const inner = relative(anchor, path);
    if (inner !== ".." && !inner.startsWith(".." + sep) && !isAbsolute(inner)) {
      return inner
        ? inner + (path.endsWith("/") || path.endsWith("/.") ? "/" : "")
        : ".";
    }
  }
  return path;
}

export function workspaceLookup<T extends { path?: string }>(
  cwd: string,
  input: T,
): T {
  if (input.path === undefined || !isAbsolute(input.path)) return input;
  const path = relativeWorkspacePath(cwd, input.path);
  if (isAbsolute(path)) throw new Error(OUTSIDE_LOOKUP);
  return { ...input, path };
}
