import assert from "node:assert/strict";
import { test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runScenario, unavailable } from "./scenario.ts";

const catalog = { action: "catalog" };

test.skipIf(unavailable)(
  "Pi catalog lists only eligible metadata and does not replay it",
  async () => {
    const privateData =
      /Catalog eligible description|Catalog excluded label|Catalog private instructions/;
    const result = await runScenario({
      profiles: [
        "reader",
        "legacy",
        "blocked",
        "malformed",
        "primary",
        "unknown",
      ].map((id) => ({
        id,
        files: [],
        question: false,
        ...(id === "unknown" ? { permission_profile: "missing" } : {}),
      })),
      policy: {
        profile: "primary",
        profiles: {
          primary: [{ action: "delegate", resource: "*", effect: "ask" }],
        },
        hard_deny: [
          { action: "subagent", resource: "blocked", effect: "deny" },
        ],
      },
      async prepare({ agents }) {
        const definition = (
          role: string,
          name: string,
          fields: string,
        ): string =>
          "---\nrole: " +
          role +
          "\nname: " +
          name +
          "\n" +
          fields +
          "---\nCatalog private instructions.\n";
        for (const [id, text] of [
          [
            "reader",
            definition(
              "secondary",
              "Reader",
              "description: Catalog eligible description\n",
            ),
          ],
          ["legacy", definition("secondary", "Legacy", "")],
          [
            "blocked",
            definition(
              "secondary",
              "Catalog excluded label",
              "description: Not listed\n",
            ),
          ],
          [
            "primary",
            definition(
              "primary",
              "Catalog excluded label",
              "description: Not listed\n",
            ),
          ],
          [
            "unconfigured",
            definition(
              "secondary",
              "Catalog excluded label",
              "description: Not listed\n",
            ),
          ],
          [
            "unknown",
            definition(
              "secondary",
              "Catalog excluded label",
              "description: Not listed\npermission_profile: missing\n",
            ),
          ],
          ["malformed", "Catalog excluded label"],
        ]) {
          assert.ok(id && text);
          await writeFile(join(agents, id + ".md"), text);
        }
      },
      steps: [
        (_, raw) => {
          assert.doesNotMatch(raw, privateData);
          return catalog;
        },
        (previous, raw) => {
          assert.deepEqual(JSON.parse(previous), {
            agents: [
              {
                id: "reader",
                name: "Reader",
                description: "Catalog eligible description",
              },
            ],
          });
          assert.doesNotMatch(
            raw,
            /Catalog excluded label|Catalog private instructions/,
          );
          return {
            action: "start",
            agent: "unconfigured",
            task: "Cannot select an unconfigured worker",
          };
        },
        (previous, raw) => {
          assert.match(previous, /secondary operation refused/);
          assert.doesNotMatch(raw, privateData);
        },
      ],
    });
    assert.equal(result.calls, 0);
    assert.equal(result.approvals, 0);
    assert.doesNotMatch(result.journal, privateData);
  },
  45_000,
);
