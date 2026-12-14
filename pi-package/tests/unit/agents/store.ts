import assert from "node:assert/strict";
import { test } from "bun:test";
import { chmod, link, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadAgentDefinition } from "../../../src/agents/store.ts";

test.skipIf(process.platform !== "linux")("agent loader keeps the local file boundary for both roles", async () => {
	const home = await mkdtemp(join(tmpdir(), "harmony-agent-definitions-"));
	const dir = join(home, ".pi", "harmony", "agents");
	const primary = join(dir, "coordinator.md");
	const secondary = join(dir, "reviewer.md");
	try {
		await mkdir(dir, { recursive: true });
		await writeFile(primary, "---\nrole: primary\nname: Coordinator\ndescription: Coordinate approved work.\n---\nPlan.");
		await writeFile(secondary, "---\nrole: secondary\nname: Reviewer\ndescription: Review approved snapshots.\n---\nReview.");
		assert.equal((await loadAgentDefinition("coordinator", home)).role, "primary");
		assert.equal((await loadAgentDefinition("reviewer", home)).role, "secondary");
		await writeFile(join(dir, "legacy.md"), "---\nrole: secondary\nname: Reviewer\n---\nReview.");
		await assert.rejects(loadAgentDefinition("legacy", home), /require a description/);
		assert.equal((await loadAgentDefinition("legacy", home, "secondary-compatibility")).description, null);


		await chmod(dir, 0o775);
		await assert.rejects(loadAgentDefinition("coordinator", home), /Unsafe operator directory/);
		await chmod(dir, 0o700);
		await chmod(join(dir, ".."), 0o775);
		await assert.rejects(loadAgentDefinition("coordinator", home), /Unsafe operator directory/);
		await chmod(join(dir, ".."), 0o700);
		await symlink(secondary, join(dir, "alias.md"));
		await assert.rejects(loadAgentDefinition("alias", home));
		await link(secondary, join(dir, "hard.md"));
		await assert.rejects(loadAgentDefinition("hard", home), /bounded regular file/);
		await chmod(primary, 0o664);
		await assert.rejects(loadAgentDefinition("coordinator", home), /bounded regular file/);
		await writeFile(join(dir, "invalid.md"), Buffer.from([0xff]));
		await assert.rejects(loadAgentDefinition("invalid", home));
		await assert.rejects(loadAgentDefinition("../coordinator", home), /Invalid agent ID/);
	} finally {
		await rm(home, { recursive: true, force: true });
	}
});
