import assert from "node:assert/strict";
import { test } from "bun:test";
import {
  Editor,
  visibleWidth,
  type AutocompleteProvider,
  type TUI,
} from "@earendil-works/pi-tui";
import {
  attachmentAutocomplete,
  attachmentChip,
  stripImageChipIdentity,
  type AttachmentCandidate,
  type AttachmentSelection,
} from "../../../src/tui/editor/attachments.ts";

const fixtures: readonly AttachmentCandidate[] = [
  { kind: "directory", path: "guide files" },
  { kind: "file", path: "guide files/how to.md", media: "text" },
  { kind: "file", path: "screens/demo.png", media: "image" },
  { kind: "file", path: "report.pdf", media: "pdf" },
  { kind: "file", path: "clip.mp4", media: "unsupported" },
];

function editor(
  canAttach?: (selection: AttachmentSelection) => true | string,
  search?: (
    query: string,
    signal: AbortSignal,
  ) => Promise<readonly AttachmentCandidate[]>,
) {
  const seen: AttachmentSelection[] = [];
  const queries: string[] = [];
  const native: string[] = [];
  const base: AutocompleteProvider = {
    triggerCharacters: ["#"],
    shouldTriggerFileCompletion: () => false,
    async getSuggestions(lines, row) {
      native.push(lines[row]!);
      return { prefix: "/", items: [{ label: "goal", value: "goal" }] };
    },
    applyCompletion(lines, row, col) {
      return { lines, cursorLine: row, cursorCol: col };
    },
  };
  const picker = attachmentAutocomplete(base, {
    canAttach,
    async search(query, signal) {
      queries.push(query);
      return search ? search(query, signal) : fixtures;
    },
    select(selection) {
      seen.push(selection);
      return attachmentChip(selection, "ab" + seen.length);
    },
  });
  return { native, picker, queries, seen };
}

test("Harmony @ only references and $ only attaches instead of invoking Pi lookup", async () => {
  const { native, picker, queries, seen } = editor();
  const col = "Use @dem".length;
  const signal = new AbortController().signal;
  assert.deepEqual(picker.triggerCharacters, ["#", "@", "$"]);
  const references = ["First line", "Use @dem and continue."];
  const attachments = ["First line", "Use $dem and continue."];
  const r = await picker.getSuggestions(references, 1, col, { signal });
  const a = await picker.getSuggestions(attachments, 1, col, { signal });
  assert.ok(r && a);
  assert.deepEqual(queries, ["dem", "dem"]);
  assert.deepEqual(native, []);
  assert.ok(
    !r.items.some(
      (i) => i.label.startsWith("Attach") || i.label.startsWith("Unavailable"),
    ),
  );
  assert.ok(!a.items.some((i) => i.label.startsWith("Reference")));
  const ref = r.items.find((item) => item.label === "Reference demo.png");
  const img = a.items.find((item) => item.label === "Attach demo.png");
  assert.ok(ref && img);
  assert.match(ref.description!, /Path only/u);
  const reference = picker.applyCompletion(references, 1, col, ref, r.prefix);
  assert.deepEqual(reference.lines.map(stripImageChipIdentity), [
    "First line",
    "Use ⟦demo.png⟧ and continue.",
  ]);
  const image = picker.applyCompletion(attachments, 1, col, img, a.prefix);
  assert.deepEqual(image.lines.map(stripImageChipIdentity), [
    "First line",
    "Use ⟦demo.png⟧ and continue.",
  ]);
  assert.notEqual(
    image.lines[1],
    reference.lines[1],
    "the two same-name selections retain distinct internal identities",
  );
  assert.deepEqual(
    seen.map((item) => item.mode),
    ["reference", "attach"],
  );
  assert.equal(
    stripImageChipIdentity(image.lines[1]!.slice(0, image.cursorCol)),
    "Use ⟦demo.png⟧",
  );
  assert.equal(
    visibleWidth(image.lines[1]!.slice(0, image.cursorCol)),
    visibleWidth("Use ⟦demo.png⟧"),
  );
});

