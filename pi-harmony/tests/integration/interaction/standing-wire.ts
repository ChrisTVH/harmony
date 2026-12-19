import assert from "node:assert/strict";
import { test } from "bun:test";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { checked } from "../../fixtures/pi.ts";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { grantStore } from "../../../src/permissions/store.ts";
import { harmonyBin, piCli } from "../../fixtures/paths.ts";

const ProviderRequest = Type.Object({
  model: Type.String(),
  messages: Type.Array(Type.Unknown()),
});
const Event = Type.Object({
  type: Type.String(),
  id: Type.Optional(Type.String()),
  success: Type.Optional(Type.Boolean()),
  result: Type.Optional(Type.Unknown()),
  method: Type.Optional(Type.String()),
  options: Type.Optional(Type.Array(Type.String())),
});

test.skipIf(!piCli)(
  "Pi remembers exact reviewed scopes across launches and revocation restores the prompt",
  async () => {
    const cli = piCli;
    assert.ok(cli);
    const home = await mkdtemp(join(tmpdir(), "harmony-standing-wire-"));
    // Keep explicit reviews while enabling only the three grants under test.
    const settings = join(home, ".pi", "harmony");
    await mkdir(settings, { recursive: true });
    await writeFile(
      join(settings, "preferences.toml"),
      [
        "version = 1",
        "[approvals]",
        'mode = "strict"',
        "[approvals.low_risk]",
        "remember_text_reads = true",
        "remember_directory_listings = true",
        "remember_questions = true",
      ].join("\n"),
    );
    const root = join(home, "workspace");
    await mkdir(root);
    await mkdir(join(root, "pages"));
    await writeFile(join(root, "pages", "only-entry"), "not returned");
    await writeFile(join(root, "note.txt"), "approved line\n");
    const operations = [
      {
        name: "harmony_read",
        arguments: { path: "note.txt", limit: 1 },
        result: "approved line",
      },
      {
        name: "harmony_ls",
        arguments: { path: "pages", limit: 1 },
        result: "only-entry",
      },
      {
        name: "harmony_ask_question",
        arguments: { question: "Choose a color.", options: ["Blue", "Red"] },
        result: "Blue",
      },
    ];
    let index = 0;
    let failure: unknown;
    const [first] = operations;
    assert.ok(first);
    let activeOperation = first;
    let expectDeny = false;
    let observedDenial = false;
    const server = createServer(async (req, res) => {
      try {
        const body = checked(
          ProviderRequest,
          JSON.parse(
            Buffer.concat(await Array.fromAsync(req)).toString("utf8"),
          ),
        );
        const frame = (delta: object, reason: string | null) =>
          `data: ${JSON.stringify({
            id: "fixture",
            object: "chat.completion.chunk",
            created: 1,
            model: body.model,
            choices: [{ index: 0, delta, finish_reason: reason }],
          })}\n\n`;
        const op = activeOperation;
        const call = {
          index: 0,
          id: "standing-call",
          type: "function",
          function: { name: op.name, arguments: JSON.stringify(op.arguments) },
        };
        const count = index++;
        if (count === 1 || (expectDeny && count > 1)) {
          const result = JSON.stringify(body.messages.at(-1));
          assert.ok(result);
          if (expectDeny) {
            assert.ok(!result.includes(op.result));
            assert.match(
              result,
              /not found|outside the active Harmony primary profile|denied by the local policy/,
            );
            observedDenial = true;
          } else assert.ok(result.includes(op.result));
        }
        assert.ok(count < (expectDeny ? 5 : 2));
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.end(
          (count === 0
            ? frame({ role: "assistant", tool_calls: [call] }, null) +
              frame({}, "tool_calls")
            : frame({ role: "assistant", content: "Verified" }, null) +
              frame({}, "stop")) + "data: [DONE]\n\n",
        );
      } catch (error) {
        failure = error;
        res.writeHead(500).end();
      }
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const { port } = address;
    const fixture = fileURLToPath(
      new URL("./delivery-wire-pi.ts", import.meta.url),
    );
    const rules = [
      { action: "read", resource: "note.txt", effect: "ask" },
      { action: "read", resource: "pages*", effect: "allow" },
      { action: "discover", resource: "pages", effect: "ask" },
      { action: "discover", resource: "pages/*", effect: "allow" },
      { action: "question", resource: "operator", effect: "ask" },
    ];
    async function launch(
      expectApproval: boolean,
      save = false,
      operator: false | "list" | "revoke" = false,
      noSave = false,
      provider = "harmony-one",
      deny = false,
    ) {
      if (!cli) throw new Error("Pi CLI is required for this fixture.");
      index = 0;
      expectDeny = deny;
      observedDenial = false;
      const child = spawn(
        process.execPath,
        [
          cli,
          "--mode",
          "rpc",
          "--no-extensions",
          "--no-builtin-tools",
          "--no-mcp",
          "--no-skills",
          "--no-context-files",
          "--no-prompt-templates",
          "--no-session",
          "-e",
          fixture,
          "--provider",
          provider,
          "--model",
          "vision",
        ],
        {
          cwd: root,
          stdio: ["pipe", "pipe", "inherit"],
          env: {
            HOME: home,
            PATH: process.env.PATH,
            TERM: "dumb",
            PI_OFFLINE: "1",
            HARMONY_BIN: harmonyBin,
            HARMONY_FIXTURE_ORIGIN: `http://127.0.0.1:${port}`,
            HARMONY_FIXTURE_QUESTIONS: "1",
            HARMONY_FIXTURE_STANDING_PREFERENCES: "1",
            HARMONY_ORCHESTRATION_ENABLED: "1",
            HARMONY_PERMISSION_RULES: JSON.stringify({
              profile: "primary",
              profiles: { primary: rules },
              ...(deny
                ? {
                    hard_deny: [{ action: "*", resource: "*", effect: "deny" }],
                  }
                : {}),
              ...(noSave
                ? {
                    no_save: ["question", "read", "discover"].map((action) => ({
                      action,
                      resource: "*",
                      effect: "deny",
                    })),
                  }
                : {}),
            }),
          },
        },
      );
      const closed = once(child, "close");
      const timer = setTimeout(() => child.kill("SIGKILL"), 15_000);
      const lines = createInterface({ input: child.stdout });
      const send = (event: object) =>
        child.stdin.write(JSON.stringify(event) + "\n");
      let approvals = 0;
      let done = false;
      try {
        send({
          type: "prompt",
          id: "operator",
          message: operator
            ? `/harmony permissions ${operator}`
            : "Run the fixture.",
        });
        for await (const line of lines) {
          let raw: unknown;
          try {
            raw = JSON.parse(line);
          } catch {
            continue;
          }
          if (!Value.Check(Event, raw)) continue;
          const event = raw;
          if (
            (operator &&
              event.type === "response" &&
              event.id === "operator") ||
            (!operator && event.type === "agent_settled")
          ) {
            if (operator) assert.ok(event.success);
            done = true;
            break;
          }
          if (
            event.type !== "extension_ui_request" ||
            !event.id ||
            (event.method !== "select" && event.method !== "confirm")
          )
            continue;
          assert.ok(!deny, "A hard deny must not offer a review");
          const options = event.options ?? [];
          const reply = (value: object) =>
            send({ type: "extension_ui_response", id: event.id, ...value });
          if (event.method === "confirm") {
            assert.ok(noSave);
            approvals++;
            reply({ confirmed: true });
          } else if (options.includes("Next page"))
            reply({ value: "Next page" });
          else if (operator) {
            const value =
              operator === "list"
                ? options.find((x) => x === "Done")
                : options.includes("Revoke")
                  ? "Revoke"
                  : options.find((x) => /^\d+\. read\.text/u.test(x));
            assert.ok(value);
            reply({ value });
          } else if (options.includes("Blue")) reply({ value: "Blue" });
          else {
            approvals++;
            const value = save
              ? "Always allow this exact scope"
              : options.find((x) => x.endsWith("once"));
            assert.ok(value && options.includes(value));
            if (noSave)
              assert.ok(!options.includes("Always allow this exact scope"));
            reply({ value });
          }
        }
        if (failure) throw failure;
        assert.ok(done);
        assert.equal(approvals, Number(expectApproval));
        if (deny) {
          assert.ok(index >= 2);
          assert.ok(
            observedDenial,
            "Expected the model to receive a denial without previously approved content",
          );
        } else assert.equal(index, operator ? 0 : 2);
      } finally {
        clearTimeout(timer);
        lines.close();
        child.stdin.end();
        const stop = setTimeout(() => child.kill("SIGKILL"), 1000);
        await closed;
        clearTimeout(stop);
      }
    }
    try {
      for (const operation of operations) {
        activeOperation = operation;
        await launch(true, true);
        await launch(false);
        await launch(false, false, false, false, "harmony-one", true);
        await launch(true, false, false, true);
      }
      assert.equal(grantStore(home).list().length, 3);
      activeOperation = first;
      await launch(true, false, false, false, "harmony-two");
      await launch(false, false, "list");
      assert.equal(grantStore(home).list().length, 3);
      await launch(false, false, "revoke");
      assert.equal(grantStore(home).list().length, 2);
      await launch(true);
    } finally {
      server.close();
      server.closeAllConnections();
      await rm(home, { recursive: true, force: true });
    }
  },
  120_000,
);
