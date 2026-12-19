import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { test } from "bun:test";
import { Type } from "typebox";
import { checked } from "../../fixtures/pi.ts";
import { harmonyBin, piCli } from "../../fixtures/paths.ts";
import { parseRpcEvent } from "../../fixtures/rpc.ts";
import { decodeResponse, encodeRequest } from "../../../src/transport/frame.ts";
import { readChildJournal } from "../../../src/sessions/children/journal.ts";

const Request = Type.Object({
  model: Type.String(),
  messages: Type.Array(Type.Unknown()),
  reasoning_effort: Type.Optional(Type.String()),
});
const Content = Type.Object({ content: Type.String() });
const Ready = Type.Object({
  status: Type.Literal("ready"),
  job_id: Type.String(),
  session_id: Type.String(),
});

async function reuseSavedSecondary(
  scoped?: "read" | "knowledge" | "visual",
): Promise<void> {
  assert.ok(piCli);
  const sandbox = await mkdtemp(join(tmpdir(), "harmony-reusable-secondary-"));
  const home = join(sandbox, "home");
  const agents = join(home, ".pi", "harmony", "agents");
  const sessions = join(home, ".pi", "harmony", "sessions");
  const cwd = join(sandbox, "project");
  const secret = "DEDICATED-FIXTURE-TOKEN";
  const evidence = "SYNTHETIC-SCOPED-CONTENT";
  const report = "PRIOR-WORKER-REPORT" + (scoped ? " " + evidence : "");
  const definition =
    "---\nrole: secondary\nname: Worker\ndescription: Test secondary.\n" +
    'deny: [{"action":"patch.syntax","resource":"patch"}]\n' +
    "---\nSummarize.";
  let revision = "";
  const policy = JSON.stringify({
    profile: "primary",
    profiles: {
      primary: [
        { action: "delegate", resource: "*", effect: "ask" },
        { action: "read", resource: "note.txt", effect: "allow" },
        { action: "patch.syntax", resource: "patch", effect: "allow" },
        { action: "knowledge.read", resource: "note:fixture", effect: "allow" },
        {
          action: "knowledge.write",
          resource: "note:fixture",
          effect: "allow",
        },
      ],
    },
  });
  const task = "FIRST-SAVED-TASK";
  const followUp = "Follow-up";
  const third = "Third child prompt";
  const failedPrompt = "Unsettled prompt with unknown outcome";
  const replacement = "A different approved prompt";
  const lease = "writer.0123456789";
  const leaseDir = join(sessions, ".retention-writers");
  let cutWorker: (() => void) | undefined;
  const assignment = (text: string) => ({
    prompt: text,
    ...(scoped === "knowledge" &&
    (text === task || mode === "scoped-stale" || mode === "scoped-write")
      ? {
          knowledge: {
            read: ["note:fixture"],
            revisions: [
              {
                resource: "note:fixture",
                revision: mode === "scoped-stale" ? "0".repeat(32) : revision,
              },
            ],
            ...(mode === "scoped-write" ? { write: ["note:fixture"] } : {}),
          },
        }
      : {}),
  });
  let phase = 0;
  let mode:
    | "scoped-stale"
    | "scoped-write"
    | "scoped-revoked"
    | "create"
    | "reuse"
    | "reuse-again"
    | "worker-error"
    | "retry-interrupted"
    | "repeat-with-recovery"
    | "recover"
    | "inspect"
    | "tampered-journal"
    | "wrong-agent"
    | "foreign"
    | "wrong-destination"
    | "rotated-token"
    | "cancel-before-wait" = "create";
  let id = "";
  let calls = 0;
  let approvals = 0;
  let visibleRounds = 3;
  let scratchTurn = 0;
  let reviews = 0;
  const scratchPath = "/tmp/harmony/worker.txt";
  const scratchMarker = "PRIVATE-SCRATCH-FIXTURE-BYTES";
  let sawReview = false;
  let failure: unknown;
  const provider = createServer(async (req, res) => {
    try {
      const raw = Buffer.concat(await Array.fromAsync(req)).toString("utf8");
      assert.notEqual(
        mode,
        "inspect",
        "The operator picker must not call a model.",
      );
      const body = checked(Request, JSON.parse(raw));
      assert.doesNotMatch(raw, /DEDICATED-FIXTURE-TOKEN/u);
      if (req.url === "/worker/chat/completions") {
        assert.equal(req.headers.authorization, "Bearer " + secret);
        assert.equal(
          body.reasoning_effort,
          "max",
          "Saved assignment must retain the original high thinking level.",
        );
        if (mode === "worker-error") {
          assert.equal(calls++, approvals - 1);
          assert.ok(cutWorker);
          cutWorker();
          return void res.destroy();
        }
        if (scoped === "visual") {
          assert.ok(mode === "create" || mode === "reuse");
          assert.equal(calls++, approvals - 1);
          assert.deepEqual(body.messages.slice(1), [
            { role: "user", content: mode === "create" ? task : followUp },
          ]);
          assert.doesNotMatch(
            raw,
            /image_url|input_image|data:image|harmony_view|pilot\.png|SYNTHETIC-SCOPED-CONTENT/u,
          );
          const content =
            mode === "create" ? report : "FOLLOWUP-WITHOUT-EVIDENCE";
          res.writeHead(200, { "Content-Type": "application/json" }).end(
            JSON.stringify({
              model: body.model,
              choices: [
                {
                  finish_reason: "stop",
                  message: { role: "assistant", content },
                },
              ],
            }),
          );
          return;
        }
        if (scoped) {
          const requested =
            scoped === "read" ? "harmony_read" : "read_project_knowledge";
          const available = (JSON.parse(raw).tools ?? []).map(
            (tool: { function: { name: string } }) => tool.function.name,
          );
          let choice: object;
          if (scratchTurn++ === 0) {
            calls++;
            assert.doesNotMatch(
              raw,
              /PRIOR-WORKER-REPORT|SYNTHETIC-SCOPED-CONTENT|PARENT-ONLY-FIXTURE/u,
            );
            assert.deepEqual(body.messages.slice(1), [
              { role: "user", content: mode === "create" ? task : followUp },
            ]);
            assert.ok(mode === "create" || mode === "reuse");
            if (mode === "create") {
              assert.ok(available.includes(requested));
              assert.ok(!available.includes("write_project_knowledge"));
              choice = {
                finish_reason: "tool_calls",
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    {
                      id: "scoped-receipt",
                      type: "function",
                      function: {
                        name: requested,
                        arguments: JSON.stringify(
                          scoped === "read"
                            ? { path: "note.txt" }
                            : { resource: "note:fixture" },
                        ),
                      },
                    },
                  ],
                },
              };
            } else
              choice = {
                finish_reason: "stop",
                message: {
                  role: "assistant",
                  content: "FOLLOWUP-WITHOUT-EVIDENCE",
                },
              };
          } else {
            assert.equal(mode, "create");
            assert.match(
              checked(Content, body.messages.at(-1)).content,
              new RegExp(evidence),
            );
            choice = {
              finish_reason: "stop",
              message: { role: "assistant", content: report },
            };
          }
          res
            .writeHead(200, { "Content-Type": "application/json" })
            .end(JSON.stringify({ model: body.model, choices: [choice] }));
          return;
        }
        if (scratchTurn === 0) {
          assert.equal(calls++, approvals - 1);
          assert.doesNotMatch(raw, /PRIVATE-SCRATCH-FIXTURE-BYTES/u);
          assert.equal(
            body.model,
            "primary",
            "The child must retain the original model after a parent switch.",
          );
          assert.doesNotMatch(
            raw,
            /untrusted_previous_assignment|ORIGINAL-SNAPSHOT-BYTES|CHANGED-SNAPSHOT-BYTES|PARENT-ONLY-FIXTURE/u,
          );
          const prior =
            mode === "create"
              ? []
              : [
                  { role: "user", content: task },
                  { role: "assistant", content: report },
                  ...(mode === "reuse-again" || mode === "recover"
                    ? [
                        { role: "user", content: followUp },
                        { role: "assistant", content: report },
                      ]
                    : []),
                  ...(mode === "recover"
                    ? [
                        { role: "user", content: third },
                        { role: "assistant", content: report },
                      ]
                    : []),
                ];
          assert.deepEqual(body.messages.slice(1), [
            ...prior,
            {
              role: "user",
              content:
                mode === "create"
                  ? task
                  : mode === "reuse-again"
                    ? third
                    : mode === "recover"
                      ? replacement
                      : followUp,
            },
          ]);
          if (mode === "create")
            assert.doesNotMatch(raw, /untrusted_previous_assignment/u);
          else {
            assert.ok(
              mode === "reuse" || mode === "reuse-again" || mode === "recover",
            );
            assert.ok(sawReview);
            assert.ok(raw.includes(task) && raw.includes(report));
          }
        }
        const tools = JSON.parse(raw).tools as
          { function: { name: string } }[] | undefined;
        assert.ok(
          tools?.some((tool) => tool.function.name === "scratch_files"),
        );
        assert.deepEqual(
          tools?.map((tool) => tool.function.name),
          ["scratch_files"],
        );
        const call = (args: object) => ({
          finish_reason: "tool_calls",
          message: {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: "scratch-" + scratchTurn,
                type: "function",
                function: {
                  name: "scratch_files",
                  arguments: JSON.stringify(args),
                },
              },
            ],
          },
        });
        let choice: object;
        const prior =
          scratchTurn === 0
            ? undefined
            : JSON.parse(checked(Content, body.messages.at(-1)).content);
        if (mode === "create" && scratchTurn === 0) {
          choice = call({
            action: "write",
            path: scratchPath,
            text: scratchMarker,
          });
        } else if (mode === "create" && scratchTurn === 1) {
          assert.equal(prior.written, scratchPath);
          choice = call({ action: "read", path: scratchPath });
        } else if (
          (mode === "reuse" || mode === "reuse-again" || mode === "recover") &&
          scratchTurn === 0
        ) {
          choice = call({ action: "read", path: scratchPath });
        } else {
          if (mode === "create") assert.equal(prior.text, scratchMarker);
          else {
            assert.equal(prior.status, "scratch_error");
            assert.doesNotMatch(raw, /PRIVATE-SCRATCH-FIXTURE-BYTES/u);
          }
          choice = {
            finish_reason: "stop",
            message: { role: "assistant", content: report },
          };
        }
        scratchTurn++;
        res
          .writeHead(200, { "Content-Type": "application/json" })
          .end(JSON.stringify({ model: body.model, choices: [choice] }));
        return;
      }
      assert.equal(req.url, "/primary/chat/completions");
      assert.equal(body.reasoning_effort, mode === "create" ? "max" : "low");
      if (mode === "reuse-again") assert.equal(body.model, "alternate");
      assert.doesNotMatch(raw, /PRIVATE-SCRATCH-FIXTURE-BYTES/u);
      const previous =
        phase > 0 ? checked(Content, body.messages.at(-1)).content : "";
      let next: object | undefined;
      if (phase === 0) {
        assert.doesNotMatch(raw, /PRIOR-WORKER-REPORT/u);
        next =
          mode === "create"
            ? { action: "start", agent: "worker", ...assignment(task) }
            : {
                action: "start",
                agent: mode === "wrong-agent" ? "other" : "worker",
                ...assignment(
                  mode === "reuse-again"
                    ? third
                    : mode === "recover"
                      ? replacement
                      : mode === "worker-error" ||
                          mode === "repeat-with-recovery"
                        ? failedPrompt
                        : followUp,
                ),
                session_id: id,
                ...(mode === "recover" || mode === "repeat-with-recovery"
                  ? { recover_interrupted: true }
                  : {}),
                ...(mode === "reuse" ? { session_title: "Updated title" } : {}),
              };
      } else if (
        phase === 1 &&
        (mode === "create" ||
          mode === "reuse" ||
          mode === "reuse-again" ||
          mode === "recover" ||
          mode === "worker-error" ||
          mode === "cancel-before-wait")
      ) {
        const ready = checked(Ready, JSON.parse(previous));
        if (id) assert.equal(ready.session_id, id);
        id = ready.session_id;
        next = {
          action: mode === "cancel-before-wait" ? "cancel" : "wait",
          job_id: ready.job_id,
        };
      } else {
        assert.match(
          previous,
          scoped && mode === "reuse"
            ? /FOLLOWUP-WITHOUT-EVIDENCE/u
            : mode === "create" ||
                mode === "reuse" ||
                mode === "reuse-again" ||
                mode === "recover"
              ? /PRIOR-WORKER-REPORT/u
              : mode === "cancel-before-wait"
                ? /cancelled/u
                : /operation refused/u,
        );
      }
      phase++;
      const frame = (delta: object, finish_reason: string | null): string =>
        "data: " +
        JSON.stringify({
          id: "fixture",
          object: "chat.completion.chunk",
          model: body.model,
          created: 1,
          choices: [{ index: 0, delta, finish_reason }],
        }) +
        "\n\n";
      res.writeHead(200, { "Content-Type": "text/event-stream" }).end(
        (next
          ? frame(
              {
                role: "assistant",
                tool_calls: [
                  {
                    index: 0,
                    id: "call-" + mode + "-" + phase,
                    type: "function",
                    function: {
                      name: "harmony_delegate",
                      arguments: JSON.stringify(next),
                    },
                  },
                ],
              },
              null,
            ) + frame({}, "tool_calls")
          : frame({ role: "assistant", content: "Done." }, null) +
            frame({}, "stop")) + "data: [DONE]\n\n",
      );
    } catch (error) {
      failure ??= error;
      res.writeHead(400).end();
    }
  });
  try {
    await Promise.all([
      mkdir(agents, { recursive: true }),
      mkdir(sessions, { mode: 0o700, recursive: true }),
      mkdir(cwd),
    ]);
    await mkdir(leaseDir, { mode: 0o700 });
    await Promise.all(
      ["gate", lease].map((name) =>
        writeFile(join(leaseDir, name), "", { mode: 0o600 }),
      ),
    );
    await writeFile(
      join(cwd, "note.txt"),
      scoped ? evidence : "ORIGINAL-SNAPSHOT-BYTES",
    );
    for (const agent of ["worker", "other"])
      await writeFile(join(agents, agent + ".md"), definition);
    if (scoped === "knowledge") {
      const env: NodeJS.ProcessEnv = {
        HOME: home,
        PATH: process.env.PATH,
        HARMONY_READ_ROOT: cwd,
        HARMONY_PERMISSION_RULES: policy,
        HARMONY_PROJECT_KNOWLEDGE: "1",
        HARMONY_ORCHESTRATION_ENABLED: "1",
      };
      const backend = async (args: string[], input: string) => {
        const call = Bun.spawn([harmonyBin, ...args], {
          cwd,
          env,
          stdin: new Blob([input]),
          stdout: "pipe",
        });
        const [code, reply] = await Promise.all([
          call.exited,
          new Response(call.stdout).text(),
        ]);
        assert.equal(code, 0);
        return reply.trim();
      };
      const scope = decodeResponse(
        Buffer.from(
          await backend(
            [],
            encodeRequest(
              "test",
              "permissions.delegation_scope",
              undefined,
              true,
              "Knowledge",
            ),
          ),
        ),
        "test",
      );
      assert.equal(scope.status, "ok");
      env.HARMONY_KNOWLEDGE_SCOPE = JSON.stringify(scope.result);
      const reply = JSON.parse(
        await backend(
          ["--operator-knowledge"],
          JSON.stringify({
            tool: "notepad",
            params: {
              action: "create",
              id: "fixture",
              draft: { title: "Synthetic note", body: evidence },
            },
          }),
        ),
      );
      assert.match(
        reply.ok?.revision ?? "",
        /^[a-f0-9]{32}$/u,
        JSON.stringify(reply),
      );
      revision = reply.ok.revision;
    }
    await new Promise<void>((done) => provider.listen(0, "127.0.0.1", done));
    const address = provider.address();
    assert.ok(address && typeof address === "object");
    const origin = "http://127.0.0.1:" + address.port;
    async function launch(
      selected: typeof mode,
      primary?: string,
    ): Promise<void> {
      assert.ok(piCli);
      mode = selected;
      phase = 0;
      scratchTurn = 0;
      const child = spawn(
        "/bin/sh",
        [
          "-c",
          'exec 9< "$HARMONY_FIXTURE_LEASE_FILE"; /usr/bin/flock -n -x 9 || exit 1; exec "$@"',
          "lease-fixture",
          process.execPath,
          piCli,
          "--mode",
          "rpc",
          "--no-extensions",
          "--no-builtin-tools",
          "--no-skills",
          "--no-context-files",
          "--no-prompt-templates",
          "--session-dir",
          sessions,
          ...(primary ? ["--session", primary] : []),
          "-e",
          fileURLToPath(new URL("./wire-pi.ts", import.meta.url)),
          "--provider",
          "primary-fixture",
          "--model",
          "primary",
          "--thinking",
          selected === "create" ? "high" : "low",
        ],
        {
          cwd,
          stdio: ["pipe", "pipe", "inherit"],
          env: {
            HOME: home,
            HARMONY_RETENTION_LEASE: lease,
            HARMONY_FIXTURE_LEASE_FILE: join(leaseDir, lease),
            ...(selected === "recover"
              ? { HARMONY_FIXTURE_CUT_REPORT: "1" }
              : {}),
            HARMONY_FIXTURE_SCRATCH_ROOT: join(home, "scratch"),
            PATH: process.env.PATH,
            TERM: "dumb",
            PI_OFFLINE: "1",
            HARMONY_BIN: harmonyBin,
            HARMONY_READ_ROOT: cwd,
            HARMONY_PRIMARY_FIXTURE_ORIGIN: origin + "/primary",
            HARMONY_FIXTURE_SAVED_EFFORT: "1",
            HARMONY_FIXTURE_SWITCH_RECIPIENT: "1",
            HARMONY_FIXTURE_CHILD_BROWSER: "1",
            HARMONY_SECONDARY_ENABLED: "1",
            HARMONY_SECONDARY_MODEL:
              selected === "wrong-destination" ? "different" : "secondary",
            HARMONY_SECONDARY_ENDPOINT:
              origin +
              (selected === "wrong-destination"
                ? "/wrong-worker/chat/completions"
                : "/worker/chat/completions"),
            HARMONY_SECONDARY_TOKEN:
              selected === "rotated-token" ? "ROTATED-FIXTURE-TOKEN" : secret,
            HARMONY_SECONDARY_PROFILES: JSON.stringify(
              ["worker", "other"].map((id) => ({
                id,
                files: ["note.txt"],
                question: true,
                ...(scoped === "read" ? { live_read: true } : {}),
                ...(scoped === "knowledge" ? { saved_knowledge: true } : {}),
                ...(scoped === "visual" ? { visual_path: "pilot.png" } : {}),
              })),
            ),
            ...(scoped === "knowledge"
              ? {
                  HARMONY_PROJECT_KNOWLEDGE: "1",
                  HARMONY_ORCHESTRATION_ENABLED: "1",
                }
              : {}),
            HARMONY_PERMISSION_RULES: policy,
          },
        },
      );
      const closed = once(child, "close");
      let cut = false;
      cutWorker = () => {
        cut = true;
        child.kill("SIGKILL");
      };
      const watchdog = setTimeout(
        () => child.kill("SIGKILL"),
        scoped === "read" ? 110_000 : 55_000,
      );
      const lines = createInterface({ input: child.stdout });
      const send = (data: object): boolean =>
        child.stdin.write(JSON.stringify(data) + "\n");
      const before = calls;
      let settled = false;
      let inspected = 0;
      let primaryBeforeBrowse: string | undefined;
      let parentId: string | undefined;
      try {
        send({ type: "get_state", id: "opened" });
        for await (const line of lines) {
          const event = parseRpcEvent(line);
          if (event?.type === "response" && event.id === "opened") {
            assert.equal(
              calls,
              before,
              "Reopening must not dispatch a worker call.",
            );
            if (selected === "inspect") {
              assert.ok(primary);
              primaryBeforeBrowse = await readFile(primary, "utf8");
              parentId = JSON.parse(line).data.sessionId;
              send({
                type: "prompt",
                id: "inspect-prompt",
                message: "/session children",
              });
            } else if (selected === "reuse-again")
              send({
                type: "set_model",
                id: "changed-model",
                provider: "primary-fixture",
                modelId: "alternate",
              });
            else
              send({ type: "prompt", message: "Run the PARENT-ONLY-FIXTURE." });
          }
          if (event?.type === "response" && event.id === "changed-model") {
            assert.ok(event.success);
            send({
              type: "prompt",
              message: "Run the PARENT-ONLY-FIXTURE again.",
            });
          }
          if (event?.type === "response" && event.id === "inspect-state") {
            assert.ok(event.success);
            assert.equal(JSON.parse(line).data.sessionFile, primary);
            assert.equal(JSON.parse(line).data.sessionId, parentId);
            assert.ok(primary && primaryBeforeBrowse !== undefined);
            assert.equal(
              await readFile(primary, "utf8"),
              primaryBeforeBrowse,
              "The picker must not append or change the primary's history.",
            );
            settled = true;
            break;
          }
          if (event?.type === "agent_settled" && selected !== "inspect") {
            settled = true;
            break;
          }
          if (event?.type !== "extension_ui_request") continue;
          if (
            scoped === "knowledge" &&
            event.method === "notify" &&
            line.includes("Harmony permissive mode is active.")
          )
            continue;
          assert.equal(event.method, "select", line);
          if (selected === "inspect") {
            const actions = event.options ?? [];
            if (inspected === 0 || inspected === 3) {
              assert.match(line, /Current primary branch/u);
              const value =
                inspected === 0
                  ? actions.find((option) => option.includes(id.slice(-8)))
                  : "Close";
              assert.ok(value && actions.includes(value));
              send({ type: "extension_ui_response", id: event.id, value });
              if (inspected === 3)
                send({ type: "get_state", id: "inspect-state" });
            } else {
              assert.match(line, /Read-only/u);
              assert.ok(line.includes(visibleRounds + " turn(s)"));
              assert.match(
                line,
                inspected === 1
                  ? /PRIOR-WORKER-REPORT/u
                  : visibleRounds === 4
                    ? /A different approved prompt/u
                    : /Third child prompt/u,
              );
              const value =
                inspected === 1 ? "Earlier text" : "Back to child sessions";
              assert.ok(actions.includes(value));
              send({ type: "extension_ui_response", id: event.id, value });
            }
            inspected++;
            continue;
          }
          const value = event.options?.at(-1);
          assert.ok(
            value === "Next page" ||
              value === "Approve this delegation" ||
              value === "Share this exact text",
            line,
          );
          if (value === "Share this exact text") {
            assert.equal(scoped, "read");
            assert.match(line, new RegExp(evidence));
            reviews++;
            await Bun.sleep(25_300);
          }
          if (scoped && selected !== "create")
            assert.doesNotMatch(line, new RegExp(evidence));
          if (
            (selected === "reuse" || selected === "reuse-again") &&
            line.includes(report)
          )
            sawReview = true;
          if (
            value === "Approve this delegation" &&
            selected !== "cancel-before-wait"
          )
            approvals++;
          send({ type: "extension_ui_response", id: event.id, value });
        }
        if (failure) throw failure;
        if (selected === "recover") {
          const [, signal] = await closed;
          assert.equal(signal, "SIGKILL");
          assert.equal(
            phase,
            2,
            "The parent did not receive the checkpointed result before the process stopped.",
          );
          return;
        }
        if (selected === "worker-error") {
          assert.equal(
            cut,
            true,
            "Pi is cut only after the receiver got the call.",
          );
          assert.equal(phase, 2);
          return;
        }
        assert.ok(
          settled,
          `Pi did not settle the ${selected} fixture (phase ${phase}, worker requests ${calls}, file reviews ${reviews}, picker screens ${inspected}).`,
        );
        if (selected === "inspect") {
          assert.equal(inspected, 4);
          assert.equal(phase, 0);
          return;
        }
        assert.equal(
          phase,
          selected === "create" ||
            selected === "reuse" ||
            selected === "reuse-again" ||
            selected === "cancel-before-wait"
            ? 3
            : 2,
        );
      } finally {
        clearTimeout(watchdog);
        lines.close();
        child.stdin.end();
        const stop = setTimeout(() => child.kill("SIGKILL"), 1000);
        await closed;
        clearTimeout(stop);
      }
    }
    await launch("create");
    const file = (await readdir(sessions)).find((name) =>
      name.endsWith(".jsonl"),
    );
    assert.ok(file && id);
    const primary = join(sessions, file);
    if (scoped) {
      const file = join(agents, "worker.md");
      // A changed definition cannot reopen the already-authenticated child.
      await writeFile(
        file,
        definition.replace(
          '"patch.syntax","resource":"patch"',
          scoped === "read"
            ? '"read","resource":"note.txt"'
            : '"knowledge.read","resource":"note:fixture"',
        ),
      );
      await launch("scoped-revoked", primary);
      assert.equal(calls, 1);
      await writeFile(file, definition);
      if (scoped === "knowledge") {
        await launch("scoped-stale", primary);
        await launch("scoped-write", primary);
        assert.equal(calls, 1);
        assert.equal(approvals, 1);
      }
      await writeFile(join(cwd, "note.txt"), "REPLACED-SYNTHETIC-FILE");
      await launch("reuse", primary);
      assert.equal(calls, 2);
      assert.equal(reviews, scoped === "read" ? 1 : 0);
      const identity = {
        id,
        cwd,
        parentSession: primary,
        provider: "worker-fixture",
        model: "primary",
        thinking: "high",
      };
      const journal = await readChildJournal(home, identity, 2, "completed");
      assert.deepEqual(
        journal.messages.map((message) => message.content),
        [task, report, followUp, "FOLLOWUP-WITHOUT-EVIDENCE"],
      );
      assert.doesNotMatch(
        JSON.stringify(journal),
        /tool_calls|scoped-receipt/u,
      );
      const parentBytes = await readFile(primary, "utf8");
      assert.doesNotMatch(parentBytes, new RegExp(evidence));
      if (scoped === "visual") {
        const childDir = join(sessions, "children", id);
        const logs = await readdir(childDir);
        assert.equal(logs.filter((name) => name.endsWith(".jsonl")).length, 4);
        for (const file of logs.filter((name) => name.endsWith(".jsonl"))) {
          assert.doesNotMatch(
            await readFile(join(childDir, file), "utf8"),
            /image_url|input_image|data:image|pilot\.png/u,
          );
        }
        assert.doesNotMatch(
          parentBytes,
          /image_url|input_image|data:image|pilot\.png/u,
        );
      }
      return;
    }
    await launch("wrong-agent", primary);
    await launch("foreign");
    await launch("wrong-destination", primary);
    await launch("rotated-token", primary);
    // An unrelated project edit cannot invalidate a snapshot-free session.
    await writeFile(join(cwd, "note.txt"), "CHANGED-SNAPSHOT-BYTES");
    await launch("cancel-before-wait", primary);
    assert.equal(calls, 1);
    assert.ok(
      !(await readdir(join(sessions, "secondary"))).includes(id + ".2.claim"),
    );
    await launch("reuse", primary);
    assert.equal(calls, 2);
    assert.deepEqual(await readdir(join(home, "scratch")), []);
    assert.equal(approvals, 2);
    const stored = join(sessions, "secondary", id + ".2.json");
    const record = await readFile(stored, "utf8");
    assert.match(record, /Updated title/u);
    assert.doesNotMatch(
      record,
      /DEDICATED-FIXTURE-TOKEN|primary-fixture-credential|tool_calls|ORIGINAL-SNAPSHOT-BYTES|PRIVATE-SCRATCH-FIXTURE-BYTES/u,
    );
    assert.equal((await stat(stored)).mode & 0o777, 0o600);
    const dir = join(sessions, "children", id);
    const second = join(dir, "2.completed.jsonl");
    const good = await readFile(second, "utf8");
    await writeFile(second, good.replace(report, "TAMPERED-NATIVE-HISTORY"));
    await launch("tampered-journal", primary);
    assert.equal(calls, 2);
    await writeFile(second, good);
    await launch("reuse-again", primary);
    assert.equal(calls, 3);
    assert.equal(approvals, 3);
    const thirdTurnFile = join(dir, "3.completed.jsonl");
    const identity = {
      id,
      cwd,
      parentSession: primary,
      provider: "worker-fixture",
      model: "primary",
      thinking: "high",
    };
    const journal = await readChildJournal(home, identity, 3, "completed");
    assert.equal(journal.messages[0]?.content, task);
    assert.equal(journal.messages.at(-2)?.content, third);
    assert.doesNotMatch(
      JSON.stringify(journal),
      /PARENT-ONLY-FIXTURE|DEDICATED-FIXTURE-TOKEN|PRIVATE-SCRATCH-FIXTURE-BYTES|TAMPERED-NATIVE-HISTORY|tool_calls/u,
    );
    assert.equal((await stat(thirdTurnFile)).mode & 0o777, 0o600);
    await launch("inspect", primary);
    assert.equal(calls, 3);
    await launch("worker-error", primary);
    assert.equal(calls, 4);
    await assert.rejects(readChildJournal(home, identity, 4, "completed"), {
      code: "ENOENT",
    });
    assert.equal(
      (await readChildJournal(home, identity, 4, "admitted")).messages.at(-1)
        ?.role,
      "user",
    );
    await launch("retry-interrupted", primary);
    assert.equal(
      calls,
      4,
      "Reopening an admitted turn must not call the worker again.",
    );
    await launch("inspect", primary);
    assert.equal(
      calls,
      4,
      "Browsing after a failed turn only shows acknowledged history.",
    );
    await launch("repeat-with-recovery", primary);
    assert.equal(
      calls,
      4,
      "The interrupted prompt cannot be sent again even with a recovery request.",
    );
    await launch("recover", primary);
    assert.equal(
      calls,
      5,
      "Only the new approved prompt reaches the provider.",
    );
    const recovered = await readChildJournal(home, identity, 4, "completed");
    assert.equal(recovered.messages.at(-2)?.content, replacement);
    assert.doesNotMatch(JSON.stringify(recovered), /Unsettled prompt/u);
    const backup = await readFile(
      join(sessions, "interrupted-children", id + ".4.json"),
      "utf8",
    );
    assert.match(backup, /Unsettled prompt/u);
    assert.doesNotMatch(backup, /A different approved prompt/u);
    visibleRounds = 4;
    await launch("inspect", primary);
    assert.equal(
      calls,
      5,
      "A saved result is only read after restart, not run or delivered again.",
    );
    const transcript = await readFile(primary, "utf8");
    assert.match(
      transcript,
      /FIRST-SAVED-TASK/u,
      "The initiating parent tool call still contains its prompt.",
    );
    assert.doesNotMatch(
      transcript,
      /PRIOR-WORKER-REPORT|DEDICATED-FIXTURE-TOKEN|PRIVATE-SCRATCH-FIXTURE-BYTES/u,
    );
  } finally {
    provider.close();
    provider.closeAllConnections();
    await rm(sandbox, { recursive: true, force: true });
  }
}

test.skipIf(!piCli || process.platform !== "linux")(
  "Pi reopens a snapshot-free secondary and sends a new direct prompt to its existing session",
  () => reuseSavedSecondary(),
  240_000,
);

test.skipIf(!piCli || process.platform !== "linux")(
  "Pi reads a reviewed live file in a saved child without replaying evidence across restarts",
  () => reuseSavedSecondary("read"),
  170_000,
);
test.skipIf(!piCli || process.platform !== "linux")(
  "Pi reads pinned project Knowledge in a saved child without replaying evidence across restarts",
  () => reuseSavedSecondary("knowledge"),
  120_000,
);

test.skipIf(!piCli || process.platform !== "linux")(
  "Pi keeps reports for a visual profile local without replaying them across restarts",
  () => reuseSavedSecondary("visual"),
  120_000,
);