test("folder selection keeps search live; quoted paths and both PDF choices have clear labels", async () => {
  const { picker, queries, seen } = editor();
  const signal = new AbortController().signal;
  const root = await picker.getSuggestions(["@"], 0, 1, { signal });
  assert.ok(root);
  const browse = root.items.find(
    (item) => item.label === "Browse guide files/",
  );
  assert.ok(browse);
  const nested = picker.applyCompletion(["@"], 0, 1, browse, root.prefix);
  assert.deepEqual(nested.lines, ['@"guide files/']);
  const sub = await picker.getSuggestions(nested.lines, 0, nested.cursorCol, {
    signal,
  });
  assert.ok(sub);
  assert.deepEqual(queries, ["", "guide files/"]);
  const media = await picker.getSuggestions(["$"], 0, 1, { signal });
  assert.ok(media);
  const attachBrowse = media.items.find(
    (item) => item.label === "Browse guide files/",
  );
  assert.ok(attachBrowse);
  assert.deepEqual(
    picker.applyCompletion(["$"], 0, 1, attachBrowse, media.prefix).lines,
    ['$"guide files/'],
  );
  const page = media.items.find(
    (i) => i.label === "Attach PDF page 1 · report.pdf",
  );
  const text = media.items.find(
    (i) => i.label === "Attach PDF text · report.pdf",
  );
  assert.ok(page && text);
  assert.match(
    picker.applyCompletion(["$"], 0, 1, page, media.prefix).lines[0]!,
    /^⟦PDF page /u,
  );
  assert.match(
    picker.applyCompletion(["$"], 0, 1, text, media.prefix).lines[0]!,
    /^⟦PDF text /u,
  );
  assert.deepEqual(
    seen.map((item) => item.pdfView),
    ["image", "text"],
  );
  assert.equal(
    media.items.some((item) => item.label === "Attach clip.mp4"),
    false,
  );
});

