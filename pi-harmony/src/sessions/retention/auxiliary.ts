import { join } from "node:path";
import { removeCodeModeSessionState } from "../../codemode/checkpoints/session-state.ts";
import { removeLibraryMetadata } from "../library.ts";
import { purgeUnreferencedPatchSnapshot } from "./patch-snapshots.ts";
import { SESSION_DIRECTORY } from "./lock.ts";

export class SessionAuxiliaryCleanupError extends Error {}

/** The caller holds the writer guard and has permanently removed the transcript. */
export async function removeSessionAuxiliaryState(
  home: string,
  id: string,
  source: string,
): Promise<void> {
  const results = await Promise.allSettled([
    removeLibraryMetadata(home, source),
    purgeUnreferencedPatchSnapshot(home, id),
    removeCodeModeSessionState(
      home,
      id,
      join(home, ...SESSION_DIRECTORY, source),
    ),
  ]);
  if (results.some((result) => result.status === "rejected"))
    throw new SessionAuxiliaryCleanupError();
}
