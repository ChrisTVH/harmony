import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** Approval-dialog scenarios must opt into strict mode explicitly. */
export async function strictPreferences(home: string): Promise<void> {
  const directory = join(home, ".pi", "harmony");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await writeFile(
    join(directory, "preferences.toml"),
    'version = 1\n[approvals]\nmode = "strict"\n',
    { flag: "wx", mode: 0o600 },
  );
}
