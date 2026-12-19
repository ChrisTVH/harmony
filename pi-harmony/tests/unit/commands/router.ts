import assert from "node:assert/strict";
import { test } from "bun:test";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import { harmonyCommandMenu } from "../../../src/tui/screens/harmony-commands.ts";
import {
  completeCommands,
  positiveId,
  protectLocalCommand,
  type CommandRoute,
} from "../../../src/commands/router.ts";

const run = async (): Promise<void> => {};
const routes: CommandRoute[] = [
  { group: "goal", action: "list", description: "List goals", run },
  {
    group: "goal",
    action: "attach",
    description: "Attach a goal",
    run,
    argument: {
      usage: "ID",
      required: true,
      valid: positiveId,
      async choices() {
        return [
          { value: "12", label: "#12", description: "open" },
          { value: "3", label: "#3" },
        ];
      },
    },
  },
  {
    group: "terminal",
    action: "stop",
    description: "Stop a job",
    run,
    argument: {
      usage: "[job number]",
      valid: positiveId,
      choices: () => [{ value: "2", label: "#2" }],
    },
  },
];

test("Harmony completes entire argument prefixes, groups, actions and live IDs", async () => {
  assert.deepEqual(await completeCommands(routes, "go"), [
    { value: "goal ", label: "goal" },
  ]);
  assert.deepEqual(await completeCommands(routes, "goal a"), [
    {
      value: "goal attach ",
      label: "attach",
      description: "Attach a goal",
    },
  ]);
  assert.deepEqual(await completeCommands(routes, "goal attach 1"), [
    {
      value: "goal attach 12",
      label: "#12",
      description: "open",
    },
  ]);
  assert.deepEqual(await completeCommands(routes, "terminal stop "), [
    { value: "terminal stop 2", label: "#2" },
  ]);
  for (const prefix of [
    "goal attach 1 ",
    "goal attach +",
    "goal",
    "goal attach",
    "goal attach 12",
    "goal\nattach",
    "goal attach 01",
    "goal list ",
    "plan ",
    "a".repeat(257),
  ]) {
    assert.equal(await completeCommands(routes, prefix), null, prefix);
  }
  assert.ok(positiveId("2"));
  assert.ok(!positiveId("9007199254740993"));
});

test("only the restore route permits its full long archive argument", async () => {
  const name = "a".repeat(255);
  const extended = [
    ...routes,
    {
      group: "sessions",
      action: "restore",
      description: "Restore a session",
      run,
      argument: {
        usage: "Archive",
        maxLength: 255,
        valid: (value: string) => value.length <= 255,
        choices: () => [{ value: name, label: name }],
      },
    },
  ];
  assert.deepEqual(
    await completeCommands(extended, "sessions restore " + name.slice(0, -1)),
    [{ value: "sessions restore " + name, label: name }],
  );
  assert.equal(
    await completeCommands(extended, "sessions restore " + name + "a"),
    null,
  );
  assert.equal(await completeCommands(extended, "goal attach " + name), null);
});

test("explicit Memory shortcuts are not suggested alongside the toggle", async () => {
  const memory: CommandRoute[] = [
    {
      group: "memory",
      action: "enable",
      menu: false,
      description: "Explicit enable",
      run,
    },
    {
      group: "memory",
      action: "disable",
      menu: false,
      description: "Explicit disable",
      run,
    },
    { group: "memory", action: "toggle", description: "Toggle sharing", run },
  ];
  assert.deepEqual(
    (await completeCommands(memory, "memory "))?.map((choice) => choice.label),
    ["toggle"],
  );
  assert.equal(await completeCommands(memory, "memory en"), null);
});

test("project Memory has one branch without treating field sharing and revocation as the same action", () => {
  const menu = harmonyCommandMenu(
    [
      { group: "memory", action: "toggle", description: "Global toggle", run },
      {
        group: "memory",
        action: "project-enable",
        description: "Share one field",
        menu: () => ({
          label: "Share one preference",
          section: "Project Memory",
        }),
        run,
      },
      {
        group: "memory",
        action: "project-disable",
        description: "Revoke all fields",
        menu: () => ({
          label: "Stop all project sharing",
          section: "Project Memory",
        }),
        run,
      },
    ],
    {} as ExtensionCommandContext,
    "memory",
  ).initialBranch;
  assert.ok(menu);
  assert.deepEqual(
    menu.rows.map((row) => row.label),
    ["Toggle", "Project Memory"],
  );
  const project = menu.rows[1];
  assert.ok(project && "branch" in project);
  assert.deepEqual(
    project.branch.rows.map((row) => row.label),
    ["Share one preference", "Stop all project sharing"],
  );
});

test("reserved local input stays handled if the UI notification throws", () => {
  let dispatch: ((event: { text: string }, ctx: object) => unknown) | undefined;
  const pi = {
    on(_event: string, handler: typeof dispatch) {
      dispatch = handler;
    },
  } as unknown as ExtensionAPI;
  protectLocalCommand(pi, "goal");
  assert.ok(dispatch);
  let notifications = 0;
  const ctx = {
    hasUI: true,
    ui: {
      notify() {
        notifications++;
        throw new Error("Unavailable UI");
      },
    },
  };
  assert.deepEqual(dispatch({ text: "  /goal\tWrite the handbook" }, ctx), {
    action: "handled",
  });
  assert.equal(notifications, 1);
  assert.equal(dispatch({ text: "/goals" }, ctx), undefined);
  assert.equal(notifications, 1);
});
