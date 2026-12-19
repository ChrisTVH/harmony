import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "bun:test";
import { installedAgents } from "../../../src/agents/definitions/inventory.ts";

test.skipIf(process.platform !== "linux")(
  "agent inventory lists valid local roles without exposing instructions",
  async () => {
    const home = await mkdtemp(join(tmpdir(), "harmony-agents-"));
    try {
      const agents = join(home, ".pi", "harmony", "agents");
      await mkdir(agents, { recursive: true, mode: 0o700 });
      const definition = (role: string) =>
        `---\nrole: ${role}\nname: Fixture\ndescription: Fixture description\n---\nPrivate instructions\n`;
      await writeFile(join(agents, "aardvark.md"), definition("secondary"), {
        mode: 0o600,
      });
      await writeFile(join(agents, "zebra.md"), definition("primary"), {
        mode: 0o600,
      });
      await writeFile(join(agents, "invalid.md"), "# Not an agent");
      await symlink("zebra.md", join(agents, "linked.md"));
      const { entries, limited } = await installedAgents(home);
      assert.deepEqual(
        entries.map(({ id, role }) => [id, role]),
        [
          ["harmony", "primary"],
          ["zebra", "primary"],
          ["aardvark", "secondary"],
        ],
      );
      assert.equal(limited, false);
      assert.ok(entries.every((item) => !("instructions" in item)));
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
);
