import assert from "node:assert/strict";
import { test } from "bun:test";
import {
  authorizeReadDisclosure,
  type ReadDisclosureAuthority,
} from "../../../src/agents/coordination/authority.ts";
import { sealAssignment } from "../../../src/agents/coordination/assignment.ts";

const owner = {
  session: "root",
  branch: "branch",
  recipient: "root-route",
  workspaceRevision: "root:one",
  authorityRevision: "policy:one",
};
const preview = {
  id: "attempt",
  owner,
  assignment: sealAssignment({
    child: "reviewer",
    recipient: "child-route",
    profileRevision: "profile:one",
    task: "Read the note.",
    inputs: [
      { resource: "notes/draft.txt", revision: "revision:A", text: "approved" },
    ],
  }),
};

test("disclosure intersects both policies for each resource and requires current sealed bytes", async () => {
  const trace: string[] = [];
  let revision = "revision:A";
  const authority: ReadDisclosureAuthority = {
    ancestor: async (path) => {
      trace.push("ancestor:" + path);
      return "allow";
    },
    child: async (path) => {
      trace.push("child:" + path);
      return "allow";
    },
    verifyAssignment: async (_preview, stage) => {
      trace.push(stage);
      return true;
    },
    verifySnapshot: async (resource, expected) => {
      trace.push(resource + ":" + expected);
      return revision === expected;
    },
  };
  const signal = new AbortController().signal;
  const authorize = authorizeReadDisclosure(authority);
  assert.equal(await authorize(preview, "dispatch", signal), true);
  assert.deepEqual(trace, [
    "dispatch",
    "ancestor:notes",
    "child:notes",
    "ancestor:notes/draft.txt",
    "child:notes/draft.txt",
    "notes/draft.txt:revision:A",
  ]);
  revision = "revision:B";
  assert.equal(await authorize(preview, "delivery", signal), false);
  assert.equal(
    await authorizeReadDisclosure({
      ...authority,
      ancestor: async () => "deny",
    })(preview, "dispatch", signal),
    false,
  );
  assert.equal(
    await authorizeReadDisclosure({ ...authority, child: async () => "ask" })(
      preview,
      "dispatch",
      signal,
    ),
    false,
  );
  assert.equal(
    await authorizeReadDisclosure({
      ...authority,
      verifyAssignment: async () => false,
    })(preview, "dispatch", signal),
    false,
  );
});