test("Harmony $ can attach and apply inclusive line ranges to known text only", async () => {
  const { picker, queries, seen } = editor();
  const signal = new AbortController().signal;
  const lines = ['$"guide files/how to.md"#L3-L7'];
  const suggestions = await picker.getSuggestions(lines, 0, lines[0]!.length, {
    signal,
  });
  assert.ok(suggestions);
  assert.deepEqual(queries, ["guide files/how to.md"]);
  assert.deepEqual(
    suggestions.items.map((x) => x.label),
    ["Attach how to.md"],
  );
  const output = picker.applyCompletion(
    lines,
    0,
    lines[0]!.length,
    suggestions.items[0]!,
    suggestions.prefix,
  );
  assert.match(output.lines[0]!, /#L3-L7⟧/u);
  assert.deepEqual(seen[0]?.range, { start: 3, end: 7 });
  const single = ['@"guide files/how to.md"#L9'];
  const one = await picker.getSuggestions(single, 0, single[0]!.length, {
    signal,
  });
  assert.ok(one);
  picker.applyCompletion(
    single,
    0,
    single[0]!.length,
    one.items[0]!,
    one.prefix,
  );
  assert.deepEqual(seen[1]?.range, { start: 9, end: 9 });
  const literal = ['@"foo#L9"'];
  assert.ok(
    await picker.getSuggestions(literal, 0, literal[0]!.length, { signal }),
  );
  assert.equal(queries.at(-1), "foo#L9");
});

test("malformed, aborted or stale mention completions cannot create selections; commands stay native", async () => {
  const { picker, native, seen, queries } = editor();
  const control = new AbortController();
  const signal = control.signal;
  const search = await picker.getSuggestions(["@dem"], 0, 4, { signal });
  assert.ok(search);
  const stale = ["@different"];
  assert.equal(
    picker.applyCompletion(
      stale,
      0,
      "@different".length,
      search.items[0]!,
      search.prefix,
    ).lines,
    stale,
  );
  control.abort();
  assert.deepEqual(
    picker.applyCompletion(["@dem"], 0, 4, search.items[0]!, search.prefix)
      .lines,
    ["@dem"],
  );
  assert.deepEqual(seen, []);
  for (const line of [
    '@mal"formed',
    "$file#L7-L3",
    "$file#L0",
    "@!notes.md",
    "Price $20",
    "Price $20.50",
    "Value ${HOME}",
  ]) {
    assert.equal(
      await picker.getSuggestions([line], 0, line.length, {
        signal: new AbortController().signal,
      }),
      null,
    );
  }
  assert.deepEqual(queries, ["dem"]);
  for (const line of [
    "/goal",
    "! cat @notes",
    "! echo $PATH",
    "/goal $task",
    "send to alice@example.org",
    "costUSD$20",
  ]) {
    await picker.getSuggestions([line], 0, line.length, {
      signal: new AbortController().signal,
    });
  }
  assert.deepEqual(native, [
    "/goal",
    "! cat @notes",
    "! echo $PATH",
    "/goal $task",
    "send to alice@example.org",
    "costUSD$20",
  ]);
});

test("labels fit the terminal and never include control or nested chip markers", () => {
  const token = attachmentChip(
    {
      kind: "file",
      mode: "attach",
      media: "image",
      path: "some/" + "\u001b\u202e\n⟦" + "文".repeat(80) + "⟧.png",
    },
    "000ace",
  );
  assert.doesNotMatch(token, /[\p{Cc}\p{Cf}]/u);
  assert.equal([...token].filter((c) => c === "⟦").length, 1);
  assert.equal([...token].filter((c) => c === "⟧").length, 1);
  assert.ok(visibleWidth(token) <= 50);
});

test("unavailable image rows explain model compatibility and cannot arm an attachment", async () => {
  let capable = false;
  const { picker, seen } = editor((item) =>
    item.media === "image" && !capable
      ? "Selected model does not accept images"
      : true,
  );
  const lines = ["$demo"];
  const signal = new AbortController().signal;
  const blocked = await picker.getSuggestions(lines, 0, 5, { signal });
  assert.ok(blocked);
  const unavailable = blocked.items.find(
    (item) => item.label === "Unavailable · demo.png",
  );
  assert.equal(
    unavailable?.description,
    "Selected model does not accept images",
  );
  assert.ok(unavailable);
  assert.equal(
    picker.applyCompletion(lines, 0, 5, unavailable, blocked.prefix).lines,
    lines,
  );
  assert.deepEqual(seen, []);
  capable = true;
  const allowed = await picker.getSuggestions(lines, 0, 5, { signal });
  assert.ok(allowed);
  const image = allowed.items.find((item) => item.label === "Attach demo.png");
  assert.ok(image);
  capable = false;
  assert.equal(
    picker.applyCompletion(lines, 0, 5, image, allowed.prefix).lines,
    lines,
  );
  assert.deepEqual(seen, []);
});

function nativeEditor(picker: AutocompleteProvider) {
  const passthrough = (value: string) => value;
  const tui = {
    requestRender() {},
    terminal: { rows: 24, columns: 100 },
  } as unknown as TUI;
  const native = new Editor(tui, {
    borderColor: passthrough,
    selectList: {
      selectedPrefix: passthrough,
      selectedText: passthrough,
      description: passthrough,
      scrollInfo: passthrough,
      noMatch: passthrough,
    },
  });
  native.setAutocompleteProvider(picker);
  return native;
}

async function waitFor(condition: () => boolean) {
  const until = performance.now() + 1500;
  while (!condition() && performance.now() < until) await Bun.sleep(25);
  assert.ok(condition(), "Pi editor did not reach the expected state");
}

test("Pi Editor opens Harmony $ completion from typed input and undoes the inserted chip", async () => {
  const { picker, seen } = editor();
  const native = nativeEditor(picker);
  const before = "Use $guide#L1";
  for (const key of before) native.handleInput(key);
  await waitFor(() =>
    native.render(95).join("\n").includes("Attach how to.md"),
  );
  native.handleInput("\r");
  assert.match(native.getText(), /^Use ⟦Text ab1 · how to.md#L1⟧ /u);
  assert.deepEqual(seen[0]?.range, { start: 1, end: 1 });
  native.handleInput("\x1b[45;5u");
  assert.equal(native.getText(), before);
});

test("a stale native dropdown cannot stage a second attachment while its search is pending", async () => {
  const { picker, seen } = editor(undefined, async (query, signal) => {
    if (query === "demo.png") {
      await Bun.sleep(100);
      return signal.aborted
        ? []
        : fixtures.filter((candidate) => candidate.media === "image");
    }
    return fixtures;
  });
  const native = nativeEditor(picker);
  native.setText("Use $guide#L1");
  native.handleInput("\t");
  await waitFor(() => native.getText().includes("⟦Text"));
  const first = native.getText();
  native.handleInput("$");
  await waitFor(() =>
    native.render(95).join("\n").includes("Browse guide files/"),
  );
  for (const key of "demo.png") native.handleInput(key);
  // Pi can leave an older menu visible during a query refresh. It should not
  // arm that earlier match even if the operator presses Tab immediately.
  native.handleInput("\t");
  assert.equal(native.getText(), first + "$demo.png");
  assert.equal(seen.length, 1);
  native.handleInput("\t");
  await waitFor(() =>
    stripImageChipIdentity(native.getText()).includes("⟦demo.png⟧"),
  );
  assert.equal(seen[1]?.path, "screens/demo.png");
});

test("an explicit #P suffix selects PDF pages without treating a quoted filename as a page request", async () => {
  const { picker, queries, seen } = editor();
  const signal = new AbortController().signal;
  for (const line of ["$report.pdf#P2", '$"report.pdf"#P2']) {
    const result = await picker.getSuggestions([line], 0, line.length, {
      signal,
    });
    assert.ok(result);
    assert.deepEqual(
      result.items.map((item) => item.label),
      ["Attach PDF text page 2 · report.pdf", "Attach PDF page 2 · report.pdf"],
    );
    for (const item of result.items) {
      const applied = picker.applyCompletion(
        [line],
        0,
        line.length,
        item,
        result.prefix,
      );
      assert.match(applied.lines[0]!, /report.pdf#P2⟧/u);
    }
  }
  assert.deepEqual(
    seen.map((item) => [item.pdfView, item.page]),
    [
      ["text", 2],
      ["image", 2],
      ["text", 2],
      ["image", 2],
    ],
  );
  assert.deepEqual(queries, ["report.pdf", "report.pdf"]);
  const quoted = '@"report#P2.pdf"';
  assert.ok(
    await picker.getSuggestions([quoted], 0, quoted.length, { signal }),
  );
  assert.equal(queries.at(-1), "report#P2.pdf");
  const invalid = "@report.pdf#P0";
  assert.equal(
    await picker.getSuggestions([invalid], 0, invalid.length, { signal }),
    null,
  );
});

test("image chips use a compact filename with zero-width draft identity through wrapping and cursor movement", () => {
  const selection = {
    kind: "file",
    mode: "attach",
    media: "image",
    path: "/fixture/照片.png",
  } as const;
  const raw = attachmentChip(selection, "0123456789abcdef");
  const plain = "⟦照片.png⟧";
  assert.equal(stripImageChipIdentity(raw), plain);
  assert.equal(stripImageChipIdentity(raw.slice(0, -1)), plain.slice(0, -1));
  assert.equal(visibleWidth(raw), visibleWidth(plain));
  assert.equal(
    raw.length - plain.length,
    32,
    "16 opaque nibbles remain in the logical draft value",
  );
  assert.notEqual(
    raw,
    attachmentChip({ ...selection, mode: "reference" }, "fedcba9876543210"),
  );
  assert.throws(
    () => attachmentChip(selection, "not-hex"),
    /invalid image chip identity/iu,
  );
  const unrelated = "名" + String.fromCodePoint(0xe0100);
  assert.equal(stripImageChipIdentity(unrelated), unrelated);
  assert.equal(
    attachmentChip(
      { ...selection, path: selection.path + String.fromCodePoint(0xe0100) },
      "0123456789abcdef",
    ),
    raw,
  );

  const { picker } = editor();
  const encodedEditor = nativeEditor(picker);
  const plainEditor = nativeEditor(picker);
  encodedEditor.setText("Before " + raw + " after");
  plainEditor.setText("Before " + plain + " after");
  const withoutIdentity = (row: string) =>
    row.replace(/[\u{E0100}-\u{E010F}]/gu, "");
  for (const width of [10, 15, 32]) {
    assert.deepEqual(
      encodedEditor.render(width).map(withoutIdentity),
      plainEditor.render(width),
    );
  }
  encodedEditor.setText(raw);
  encodedEditor.handleInput("\x1b[D");
  assert.equal(encodedEditor.getCursor()?.col, raw.length - 1);
  encodedEditor.handleInput("\x1b[D");
  assert.equal(
    encodedEditor.getCursor()?.col,
    raw.indexOf("g"),
    "cursor moves across the whole zero-width cluster",
  );
});
