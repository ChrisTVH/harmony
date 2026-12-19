import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { verifyJournalAsync } from "../../agents/primary/session-journal.ts";

type Manager = ExtensionContext["sessionManager"];
export type CheckpointStatus =
  "unchanged" | "saved" | "unconfirmed" | "withheld";

export async function publishReplCheckpoint(
  pi: Pick<ExtensionAPI, "appendEntry">,
  manager: Manager,
  kind: string,
  data: object,
  fence: () => void,
  check: () => void,
  privateDirectory = false,
): Promise<CheckpointStatus> {
  // Allow for Pi's full UUID fallback, timestamp and JSONL newline.
  const entry = {
    type: "custom",
    customType: kind,
    data,
    id: "0".repeat(36),
    parentId: manager.getLeafId(),
    timestamp: "0000-00-00T00:00:00.000Z",
  };
  const appendBytes = Buffer.byteLength(JSON.stringify(entry)) + 1;
  await verifyJournalAsync(manager, false, { privateDirectory, appendBytes });
  fence();
  pi.appendEntry(kind, data);
  let durable = true;
  try {
    await verifyJournalAsync(manager, true, { privateDirectory });
  } catch {
    durable = false;
  }
  try {
    check();
  } catch {
    return "withheld";
  }
  return durable ? "saved" : "unconfirmed";
}

export function checkpointNotice(status: "unconfirmed" | "withheld"): string {
  switch (status) {
    case "unconfirmed":
      return "Checkpoint appended, but durability could not be verified. Reopen the session and check state before repeating the cell.";
    case "withheld":
      return "Checkpoint appended before the scope changed. Output withheld; checkpoint durability is not guaranteed.";
  }
}
