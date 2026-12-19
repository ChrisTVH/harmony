import assert from "node:assert/strict";
import { test } from "bun:test";
import {
  chmod,
  link,
  mkdir,
  mkdtemp,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { guidancePaths, loadGuidance } from "../../../src/agents/guidance.ts";

test.skipIf(process.platform !== "linux")(
  "loads only fixed role guidance and deduplicates whole documents",
  async () => {
    const home = await mkdtemp(join(tmpdir(), "harmony-guidance-unit-"));
    try {
      const dir = join(home, ".pi", "harmony", "agents", "system");
      assert.deepEqual((await loadGuidance("primary", home, false)).layers, []);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "AGENTS.md"), " Shared instructions\r\n");
      await writeFile(
        join(dir, "primary-behavior.md"),
        "Shared instructions\n",
      );
      await writeFile(join(dir, "secondary-behavior.md"), "Worker guidance");
      await writeFile(
        join(dir, "goals.json"),
        "private goals are not guidance",
      );
      const primary = await loadGuidance("primary", home);
      assert.deepEqual(primary.layers, [
        { file: "primary-behavior.md", content: "Shared instructions" },
      ]);
      const worker = await loadGuidance("secondary", home);
      assert.deepEqual(worker.layers, [
        { file: "AGENTS.md", content: "Shared instructions" },
        { file: "secondary-behavior.md", content: "Worker guidance" },
      ]);
      assert.notEqual(primary.revision, worker.revision);
      await writeFile(
        join(dir, "secondary-behavior.md"),
        "Updated worker guidance",
      );
      assert.equal(
        (await loadGuidance("primary", home)).revision,
        primary.revision,
      );
      assert.notEqual(
        (await loadGuidance("secondary", home)).revision,
        worker.revision,
      );
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform !== "linux")(
  "rejects unsafe guidance entries without using them",
  async () => {
    const home = await mkdtemp(join(tmpdir(), "harmony-guidance-boundary-"));
    try {
      const dir = join(home, ".pi", "harmony", "agents", "system");
      const file = join(dir, "AGENTS.md");
      const source = join(home, "not-guidance.md");
      await mkdir(dir, { recursive: true });
      await writeFile(source, "not a prompt");
      await symlink(source, file);
      await assert.rejects(loadGuidance("primary", home));
      await rm(file);
      await link(source, file);
      await assert.rejects(
        loadGuidance("primary", home),
        /Unsafe operator file/,
      );
      await rm(file);
      for (const text of [Buffer.from([255]), "x".repeat(8193), "nul\0"]) {
        await writeFile(file, text);
        await assert.rejects(loadGuidance("primary", home));
      }
      await writeFile(file, "valid");
      await chmod(file, 0o662);
      await assert.rejects(
        loadGuidance("primary", home),
        /Unsafe operator file/,
      );
      await chmod(file, 0o600);
      await chmod(dir, 0o775);
      await assert.rejects(
        loadGuidance("primary", home),
        /Unsafe operator directory/,
      );
      await chmod(dir, 0o700);
      const moved = join(home, "renamed-guidance");
      await rename(dir, moved);
      await symlink(moved, dir);
      await assert.rejects(loadGuidance("primary", home));
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform !== "linux")(
  "bundled guidance is role-specific and local files replace layers independently",
  async () => {
    const home = await mkdtemp(join(tmpdir(), "harmony-guidance-defaults-"));
    try {
      const dir = join(home, ".pi", "harmony", "agents", "system");
      const primary = await loadGuidance("primary", home);
      const secondary = await loadGuidance("secondary", home);
      assert.deepEqual(
        primary.layers.map((layer) => layer.file),
        ["AGENTS.md", "primary-behavior.md"],
      );
      assert.deepEqual(
        secondary.layers.map((layer) => layer.file),
        ["AGENTS.md", "secondary-behavior.md"],
      );
      assert.match(
        primary.layers[0]?.content ?? "",
        /Shared Agent Instructions/u,
      );
      assert.match(primary.layers[1]?.content ?? "", /Keep replies short/u);
      assert.match(
        secondary.layers[1]?.content ?? "",
        /the finding or result the primary needs/u,
      );
      assert.equal(primary.layers[0]?.content, secondary.layers[0]?.content);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "AGENTS.md"), "Local shared");
      await writeFile(join(dir, "primary-behavior.md"), "\n");
      assert.deepEqual((await loadGuidance("primary", home)).layers, [
        { file: "AGENTS.md", content: "Local shared" },
      ]);
      const override = await loadGuidance("secondary", home);
      assert.deepEqual(override.layers[1], secondary.layers[1]);
      assert.notEqual(override.revision, secondary.revision);
      assert.deepEqual((await loadGuidance("primary", home, false)).layers, [
        { file: "AGENTS.md", content: "Local shared" },
      ]);
      await rm(join(dir, "AGENTS.md"));
      await rm(join(dir, "primary-behavior.md"));
      assert.equal(
        (await loadGuidance("primary", home)).revision,
        primary.revision,
      );
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform !== "linux")(
  "uses a single guidance root and reserves both canonical and legacy paths",
  async () => {
    const home = await mkdtemp(join(tmpdir(), "harmony-guidance-move-"));
    try {
      const legacy = join(home, ".pi", "harmony");
      const system = join(legacy, "agents", "system");
      await mkdir(legacy, { recursive: true });
      await writeFile(join(legacy, "AGENTS.md"), "Legacy shared");
      await writeFile(join(legacy, "secondary-behavior.md"), "Legacy worker");
      assert.equal(
        (await loadGuidance("secondary", home, false)).layers.length,
        2,
      );
      await mkdir(system, { recursive: true });
      await writeFile(join(system, "AGENTS.md"), "New shared");
      assert.deepEqual((await loadGuidance("secondary", home, false)).layers, [
        { file: "AGENTS.md", content: "New shared" },
      ]);
      assert.deepEqual(
        guidancePaths(home),
        [system, legacy].flatMap((dir) =>
          ["AGENTS.md", "primary-behavior.md", "secondary-behavior.md"].map(
            (file) => join(dir, file),
          ),
        ),
      );
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
);
