import assert from "node:assert/strict";
import { test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { harmonyBin, piCli } from "../../fixtures/paths.ts";
import { parseRpcEvent } from "../../fixtures/rpc.ts";
import { decodeResponse, encodeRequest } from "../../../src/transport/frame.ts";

for (const variant of [
  "child",
  "secondary",
  "ancestor-deny",
  "revoked",
] as const) {
  test.skipIf(!piCli || process.platform !== "linux")(
    `Pi verifies pyramidal Knowledge: ${variant}`,
    async () => {
      assert.ok(piCli);
      const dir = await mkdtemp(join(tmpdir(), "harmony-pyramid-knowledge-"));
      const home = join(dir, "home"),
        cwd = join(dir, "project");
      const agents = join(home, ".pi", "harmony", "agents");
      const workerFile = join(agents, "reader.md");
      const nested = variant !== "child";
      const expectedWrite = variant === "child" || variant === "secondary";
      const readWrite = [
        { action: "knowledge.read", resource: "*", effect: "allow" },
        { action: "knowledge.write", resource: "*", effect: "allow" },
      ];
      const rules = JSON.stringify({
        profile: "root",
        secondary_baseline: "project",
        profiles: {
          root: [
            { action: "delegate", resource: "*", effect: "ask" },
            ...readWrite,
          ],
          project: [...readWrite],
          child: [
            { action: "delegate", resource: "reader", effect: "ask" },
            ...readWrite,
            ...(variant === "ancestor-deny"
              ? [
                  {
                    action: "knowledge.write",
                    resource: "note:result",
                    effect: "deny",
                  },
                ]
              : []),
          ],
          leaf: readWrite,
        },
      });
      const env = {
        HOME: home,
        PATH: process.env.PATH,
        TERM: "dumb",
        PI_OFFLINE: "1",
        HARMONY_BIN: harmonyBin,
        HARMONY_READ_ROOT: cwd,
        HARMONY_PRIMARY_AGENT: "harmony",
        HARMONY_PERMISSION_RULES: rules,
        HARMONY_PROJECT_KNOWLEDGE: "1",
      };
      const childDef =
        "---\nrole: primary\nname: Child\ndescription: Private fixture.\npermission_profile: child\n---\nUse the exact approved task.";
      const leafDef =
        "---\nrole: secondary\nname: Leaf\ndescription: Private fixture.\npermission_profile: leaf\n---\nUse the exact approved task.";
      let bound: NodeJS.ProcessEnv;
      async function backend(
        flags: string[],
        text: string,
        environment: NodeJS.ProcessEnv,
      ) {
        const child = Bun.spawn([harmonyBin, ...flags], {
          cwd,
          env: environment,
          stdin: new Blob([text]),
          stdout: "pipe",
        });
        const [code, response] = await Promise.all([
          child.exited,
          new Response(child.stdout).text(),
        ]);
        assert.equal(code, 0);
        return response.trim();
      }
      async function note(
        params: object,
        environment: NodeJS.ProcessEnv = bound,
      ) {
        return JSON.parse(
          await backend(
            ["--operator-knowledge"],
            JSON.stringify({ tool: "notepad", params }),
            environment,
          ),
        );
      }
      let taskCalls = 0,
        parentCalls = 0,
        turns = 0,
        approvals = 0;
      let seenReport = false,
        markedTerminal = false,
        failure: unknown;
      let job: string | undefined,
        pinned = "";
      const work = {
        title: "Verified branch decision",
        body: "The approved branch completed this fixture.",
      };
      const server = createServer(async (req, res) => {
        try {
          const raw = Buffer.concat(await Array.fromAsync(req)).toString(
            "utf8",
          );
          const body = JSON.parse(raw);
          const send = (message: object, finish_reason: string) =>
            res.writeHead(200, { "Content-Type": "application/json" }).end(
              JSON.stringify({
                model: body.model,
                choices: [{ message, finish_reason }],
              }),
            );
          const tool = (name: string, args: object, id: string) =>
            send(
              {
                role: "assistant",
                content: null,
                tool_calls: [
                  {
                    id,
                    type: "function",
                    function: { name, arguments: JSON.stringify(args) },
                  },
                ],
              },
              "tool_calls",
            );
          if (
            req.url ===
            (nested ? "/leaf/chat/completions" : "/child/chat/completions")
          ) {
            assert.ok(variant !== "ancestor-deny");
            assert.equal(req.headers.authorization, undefined);
            assert.equal(approvals, nested ? 2 : 1);
            assert.deepEqual(
              body.tools.map(
                (entry: { function: { name: string } }) => entry.function.name,
              ),
              taskCalls < 2
                ? ["read_project_knowledge"]
                : ["read_project_knowledge", "write_project_knowledge"],
            );
            assert.doesNotMatch(
              raw,
              /root-fixture-credential|ROOT_NOT_FOR_BRANCH|UNASSIGNED_SECRET_FIXTURE/,
            );
            switch (++taskCalls) {
              case 1:
                assert.match(raw, /pinned_knowledge_headings/);
                assert.doesNotMatch(raw, /PRIVATE_PINNED_BODY/);
                tool(
                  "read_project_knowledge",
                  { resource: "note:unassigned" },
                  "outside",
                );
                break;
              case 2:
                assert.match(raw, /not_assigned/);
                tool(
                  "read_project_knowledge",
                  { resource: "note:basis" },
                  "basis",
                );
                break;
              case 3:
                assert.match(raw, /PRIVATE_PINNED_BODY/);
                if (variant === "revoked")
                  await writeFile(workerFile, leafDef + "\nRevoked scope.");
                tool(
                  "write_project_knowledge",
                  { resource: "note:result", draft: work },
                  "write",
                );
                break;
              case 4:
                assert.match(raw, /written/);
                send(
                  { role: "assistant", content: "Verified branch conclusion." },
                  "stop",
                );
                break;
              default:
                assert.fail("Unexpected branch request");
            }
            return;
          }
          if (req.url === "/child/chat/completions" && nested) {
            assert.doesNotMatch(
              raw,
              /PRIVATE_PINNED_BODY|pinned_knowledge_headings|read_project_knowledge|write_project_knowledge/,
            );
            if (++parentCalls === 1)
              tool(
                "request_secondary",
                { task: "Analyze the reviewed records." },
                "leaf",
              );
            else {
              assert.match(raw, /Verified branch conclusion/);
              // A valid parent reply can exceed the envelope after JSON escaping.
              send(
                {
                  role: "assistant",
                  content:
                    "Verified branch conclusion. " +
                    String.fromCharCode(92).repeat(5000),
                },
                "stop",
              );
            }
            return;
          }
          assert.equal(req.url, "/root/chat/completions");
          assert.doesNotMatch(
            raw,
            /PRIVATE_PINNED_BODY|UNASSIGNED_SECRET_FIXTURE/,
          );
          let args: object | undefined;
          if (++turns === 1)
            args = {
              action: "open",
              files: [],
              task: "Write the reviewed result.",
              knowledge: {
                target: nested ? "secondary" : "child",
                scope: {
                  read: ["note:basis", "note:result"],
                  write: ["note:result"],
                  revisions: [{ resource: "note:basis", revision: pinned }],
                },
              },
            };
          else {
            const last = String(body.messages.at(-1).content);
            if (last.includes("Verified branch conclusion.")) {
              assert.ok(expectedWrite);
              assert.match(last, /note:result/);
              assert.match(last, /untrusted_pyramidal_knowledge_report/);
              assert.match(
                last,
                nested ? /truncated.*true/ : /truncated.*false/,
              );
              seenReport = true;
            } else {
              const state = JSON.parse(last);
              job ??= state.id;
              if (
                ["cancelled", "failed", "unavailable_or_denied"].includes(
                  state.phase,
                )
              ) {
                assert.equal(expectedWrite, false, JSON.stringify(state));
                markedTerminal = true;
              } else {
                assert.ok(
                  job && turns < 70,
                  "No terminal branch state: " + last,
                );
                await Bun.sleep(120);
                args = { action: "follow", id: job };
              }
            }
          }
          const frame = (delta: object, finish_reason: string | null) =>
            "data: " +
            JSON.stringify({
              id: "fixture",
              object: "chat.completion.chunk",
              model: body.model,
              choices: [{ index: 0, delta, finish_reason }],
            }) +
            "\n\n";
          res.writeHead(200, { "Content-Type": "text/event-stream" }).end(
            (args
              ? frame(
                  {
                    role: "assistant",
                    tool_calls: [
                      {
                        index: 0,
                        id: "root-" + turns,
                        type: "function",
                        function: {
                          name: "harmony_primary_child",
                          arguments: JSON.stringify(args),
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
          res.writeHead(500).end();
        }
      });
      try {
        await Promise.all([mkdir(agents, { recursive: true }), mkdir(cwd)]);
        await Promise.all([
          writeFile(join(agents, "reviewer.md"), childDef),
          writeFile(workerFile, leafDef),
        ]);
        const scope = decodeResponse(
          Buffer.from(
            await backend(
              [],
              encodeRequest(
                "scope",
                "permissions.delegation_scope",
                undefined,
                true,
                "Knowledge",
              ),
              env,
            ),
          ),
          "scope",
        );
        assert.equal(scope.status, "ok");
        bound = {
          ...env,
          HARMONY_KNOWLEDGE_SCOPE: JSON.stringify(scope.result),
        };
        pinned = (
          await note({
            action: "create",
            id: "basis",
            draft: { title: "Reviewed basis", body: "PRIVATE_PINNED_BODY" },
          })
        ).ok.revision;
        assert.ok(
          (
            await note({
              action: "create",
              id: "unassigned",
              draft: { title: "Unassigned", body: "UNASSIGNED_SECRET_FIXTURE" },
            })
          ).ok,
        );
        await new Promise<void>((resolve) =>
          server.listen(0, "127.0.0.1", resolve),
        );
        const address = server.address();
        assert.ok(address && typeof address === "object");
        const origin = "http://127.0.0.1:" + address.port;
        const pi = spawn(
          process.execPath,
          [
            piCli,
            "--mode",
            "rpc",
            "--no-extensions",
            "--no-builtin-tools",
            "--no-skills",
            "--no-context-files",
            "--no-prompt-templates",
            "--no-session",
            "-e",
            fileURLToPath(new URL("./wire-pi.ts", import.meta.url)),
            "--provider",
            "primary-fixture",
            "--model",
            "primary",
          ],
          {
            cwd,
            stdio: ["pipe", "pipe", "inherit"],
            env: {
              ...env,
              HARMONY_FIXTURE_PYRAMID_KNOWLEDGE: "1",
              HARMONY_ORCHESTRATOR_PILOT: "1",
              HARMONY_PRIMARY_FIXTURE_ORIGIN: origin + "/root",
              HARMONY_ORCHESTRATOR_CHILD: JSON.stringify({
                id: "reviewer",
                profile: "child",
                model: "child",
                url: origin + "/child/chat/completions",
                files: [],
                secondary: {
                  id: "reader",
                  profile: "leaf",
                  model: "leaf",
                  url: origin + "/leaf/chat/completions",
                },
              }),
            },
          },
        );
        const close = once(pi, "close");
        const watchdog = setTimeout(() => pi.kill("SIGKILL"), 27_000);
        const rpc = createInterface({ input: pi.stdout });
        const send = (frame: object) =>
          pi.stdin.write(JSON.stringify(frame) + "\n");
        let settled = false;
        try {
          send({ type: "prompt", id: "start", message: "ROOT_NOT_FOR_BRANCH" });
          for await (const line of rpc) {
            assert.doesNotMatch(
              line,
              /PRIVATE_PINNED_BODY|UNASSIGNED_SECRET_FIXTURE/,
            );
            const event = parseRpcEvent(line);
            if (event?.type === "agent_settled") {
              settled = true;
              break;
            }
            if (
              event?.type !== "extension_ui_request" ||
              event.method !== "select"
            )
              continue;
            const choice = event.options?.at(-1);
            assert.ok(
              choice === "Open child" ||
                choice === "Approve once" ||
                choice === "Next page",
            );
            if (choice !== "Next page") approvals++;
            send({
              type: "extension_ui_response",
              id: event.id,
              value: choice,
            });
          }
        } finally {
          clearTimeout(watchdog);
          rpc.close();
          pi.stdin.end();
          pi.kill();
          await close;
        }
        if (failure) throw failure;
        assert.ok(settled);
        assert.equal(seenReport, expectedWrite);
        assert.equal(markedTerminal, !expectedWrite);
        assert.equal(
          taskCalls,
          expectedWrite ? 4 : variant === "revoked" ? 3 : 0,
        );
        const written = await note({ action: "show", id: "result" });
        if (expectedWrite) {
          assert.equal(written.ok.body, work.body);
          assert.match(written.ok.summary.origin.id, /^pyr_[0-9a-f]{48}$/);
          const delegated = {
            ...bound,
            HARMONY_KNOWLEDGE_DELEGATION: JSON.stringify({
              agent: "wrong-branch",
              limits: { profile: "leaf", deny: [] },
              read: ["note:result"],
              write: ["note:result"],
            }),
          };
          assert.ok(
            (
              await note(
                {
                  action: "edit",
                  id: "result",
                  expected: written.ok.summary.revision,
                  draft: work,
                },
                delegated,
              )
            ).error,
          );
        } else
          assert.ok(
            written.error,
            "No write must survive a denial or revoked branch",
          );
        if (variant === "child") {
          const races = await Promise.all(
            ["a", "b"].map((prefix) =>
              note(
                { action: "create", id: "race", draft: work },
                {
                  ...bound,
                  HARMONY_KNOWLEDGE_DELEGATION: JSON.stringify({
                    agent: "pyr_" + prefix.repeat(48),
                    branch_role: "child",
                    limits: { profile: "child", deny: [] },
                    read: ["note:race"],
                    write: ["note:race"],
                  }),
                },
              ),
            ),
          );
          assert.equal(races.filter((result) => result.ok).length, 1);
          assert.equal(races.filter((result) => result.error).length, 1);
          const withoutProfile = await note(
            { action: "create", id: "no-profile", draft: work },
            {
              ...bound,
              HARMONY_KNOWLEDGE_DELEGATION: JSON.stringify({
                agent: "pyr_" + "c".repeat(48),
                branch_role: "child",
                limits: { deny: [] },
                read: ["note:no-profile"],
                write: ["note:no-profile"],
              }),
            },
          );
          assert.equal(withoutProfile.error?.code, "knowledge_denied");
        }

        if (variant === "ancestor-deny") {
          const delegation = {
            agent: "pyr_" + "a".repeat(48),
            branch_role: "secondary",
            limits: { profile: "leaf", deny: [] },
            ancestor: { profile: "child", deny: [] },
            read: ["note:result"],
            write: ["note:result"],
          };
          for (const grant of [
            delegation,
            { ...delegation, ancestor: undefined },
            { ...delegation, ancestor: { deny: [] } },
            { ...delegation, limits: { deny: [] } },
          ]) {
            const wire = await note(
              { action: "create", id: "result", draft: work },
              {
                ...bound,
                HARMONY_KNOWLEDGE_DELEGATION: JSON.stringify(grant),
              },
            );
            assert.equal(wire.error?.code, "knowledge_denied");
          }
        }
      } finally {
        server.closeAllConnections();
        if (server.listening)
          await new Promise<void>((resolve) => server.close(() => resolve()));
        await rm(dir, { recursive: true, force: true });
      }
    },
    35_000,
  );
}
