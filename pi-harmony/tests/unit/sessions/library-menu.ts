import assert from "node:assert/strict";
import { test } from "bun:test";
import type { AutocompleteProvider } from "@earendil-works/pi-tui";
import { libraryMenu } from "../../../src/sessions/library-menu.ts";
import type { LibrarySession } from "../../../src/sessions/library.ts";
import { sessionAutocomplete } from "../../../src/tui/editor/session-autocomplete.ts";

function row(
  id: string,
  cwd: string,
  archived = false,
  parent?: string,
): LibrarySession {
  return {
    id,
    cwd,
    archived,
    parent,
    title: "Same title",
    identity: id,
    name: id,
    source: id,
  };
}

test("session branches mark the current project and keep actions tied to the exact row", () => {
  const current = {
    ...row("one", "/work/now"),
    lastOpened: Date.UTC(2026, 11, 18, 16),
  };
  const fork = row("fork", "/work/now", false, "/sessions/parent");
  const other = row("two", "/work/elsewhere");
  const archive = row("three", "/work/elsewhere", true);
  const load = async () => ({ title: "Children", rows: [] });
  const menu = libraryMenu(
    [current, fork, other, archive],
    current.cwd,
    current.id,
    current.name,
    load,
  );
  assert.deepEqual(
    menu.rows.map((item) => item.label),
    ["Current project · now", "Other projects", "Children of current session"],
  );
  const now = menu.rows[0],
    elsewhere = menu.rows[1];
  assert.ok(now && "branch" in now && elsewhere && "branch" in elsewhere);
  const saved = now.branch.rows[0],
    foreign = elsewhere.branch.rows[0];
  assert.ok(saved && "branch" in saved && foreign && "branch" in foreign);
  const live = foreign.branch.rows[0],
    archived = foreign.branch.rows[1];
  assert.ok(live && "branch" in live && archived && "branch" in archived);
  const nowRow = saved.branch.rows[0],
    forkRow = saved.branch.rows[1],
    foreignRow = live.branch.rows[0],
    archiveRow = archived.branch.rows[0];
  assert.ok(
    nowRow &&
      "branch" in nowRow &&
      forkRow &&
      "branch" in forkRow &&
      foreignRow &&
      "branch" in foreignRow &&
      archiveRow &&
      "branch" in archiveRow,
  );
  assert.equal(nowRow.label, "Same title · Current session");
  assert.equal(nowRow.detail, "Last opened: 2026-12-18 16:00 UTC");
  assert.equal(foreignRow.detail, "Last opened: unknown");
  assert.deepEqual(nowRow.branch.rows[0], { label: "Children", load });
  assert.deepEqual(foreignRow.branch.rows[0], {
    label: "Open",
    value: { kind: "open", session: other },
  });
  assert.deepEqual(archiveRow.branch.rows, [
    { label: "Restore", value: { kind: "restore", session: archive } },
  ]);
  assert.deepEqual(
    forkRow.branch.rows.map((item) => item.label),
    ["Open", "Open and view children"],
  );
});

test("session autocomplete displays the model title while inserting the stable ID", async () => {
  const base = {
    getSuggestions: async () => null,
    applyCompletion: () => {
      throw new Error("Not used");
    },
  } satisfies AutocompleteProvider;
  const editor = sessionAutocomplete(
    base,
    async (prefix) => [{ id: prefix + "123", title: "Plano de migración" }],
    () => "active",
    async () => [{ id: "archive-xyz", title: "Sesión guardada" }],
  );
  const signal = new AbortController().signal;
  const choices = await editor.getSuggestions(
    ["/session delete id-"],
    0,
    "/session delete id-".length,
    { signal },
  );
  assert.deepEqual(choices, {
    prefix: "id-",
    items: [
      { value: "id-123", label: "Plano de migración", description: "id-123" },
    ],
  });
  const restore = await editor.getSuggestions(
    ["/session restore "],
    0,
    "/session restore ".length,
    { signal },
  );
  assert.equal(restore?.items[0]?.value, "archive-xyz");
  assert.equal(restore?.items[0]?.label, "Sesión guardada");
});
