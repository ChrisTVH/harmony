import { realpathSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { Destination } from "../interaction/delivery.ts";
import { launchProfile } from "../permissions/primary-context.ts";
import type { GrantEntry } from "../permissions/schema.ts";
import { exactGrant } from "../permissions/store.ts";
import type { parseTerminalReview } from "./schema.ts";

type TerminalGrantContext = {
  project: string;
  backend: string | undefined;
  rules: string | undefined;
  destination: Destination;
  review: ReturnType<typeof parseTerminalReview>;
  foreground: boolean;
  waitMs: number;
};

/** Store only a fingerprint, never arbitrary shell text or model endpoints. */
export function terminalGrant({
  project,
  backend,
  rules,
  destination,
  review,
  foreground,
  waitMs,
}: TerminalGrantContext): GrantEntry | undefined {
  const isolation = review.isolation;
  if (
    !foreground ||
    !isolation ||
    isolation.toolchain !== "system" ||
    !isolation.scratch ||
    isolation.stdout_capture ||
    isolation.imports?.length ||
    isolation.network_origins !== undefined ||
    review.tty ||
    review.review_required !== false ||
    !backend ||
    !isAbsolute(backend)
  )
    return;
  const profile = launchProfile(rules);
  if (!profile) return;
  try {
    const binary = realpathSync(backend);
    const entry = statSync(binary, { bigint: true });
    if (!entry.isFile()) return;
    const grant = exactGrant(
      { project, profile },
      review.cwd,
      "terminal.exec",
      [
        "project-system-toolchain-v1",
        [
          binary,
          entry.dev.toString(),
          entry.ino.toString(),
          entry.ctimeNs.toString(),
        ],
        rules,
        review.command,
        review.shell,
        review.timeout_ms,
        waitMs,
        isolation.mode,
        isolation.toolchain,
        isolation.files,
        Object.entries(isolation.home_tools ?? {}).sort(([a], [b]) =>
          a < b ? -1 : a > b ? 1 : 0,
        ),
        [isolation.scratch.path, isolation.scratch.tmpfs_bytes],
        [
          destination.provider,
          destination.id,
          destination.api,
          destination.baseUrl,
        ],
      ],
      "isolated system toolchain · " + review.shell,
    );
    if (grant)
      return {
        ...grant,
        label: `Terminal ${grant.key.slice(0, 12)} · ${grant.label}`,
      };
  } catch {
    // Detached or unrecognized project/backend identities cannot persist grants.
  }
}

export function supportsTerminalSavedReview(capabilities: unknown): boolean {
  return (
    typeof capabilities === "object" &&
    capabilities !== null &&
    "terminal_saved_review" in capabilities &&
    capabilities.terminal_saved_review === "fresh-review-v1"
  );
}
