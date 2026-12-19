import assert from "node:assert/strict";
import { test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runScenario, unavailable, waitForJob } from "./scenario.ts";

test.skipIf(unavailable)(
  "Pi refuses secondary evidence denied by either policy layer",
  async () => {
    const secondary =
      "---\nrole: secondary\nname: Fixture reader\ndescription: Review snapshots.\n";
    const start = (agent: string, files: string[] = []): object => ({
      action: "start",
      agent,
      files,
      task: "Use only authorized evidence",
    });
    const denied = (previous: string): void => {
      assert.match(previous, /secondary operation refused/);
    };
    const result = await runScenario({
      profiles: [
        {
          id: "reader",
          files: ["private.txt", "inherited.txt", "approved.txt"],
          question: false,
          permission_profile: "worker",
        },
        {
          id: "unknown",
          files: [],
          question: false,
          permission_profile: "missing",
        },
        { id: "coordinator", files: [], question: false },
      ],
      policy: {
        profile: "primary",
        profiles: {
          primary: [
            { action: "delegate", resource: "*", effect: "ask" },
            { action: "read", resource: "src*", effect: "allow" },
            { action: "read", resource: "src/inherited.txt", effect: "deny" },
          ],
          worker: [
            { action: "delegate", resource: "reader", effect: "allow" },
            { action: "read", resource: "src*", effect: "allow" },
          ],
        },
      },
      async prepare({ agents, cwd }) {
        await Promise.all([
          writeFile(
            join(agents, "reader.md"),
            secondary +
              'permission_profile: worker\ndeny: [{"action":"read","resource":"src/private.txt"}]\n---\nReview.',
          ),
          writeFile(
            join(agents, "unknown.md"),
            secondary + "permission_profile: missing\n---\nReview.",
          ),
          writeFile(
            join(agents, "coordinator.md"),
            secondary.replace("role: secondary", "role: primary") +
              "---\nCoordinate.",
          ),
          writeFile(
            join(cwd, "approved.txt"),
            "fixture allowed by both layers",
          ),
          writeFile(join(cwd, "private.txt"), "fixture denied by frontmatter"),
          writeFile(join(cwd, "inherited.txt"), "fixture denied by primary"),
        ]);
      },
      worker: () => "Approved report.",
      steps: [
        () => start("reader", ["private.txt"]),
        (previous) => {
          denied(previous);
          return start("reader", ["inherited.txt"]);
        },
        (previous) => {
          denied(previous);
          return start("unknown");
        },
        (previous) => {
          denied(previous);
          return start("coordinator");
        },
        (previous) => {
          denied(previous);
          return start("reader", ["approved.txt"]);
        },
        waitForJob,
        (previous) => {
          assert.match(previous, /Approved report/);
        },
      ],
    });
    assert.equal(result.calls, 1);
    assert.equal(result.approvals, 1);
    assert.doesNotMatch(result.journal, /fixture denied by/);
  },
  45_000,
);

test.skipIf(unavailable)(
  "direct child uses only its separately configured bearer and does not receive root-only tools",
  async () => {
    const bearer = "SYNTHETIC_DEDICATED_WORKER_BEARER";
    let rootCredential: string | undefined;
    await runScenario({
      profiles: [
        {
          id: "reader",
          files: [],
          question: false,
          permission_profile: "worker",
        },
      ],
      policy: {
        profile: "primary",
        profiles: {
          primary: [{ action: "*", resource: "*", effect: "allow" }],
          worker: [{ action: "*", resource: "*", effect: "allow" }],
        },
      },
      workerBearer: bearer,
      inspectAuthorization(route, authorization) {
        if (route === "primary") {
          assert.ok(authorization);
          rootCredential ??= authorization;
          assert.equal(authorization, rootCredential);
          assert.notEqual(authorization, "Bearer " + bearer);
        } else {
          assert.ok(rootCredential);
          assert.equal(authorization, "Bearer " + bearer);
          assert.notEqual(authorization, rootCredential);
        }
      },
      prepare: ({ agents }) =>
        writeFile(
          join(agents, "reader.md"),
          "---\nrole: secondary\nname: Reader\ndescription: Read a task.\npermission_profile: worker\n---\nReturn a short report.",
        ),
      worker(raw) {
        assert.ok(rootCredential);
        assert.ok(
          !raw.includes(bearer) &&
            !raw.includes(rootCredential.replace(/^Bearer /u, "")),
        );
        const tools = JSON.parse(raw).tools as
          { function: { name: string } }[] | undefined;
        assert.deepEqual(tools?.map(({ function: { name } }) => name) ?? [], [
          "harmony_check_patch_syntax",
          "scratch_files",
        ]);
        return "Synthetic isolated report.";
      },
      steps: [
        () => ({
          action: "start",
          prompt: "Provide a report.",
          agent: "reader",
          ephemeral: true,
        }),
        waitForJob,
        (previous) => {
          assert.match(previous, /Synthetic isolated report/u);
        },
      ],
    });
  },
  50_000,
);
