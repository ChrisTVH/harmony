import assert from "node:assert/strict";
import { test } from "bun:test";
import { realpathSync } from "node:fs";
import {
  relativeWorkspacePath,
  workspaceLookup,
} from "../../../src/permissions/workspace-path.ts";

test("absolute lookup accepts only lexically scoped paths and preserves the directory requirement", () => {
  const cwd = realpathSync(process.cwd());
  assert.equal(relativeWorkspacePath(cwd, cwd), ".");
  assert.equal(
    relativeWorkspacePath(cwd, cwd + "/notes/first.md"),
    "notes/first.md",
  );
  assert.equal(
    relativeWorkspacePath(cwd, cwd + "/notes/first.md/"),
    "notes/first.md/",
  );
  assert.equal(
    relativeWorkspacePath(cwd, cwd + "/notes/first.md/."),
    "notes/first.md/",
  );
  assert.equal(
    relativeWorkspacePath(cwd, cwd + "/notes/../private"),
    cwd + "/notes/../private",
  );
  assert.throws(
    () => workspaceLookup(cwd, { path: cwd + "-neighbor/note" }),
    /inside the active working directory/,
  );
  assert.throws(
    () => workspaceLookup("/", { path: "/etc/example" }),
    /inside the active working directory/,
  );
  assert.deepEqual(workspaceLookup(cwd, { path: cwd + "/note", limit: 1 }), {
    path: "note",
    limit: 1,
  });
});
