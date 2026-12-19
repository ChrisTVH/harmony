import { createHash, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

export async function writeOldSecondaryFixture(
  home: string,
  pi: { appendEntry(type: string, data: unknown): void },
) {
  const payload = {
    session_id: randomUUID(),
    round: 1,
    binding: "a".repeat(64),
    evidence: "a".repeat(64),
    title: "Old checkpoint",
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    task: "Old prompt",
    report: "Old report",
  };
  const digest = createHash("sha256")
    .update(JSON.stringify(payload))
    .digest("hex");
  const dir = join(home, ".pi", "harmony", "sessions", "secondary");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, payload.session_id + ".1.json");
  const bytes = JSON.stringify({ ...payload, digest });
  await writeFile(path, bytes, { mode: 0o600 });
  await writeFile(join(dir, payload.session_id + ".1.claim"), "", {
    mode: 0o600,
  });
  pi.appendEntry("harmony-secondary-session", {
    session_id: payload.session_id,
    round: 1,
    digest,
  });
  return { id: payload.session_id, path, bytes };
}
