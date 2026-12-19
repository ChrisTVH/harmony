import assert from "node:assert/strict";
import { test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { ASIDE_WIDTH } from "../../../src/tui/aside/render.ts";
import { stripImageChipIdentity } from "../../../src/tui/editor/attachments.ts";
import { harmonyBin, piCli } from "../../fixtures/paths.ts";

const ESC = "\x1b";

const png =
  "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAYAAADED76LAAAAFklEQVQY02P8z8DwnwEPYGIgAIaHAgASWwIOiR8oFgAAAABJRU5ErkJggg==";

test.skipIf(!piCli || process.platform !== "linux")(
  "Harmony $ attaches workspace files in Pi without retaining or replaying their content",
  async () => {
    assert.ok(piCli);
    const home = await mkdtemp(join(tmpdir(), "harmony-attach-"));
    const cwd = join(home, "project");
    const agent = join(home, "agent");
    const sessions = join(home, "sessions");
    const config = join(home, ".pi", "harmony");
    const note = "SYNTHETIC ATTACHED LINE";
    const externalDir = join(home, "external");
    const externalPath = join(externalDir, "outside.md");
    const externalText = "SYNTHETIC EXACT EXTERNAL CONTENT";
    const externalRaster = join(externalDir, "outside-image.png");
    const fixtureBin = join(home, "fixture-bin");
    const clipboardMime = join(home, "clipboard-mime");
    const clipboardText = join(home, "clipboard-text");
    const notSelected = "SYNTHETIC UNSELECTED LINE";
    const referenceText = "SYNTHETIC REFERENCE ONLY BODY";
    const appearance = join(home, "appearance.json");
    const skill = join(agent, "skills", "appearance-skill");
    const requests: { messages: unknown[] }[] = [];
    const titleRequests: unknown[] = [];
    const requestedCopies = new Set<string>();
    const temporaryPath = (value: unknown, suffix: string) =>
      (
        JSON.stringify(value).match(
          /\/tmp\/harmony\/operator-attachments\/[a-zA-Z0-9_./-]+/gu,
        ) ?? []
      ).find((path) => path.endsWith(suffix));
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const value = (await request.json()) as { messages: unknown[] };
        const title = JSON.stringify(value).includes(
          "Give this session a short",
        );
        if (title) titleRequests.push(value);
        else requests.push(value);
        const frame = (delta: object, finish_reason: string | null) =>
          JSON.stringify({
            id: "fixture",
            object: "chat.completion.chunk",
            created: 1,
            model: "fixture",
            choices: [{ index: 0, delta, finish_reason }],
          });
        const wire = JSON.stringify(value);
        const copy =
          !title &&
          wire.includes("CONSULT_TEMP_IMAGE") &&
          !requestedCopies.has("image")
            ? {
                id: "image",
                name: "harmony_view",
                path: temporaryPath(requests[0], ".png"),
              }
            : !title &&
                wire.includes("CONSULT_TEMP_TEXT") &&
                !requestedCopies.has("text")
              ? {
                  id: "text",
                  name: "harmony_read",
                  path: temporaryPath(requests[0], ".txt"),
                }
              : undefined;
        if (copy) requestedCopies.add(copy.id);
        const delta = copy
          ? {
              role: "assistant",
              tool_calls: [
                {
                  index: 0,
                  id: "copy-" + copy.id,
                  type: "function",
                  function: {
                    name: copy.name,
                    arguments: JSON.stringify({
                      path: copy.path,
                      ...(copy.id === "image" ? { detail: "high" } : {}),
                    }),
                  },
                },
              ],
            }
          : {
              role: "assistant",
              content: title
                ? "Attachment study"
                : (requests.length === 1 ? "# " : "") +
                  "Acknowledged " +
                  requests.length,
            };
        return new Response(
          "data: " +
            frame(delta, null) +
            "\n\ndata: " +
            frame({}, copy ? "tool_calls" : "stop") +
            "\n\ndata: [DONE]\n\n",
          {
            headers: { "content-type": "text/event-stream" },
          },
        );
      },
    });
    let screen = "";
    await using terminal = new Bun.Terminal({
      cols: 160,
      rows: 35,
      data(_terminal, data) {
        screen = (screen + Buffer.from(data).toString("utf8")).slice(-110_000);
      },
    });
    let child: ReturnType<typeof Bun.spawn> | undefined;
    const wait = async (
      current: () => boolean | Promise<boolean>,
      timeout = 12_000,
    ): Promise<void> => {
      const until = performance.now() + timeout;
      while (performance.now() < until && child?.exitCode === null) {
        if (await current()) return;
        await Bun.sleep(30);
      }
      assert.fail(stripVTControlCharacters(screen).slice(-3600));
    };
    const shows = (text: string) =>
      stripImageChipIdentity(stripVTControlCharacters(screen)).includes(text);
    try {
      await Promise.all([
        mkdir(cwd),
        mkdir(agent),
        mkdir(sessions),
        mkdir(config, { recursive: true, mode: 0o700 }),
        mkdir(externalDir),
        mkdir(fixtureBin),
      ]);
      await mkdir(skill, { recursive: true });
      await Promise.all([
        writeFile(join(cwd, "notes.md"), note + "\n" + notSelected + "\n"),
        writeFile(
          join(skill, "SKILL.md"),
          "---\nname: appearance-skill\ndescription: Synthetic layout witness.\n---\nLayout fixture.\n",
        ),
        writeFile(join(cwd, "reference.md"), referenceText + "\n"),
        writeFile(externalPath, externalText + "\n"),
        writeFile(externalRaster, Buffer.from(png, "base64")),
        writeFile(
          join(fixtureBin, "wl-paste"),
          '#!/bin/sh\nif [ "$1" = --list-types ]; then cat "$HARMONY_ATTACHMENT_TEST_MIME";\n' +
            'elif grep -qx text/plain "$HARMONY_ATTACHMENT_TEST_MIME"; then cat "$HARMONY_ATTACHMENT_TEST_TEXT";\n' +
            'else cat "$HARMONY_ATTACHMENT_TEST_CLIPBOARD"; fi\n',
          { mode: 0o700 },
        ),
        writeFile(clipboardMime, "text/plain\n"),
        writeFile(
          clipboardText,
          Array.from({ length: 11 }, (_, i) => "Paste witness " + (i + 1)).join(
            "\n",
          ),
        ),
        writeFile(join(cwd, "photo.png"), Buffer.from(png, "base64")),
        writeFile(
          join(config, "preferences.toml"),
          "version = 1\n[session_retention]\nauto_cleanup = false\n",
          { mode: 0o600 },
        ),
        writeFile(
          join(agent, "models.json"),
          JSON.stringify({
            providers: {
              fixture: {
                baseUrl: "http://127.0.0.1:" + server.port + "/v1",
                api: "openai-completions",
                apiKey: "fixture-key",
                models: [
                  {
                    id: "fixture",
                    name: "Attachment fixture",
                    input: ["text", "image"],
                  },
                ],
              },
            },
          }),
        ),
      ]);
      const env = {
        HOME: home,
        PATH: fixtureBin + ":" + process.env.PATH,
        TERM: "xterm-256color",
        PI_OFFLINE: "1",
        HARMONY_BIN: harmonyBin,
        ATTACHMENT_APPEARANCE_FIXTURE: appearance,
        WAYLAND_DISPLAY: "harmony-fixture-no-compositor",
        HARMONY_ATTACHMENT_TEST_CLIPBOARD: join(cwd, "photo.png"),
        HARMONY_ATTACHMENT_TEST_MIME: clipboardMime,
        HARMONY_ATTACHMENT_TEST_TEXT: clipboardText,
        HARMONY_REQUIRE_READ_ROOT: "1",
        HARMONY_PRIMARY_AGENT: "harmony",
        HARMONY_READ_ROOT: cwd,
        HARMONY_PERMISSION_RULES: JSON.stringify({
          profile: "harmony",
          profiles: {
            harmony: [
              { action: "read", resource: "*", effect: "allow" },
              { action: "view", resource: "*", effect: "allow" },
              { action: "discover", resource: "*", effect: "allow" },
              {
                action: "external_directory",
                resource: externalDir,
                effect: "ask",
              },
            ],
          },
        }),
      };
      child = Bun.spawn(
        [
          process.execPath,
          piCli,
          "--agent-dir",
          agent,
          "--session-dir",
          sessions,
          "--no-extensions",
          "--no-mcp",
          "--no-context-files",
          "--tui-mode",
          "fullscreen",
          "--provider",
          "fixture",
          "--model",
          "fixture",
          "-e",
          fileURLToPath(new URL("../../../index.ts", import.meta.url)),
          "-e",
          fileURLToPath(new URL("./appearance-pi.ts", import.meta.url)),
        ],
        { cwd, terminal, env },
      );
      await wait(() => shows("Ask anything") || shows("/ commands"), 30_000);
      let visual: {
        rows: string[];
        columns: number;
        attach: string;
        reference: string;
        heading: string;
        inline: string;
        paste: string;
        pasteTail: string;
      };
      const chipFrame = (mode: "reference" | "attach") =>
        wait(async () => {
          try {
            visual = JSON.parse(await readFile(appearance, "utf8"));
          } catch {
            return false;
          }
          if (!visual.rows.some((row) => row.includes(visual[mode])))
            return false;
          const clean = visual.rows.map(stripVTControlCharacters);
          if (
            !clean.some(
              (row) =>
                row.indexOf("appearance-skill") >= visual.columns - ASIDE_WIDTH,
            )
          )
            return false;
          const label = mode === "reference" ? "1 path only" : "2 attach once";
          const status = clean.find((row) => row.includes(label));
          return (
            status?.indexOf(label) ===
            Math.floor((visual.columns - ASIDE_WIDTH - label.length) / 2)
          );
        });
      const pasteAtEdge = (prefix: string) =>
        wait(async () => {
          try {
            visual = JSON.parse(await readFile(appearance, "utf8"));
          } catch {
            return false;
          }
          return visual.rows.some(
            (row) =>
              stripVTControlCharacters(row).trim() ===
                prefix + "[paste #1 +11 lines]" &&
              row.includes("\x1b[4m[\x1b[24m") &&
              !row.includes("\x1b[7m"),
          );
        });
      // Wait for the extension's live viewport, not an early startup frame.
      await wait(async () => {
        try {
          visual = JSON.parse(await readFile(appearance, "utf8"));
        } catch {
          return false;
        }
        return visual.rows.some((row) =>
          stripVTControlCharacters(row).includes("Ask anything"),
        );
      });
      terminal.write("\x16");
      await wait(() => shows("[paste #1 +11 lines]"));
      terminal.write("\x1b[D");
      await pasteAtEdge("");
      terminal.write("a");
      await pasteAtEdge("a");
      terminal.write("\x1b[C\x7f\x7f");
      await wait(async () => {
        try {
          visual = JSON.parse(await readFile(appearance, "utf8"));
        } catch {
          return false;
        }
        return !visual.rows.some((row) => row.includes("[paste #1"));
      });
      // A rejected ninth path must leave both the editor and the selection unchanged.
      for (let i = 0; i < 8; i++) {
        terminal.write("\x1b[200~" + join(cwd, "photo.png") + "\x1b[201~");
        await wait(() => shows(i + 1 + " attach once"));
      }
      terminal.write(
        "\x1b[200~" + join(externalDir, "not-staged.png") + "\x1b[201~",
      );
      await wait(() => shows("Too many attachments"));
      assert.ok(
        !shows("not-staged.png"),
        "a rejected path was inserted as plain text",
      );
      terminal.write("\x15");
      await wait(async () => {
        try {
          visual = JSON.parse(await readFile(appearance, "utf8"));
        } catch {
          return false;
        }
        return visual.rows.some((row) =>
          stripVTControlCharacters(row).includes("Ask anything"),
        );
      });
      for (const char of "@photo.png") {
        terminal.write(char);
        await Bun.sleep(30);
      }
      await Bun.sleep(650);
      terminal.write("\t");
      await Bun.sleep(350);
      if (!shows("⟦photo.png⟧")) terminal.write("\t");
      await chipFrame("reference");
      // Enter the live badge with Pi's real fake/hardware cursor. The old
      // painter exposed part of the private cursor control as visible text.
      terminal.write("\x1b[D\x1b[D\x1b[D\x1b[D");
      await wait(async () => {
        try {
          visual = JSON.parse(await readFile(appearance, "utf8"));
        } catch {
          return false;
        }
        const rows = visual.rows.map(stripVTControlCharacters);
        return (
          !visual.rows.some((row) => row.includes(visual.reference)) &&
          rows.some((row) => row.includes("⟦photo.png⟧")) &&
          !rows.some((row) => row.includes("_pi:"))
        );
      });
      terminal.write("\x05");
      terminal.write("\x15"); // Native delete-to-start; the reference is never sent.
      await wait(() => shows("Ask anything"));
      terminal.write(
        "\x1b[200~# Heading fixture\n### Nested heading\nUse **emphasis** and `inline` with\x1b[201~",
      );
      await wait(async () => {
        try {
          visual = JSON.parse(await readFile(appearance, "utf8"));
        } catch {
          return false;
        }
        return (
          visual.rows.some((row) => row.includes(visual.heading)) &&
          visual.rows.some((row) => row.includes(visual.inline))
        );
      });
      terminal.write(" ");
      terminal.write(
        "\x1b[200~" +
          Array.from(
            { length: 11 },
            (_, i) => "Inline witness " + (i + 1),
          ).join("\n") +
          "\x1b[201~",
      );
      await wait(async () => {
        try {
          visual = JSON.parse(await readFile(appearance, "utf8"));
        } catch {
          return false;
        }
        return (
          visual.rows.some((row) => row.includes("Inline witness 11")) &&
          !visual.rows.some((row) => row.includes("[paste #"))
        );
      });
      terminal.write(" ");
      terminal.write("\x16");
      await wait(async () => {
        try {
          visual = JSON.parse(await readFile(appearance, "utf8"));
        } catch {
          return false;
        }
        return visual.rows.some((row) => row.includes(visual.paste));
      });
      terminal.write("\x1b[D");
      await wait(async () => {
        try {
          visual = JSON.parse(await readFile(appearance, "utf8"));
        } catch {
          return false;
        }
        return visual.rows.some((row) => {
          const index = row.indexOf(visual.paste);
          return index >= 0 && row.slice(0, index).endsWith("\x1b[7m \x1b[27m");
        });
      });
      terminal.write("\x1b[C");
      terminal.write(" ");
      for (const char of "$notes.md#L1-L1") {
        terminal.write(char);
        await Bun.sleep(30);
      }
      terminal.write("\t");
      await wait(() => shows("⟦Text"));
      for (const char of "$photo.png") {
        terminal.write(char);
        await Bun.sleep(30);
      }
      await Bun.sleep(650);
      terminal.write("\t");
      await Bun.sleep(350);
      if (!shows("⟦photo.png⟧")) terminal.write("\t");
      await wait(() => shows("⟦photo.png⟧"));
      await chipFrame("attach");
      terminal.write("\r");
      await wait(() => shows("Acknowledged 1"), 24_000);
      assert.equal(requests.length, 1);
      const sent = JSON.stringify(requests[0]);
      assert.ok(
        sent.includes("Inline witness 1\\nInline witness 2") &&
          sent.includes("Inline witness 11"),
        "terminal paste preserves its lines",
      );
      assert.ok(
        sent.includes("Paste witness 1\\nPaste witness 2") &&
          sent.includes("Paste witness 11") &&
          !sent.includes("[paste #"),
        "the native summary expands back to the original text",
      );
      assert.ok(
        sent.includes("# Heading fixture") &&
          sent.includes("### Nested heading") &&
          sent.includes("**emphasis**") &&
          sent.includes("`inline`"),
        "draft styling never rewrites the provider text",
      );
      await wait(async () => {
        try {
          visual = JSON.parse(await readFile(appearance, "utf8"));
        } catch {
          return false;
        }
        const rows = visual.rows.map(stripVTControlCharacters);
        const heading = rows.findIndex((row) =>
          row.includes("Heading fixture"),
        );
        const underline = new RegExp(
          String.raw`${ESC}\[(?:[0-9]+;)*4(?:;[0-9]+)*m`,
          "u",
        );
        return (
          heading >= 0 &&
          !rows[heading]!.includes("# Heading fixture") &&
          !underline.test(visual.rows[heading]!) &&
          rows.some(
            (row) => row.includes("Nested heading") && !row.includes("###"),
          ) &&
          visual.rows.some(
            (row) =>
              stripVTControlCharacters(row).includes("Acknowledged 1") &&
              underline.test(row),
          ) &&
          rows.some((row) => row.includes("⟦$ notes.md⟧")) &&
          rows.some((row) => row.includes("⟦$ photo.png⟧")) &&
          !rows.some((row) => row.includes("Temporary copies for this session"))
        );
      });
      assert.ok(
        sent.includes(note),
        "approved attachment text reached the provider",
      );
      assert.ok(
        !sent.includes(notSelected),
        "unselected line was not disclosed",
      );
      assert.ok(
        sent.includes("data:image/png;base64,"),
        "image reached the provider as media, not as a path",
      );
      assert.ok(
        !sent.includes("Harmony attachment transport"),
        "the guard marker is not sent",
      );
      assert.ok(
        temporaryPath(requests[0], ".png") &&
          temporaryPath(requests[0], ".txt"),
        "the first prompt supplies session-private paths to the image and text copies",
      );
      await Bun.sleep(150);
      terminal.write("Now answer without the sources. Compare @reference.md");
      terminal.write("\t");
      await wait(() => shows("⟦Ref"));
      terminal.write("Estimate $20.\r");
      await wait(() => shows("Acknowledged 2") && shows("⟦@ reference.md⟧"));
      const replay = JSON.stringify(requests[1]);
      assert.ok(
        !replay.includes(note) && !replay.includes("data:image/png;base64,"),
        "attachments are not replayed",
      );
      assert.ok(
        replay.includes("reference.md") &&
          replay.includes("$20") &&
          !replay.includes(referenceText),
        "@ sends only the path and a currency amount stays ordinary prose",
      );
      screen = "";
      await Bun.sleep(150);
      terminal.write("\x1b[200~" + join(cwd, "photo.png") + "\x1b[201~");
      await wait(() => shows("⟦photo.png⟧"));
      terminal.write("\r");
      await wait(() => shows("Acknowledged 3"));
      assert.ok(
        JSON.stringify(requests[2]).includes("data:image/png;base64,"),
        "a pasted local image path stages actual image media",
      );
      screen = "";
      await Bun.sleep(150);
      terminal.write("Read $" + externalPath);
      await Bun.sleep(150);
      terminal.write("\t");
      await wait(() => shows("⟦Text"));
      terminal.write("\r");
      await wait(
        () =>
          shows("Read this file outside the project?") &&
          shows("Read this file once"),
      );
      assert.equal(
        requests.length,
        3,
        "external content never reaches the model before the review",
      );
      terminal.write("\x1b");
      await wait(() => shows("No attachments were sent"));
      assert.equal(
        requests.length,
        3,
        "cancelling must not silently send a prompt without its attachment",
      );
      screen = "";
      terminal.write("\r");
      await wait(() => shows("Read this file once"));
      terminal.write("\x1b[B");
      await wait(() => shows("› Read this file once"));
      terminal.write("\r");
      await wait(() => shows("Acknowledged 4"));
      assert.ok(JSON.stringify(requests[3]).includes(externalText));
      screen = "";
      await writeFile(clipboardMime, "image/png\n");
      await Bun.sleep(150);
      terminal.write("\x16");
      await wait(() => shows("Clipboard image.png"));
      terminal.write("\r");
      await wait(() => shows("Send image once"));
      assert.equal(requests.length, 4);
      terminal.write("\x1b[B");
      await wait(() => shows("› Send image once"));
      terminal.write("\r");
      await wait(() => shows("Acknowledged 5"));
      assert.ok(JSON.stringify(requests[4]).includes("data:image/png;base64,"));
      assert.ok(!JSON.stringify(requests[4]).includes(externalText));
      screen = "";
      await Bun.sleep(150);
      terminal.write("\x1b[200~" + externalRaster + "\x1b[201~");
      await wait(() => shows("⟦outside-image.png⟧") && shows("1 attach once"));
      terminal.write("\r");
      await wait(
        () =>
          shows("Attach this image outside the project?") &&
          shows("Attach this image once"),
      );
      assert.equal(
        requests.length,
        5,
        "pasting a path does not disclose bytes before its exact review",
      );
      terminal.write("\x1b[B");
      await wait(() => shows("› Attach this image once"));
      terminal.write("\r");
      await wait(() => shows("Acknowledged 6"));
      assert.ok(JSON.stringify(requests[5]).includes("data:image/png;base64,"));
      assert.ok(
        !JSON.stringify(requests[5]).includes(externalRaster),
        "the private copy, not the original path, is projected",
      );
      assert.ok(temporaryPath(requests[5], ".png"));
      await Bun.sleep(150);
      terminal.write("CONSULT_TEMP_IMAGE\r");
      await wait(() => shows("Acknowledged 8"));
      assert.ok(
        !JSON.stringify(requests[6]).includes("data:image/png;base64,"),
        "the original attachment is not automatically replayed",
      );
      assert.ok(
        JSON.stringify(requests[7]).includes("data:image/png;base64,"),
        "harmony_view explicitly retrieves the private copy on a later turn",
      );
      await Bun.sleep(150);
      terminal.write("CONSULT_TEMP_TEXT\r");
      await wait(() => shows("Acknowledged 10"));
      assert.ok(
        JSON.stringify(requests[9]).includes(note),
        "harmony_read explicitly retrieves the bounded text copy on a later turn",
      );
      if (titleRequests.length) {
        const naming = JSON.stringify(titleRequests);
        assert.ok(
          !naming.includes(note) &&
            !naming.includes(externalText) &&
            !naming.includes("data:image/") &&
            !naming.includes("/tmp/harmony/operator-attachments/"),
          "the title provider never receives file contents or paths",
        );
      }
      const journals = (await readdir(sessions)).filter((file) =>
        file.endsWith(".jsonl"),
      );
      assert.equal(journals.length, 1);
      const journal = await readFile(join(sessions, journals[0]!), "utf8");
      assert.ok(
        journal.includes("Harmony attachment:") &&
          journal.includes("/tmp/harmony/operator-attachments/") &&
          !journal.includes(note) &&
          !journal.includes("data:image/png") &&
          !journal.includes(png) &&
          !journal.includes(externalText) &&
          !/[\u{E0100}-\u{E010F}]/u.test(journal),
        "only attachment labels persist; display identities never enter the journal",
      );
    } finally {
      if (child?.exitCode === null) {
        child.kill("SIGTERM");
        await Promise.race([child.exited, Bun.sleep(750)]);
        if (child.exitCode === null) child.kill();
      }
      await child?.exited;
      server.stop(true);
      await rm(home, { recursive: true, force: true });
    }
  },
  90_000,
);
