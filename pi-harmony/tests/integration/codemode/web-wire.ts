import { strictPreferences } from "../../fixtures/preferences.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { test } from "bun:test";
import { Type } from "typebox";
import { harmonyBin, piCli } from "../../fixtures/paths.ts";
import { checked } from "../../fixtures/pi.ts";
import { parseRpcEvent } from "../../fixtures/rpc.ts";

const Wire = Type.Object({
  model: Type.String(),
  messages: Type.Array(Type.Object({ content: Type.Unknown() })),
  tools: Type.Optional(
    Type.Array(Type.Object({ function: Type.Object({ name: Type.String() }) })),
  ),
});
const url = "https://example.org/manual";
const query = "public fixture docs";
const marker = "MEDIATED_RESPONSE_FIXTURE";
const otherUrl = "https://example.org/other";

for (const variant of [
  "disabled",
  "denied",
  "cancel",
  "revoked",
  "fetch",
  "redirect",
  "search",
  "batch",
  "batch-auto",
  "batch-managed",
  "batch-cancel",
  "batch-skipped",
  "batch-revoked",
  "batch-duplicate",
  "invalid-script",
] as const) {
  test.skipIf(!piCli || process.platform !== "linux")(
    `Pi mediates Code Mode web requests: ${variant}`,
    async () => {
      assert.ok(piCli);
      const box = await mkdtemp(join(tmpdir(), "harmony-web-code-"));
      const cwd = join(box, "project"),
        home = join(box, "home"),
        sessions = join(box, "sessions");
      const backend = join(box, "backend"),
        outbound = join(box, "outbound"),
        checks = join(box, "checks");
      const providerProbes = join(box, "provider-probes");
      const search = variant === "search";
      const batch = variant.startsWith("batch");
      const auto = variant === "batch-auto";
      const managed = variant === "batch-managed";
      const blocked =
        variant === "disabled" ||
        variant === "denied" ||
        variant === "batch-duplicate" ||
        variant === "invalid-script";
      const approved =
        !blocked &&
        variant !== "cancel" &&
        variant !== "batch-cancel" &&
        variant !== "batch-skipped";
      const delivered =
        (approved &&
          variant !== "revoked" &&
          variant !== "batch-revoked" &&
          variant !== "redirect") ||
        variant === "batch-skipped";
      const fetch = { kind: "fetch", url: url + "#part" };
      const lookup = { kind: "search", query };
      const web = auto
        ? [fetch, lookup]
        : batch
          ? [
              fetch,
              lookup,
              {
                kind: "fetch",
                url: variant === "batch-duplicate" ? url : otherUrl,
              },
            ]
          : search
            ? lookup
            : fetch;
      const code =
        "// @options: " +
        JSON.stringify({ web }) +
        (variant === "invalid-script"
          ? "\nreturn ("
          : `\nreturn {evidence:await ${batch ? "webResults" : "webResult"}(),toolCount:ALL_TOOLS.length,network:typeof fetch};`);
      const expectedOutbound =
        variant === "batch" || auto || managed
          ? "fetch\nsearch\n"
          : approved
            ? search
              ? "search\n"
              : "fetch\n"
            : "";
      let failure: unknown;
      let phase = 0;
      let deliveredOnce = false;
      let lastResult: unknown;
      const server = createServer(async (req, res) => {
        try {
          const raw = Buffer.concat(await Array.fromAsync(req)).toString(
            "utf8",
          );
          const wire = checked(Wire, JSON.parse(raw));
          const turn = phase++;
          if (turn === 0)
            assert.ok(
              wire.tools?.some(
                (tool) => tool.function.name === "harmony_execute",
              ),
            );
          if (variant === "batch-cancel" || variant === "cancel")
            assert.equal(turn, 0);
          if (turn > 0) {
            lastResult = wire.messages.at(-1)?.content;
            if (variant === "invalid-script")
              assert.match(
                checked(Type.String(), lastResult),
                /Could not compile JavaScript.*Nothing was sent/u,
              );
            if (raw.includes(marker)) {
              assert.ok(
                delivered && !deliveredOnce && variant !== "batch-skipped",
              );
              assert.match(raw, /untrusted external web evidence/iu);
              assert.match(raw, /toolCount[^0-9]*0/u);
              assert.match(raw, /network[^a-z]*undefined/u);
              if (variant === "batch" || auto || managed) {
                const text = checked(Type.String(), lastResult);
                assert.match(text, /"completed".*"completed"/su);
                assert.equal(text.includes('"skipped"'), !auto);
              }
              deliveredOnce = true;
            } else if (delivered && turn === 1) {
              if (variant !== "batch-skipped")
                assert.fail(
                  "The approved response did not reach its original model: " +
                    JSON.stringify(lastResult),
                );
              assert.match(
                checked(Type.String(), lastResult),
                /"skipped".*"skipped".*"skipped"/su,
              );
              deliveredOnce = true;
            }
          }
          const frame = (delta: object, finish: string | null): string =>
            "data: " +
            JSON.stringify({
              id: "web-code",
              object: "chat.completion.chunk",
              model: wire.model,
              created: 1,
              choices: [{ index: 0, delta, finish_reason: finish }],
            }) +
            "\n\n";
          res.writeHead(200, { "Content-Type": "text/event-stream" }).end(
            (turn === 0
              ? frame(
                  {
                    role: "assistant",
                    tool_calls: [
                      {
                        index: 0,
                        id: "approved-web",
                        type: "function",
                        function: {
                          name: "harmony_execute",
                          arguments: JSON.stringify({ code }),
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
        await Promise.all([mkdir(home), mkdir(cwd), mkdir(sessions)]);
        await strictPreferences(home);
        if (auto || managed)
          await writeFile(
            join(home, ".pi", "harmony", "preferences.toml"),
            'version = 1\n[approvals]\nmode = "permissive"\n',
          );
        await writeFile(outbound, "");
        await writeFile(checks, "");
        await writeFile(providerProbes, "");
        // Only inert responses from example.org; the real binary still evaluates permissions.
        await writeFile(
          backend,
          `#!${process.execPath}
import { appendFileSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
if (process.argv[2] === "--operator-init-preferences" || process.argv[2] === "--operator-preferences") {
	const tool = spawnSync(${JSON.stringify(harmonyBin)}, process.argv.slice(2), { stdio: "inherit" });
	process.exit(tool.status ?? 1);
}
import assert from "node:assert/strict";
import { once } from "node:events";
import { createInterface } from "node:readline";
const reader = createInterface({input:process.stdin});
const [line] = await once(reader, "line");
reader.close();
const frame = line + "\\n";
const {id, operation, params} = JSON.parse(frame);
const url = ${JSON.stringify(url)};
const marker = ${JSON.stringify(marker)};
let result;
if (operation.startsWith("web") || (operation === "permissions.check" && params?.action.startsWith("web."))) {
	assert.equal(process.cwd(), "/");
}
switch (operation) {
	case "webfetch.prepare":
		assert.ok([url + "#part", url, ${JSON.stringify(otherUrl)}].includes(params.url));
		result = {url: params.url.replace(/#.*$/u, "")}; break;
	case "websearch.providers": {
		const file = ${JSON.stringify(providerProbes)};
		const id = readFileSync(file, "utf8").length ? "newprovider" : "fixture";
		appendFileSync(file, "x");
		result = {providers:[{id,name:"Fixture",state:"available"}]}; break;
	}
	case "webfetch.get":
		assert.deepEqual(params, {url,complete:true,format:"markdown",timeout:30});
		appendFileSync(${JSON.stringify(outbound)}, "fetch\\n");
		result = ${variant === "redirect"} ? {url, redirect_url:${JSON.stringify(otherUrl)}} :
			{url, text:marker, content_type:"text/plain", trust:"untrusted_external", offset:0, next_offset:null, total_bytes:marker.length};
		break;
	case "websearch.query":
		assert.deepEqual(params, {query:${JSON.stringify(query)},reviewed_providers:["fixture"]});
		appendFileSync(${JSON.stringify(outbound)}, "search\\n");
		result = {provider:"fixture",results:[{url,snippet:marker}]}; break;
	default: {
		const env = {...process.env};
		if (${variant === "batch-revoked"} && operation === "permissions.check" && params?.action === "web.search" &&
			readFileSync(${JSON.stringify(outbound)}, "utf8").length) {
			const policy = JSON.parse(env.HARMONY_PERMISSION_RULES);
			policy.hard_deny = [{action:"web.search",resource:${JSON.stringify(query)},effect:"deny"}];
			env.HARMONY_PERMISSION_RULES = JSON.stringify(policy);
		}
		if (${variant === "revoked"} && operation === "permissions.check" && params?.action === "web.fetch") {
			appendFileSync(${JSON.stringify(checks)}, "x");
			if (readFileSync(${JSON.stringify(checks)}, "utf8").length >= 5) {
				const policy = JSON.parse(env.HARMONY_PERMISSION_RULES);
				policy.hard_deny = [{action:"web.fetch",resource:url,effect:"deny"}];
				env.HARMONY_PERMISSION_RULES = JSON.stringify(policy);
			}
		}
		const reply = Bun.spawnSync([${JSON.stringify(harmonyBin)}], {stdin:new TextEncoder().encode(frame),env});
		process.stdout.write(reply.stdout);
		process.exit(reply.exitCode);
	}
}
process.stdout.write(JSON.stringify({id,status:"ok",result}) + "\\n", () => process.exit(0));
`,
          { mode: 0o700 },
        );
        await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
        const address = server.address();
        assert.ok(address && typeof address === "object");
        const child = spawn(
          process.execPath,
          [
            piCli,
            "--mode",
            "rpc",
            "--no-extensions",
            "--no-builtin-tools",
            "--no-skills",
            "--no-context-files",
            "--session-dir",
            sessions,
            "-e",
            fileURLToPath(new URL("../agents/roles-pi.ts", import.meta.url)),
            "--provider",
            "roles-primary",
            "--model",
            "native",
          ],
          {
            cwd,
            stdio: ["pipe", "pipe", "inherit"],
            env: {
              HOME: home,
              PATH: process.env.PATH,
              TERM: "dumb",
              PI_OFFLINE: "1",
              HARMONY_BIN: backend,
              HARMONY_READ_ROOT: cwd,
              HARMONY_CODEMODE: "1",
              HARMONY_CODEMODE_WEB: variant === "disabled" ? "0" : "1",
              HARMONY_WEBFETCH_ENABLED: "1",
              HARMONY_ROLES_FIXTURE_ORIGIN: "http://127.0.0.1:" + address.port,
              HARMONY_PERMISSION_RULES: JSON.stringify({
                profile: "scripts",
                ...(managed
                  ? {
                      force_ask: [
                        { action: "web.fetch", effect: "ask", resource: url },
                      ],
                    }
                  : {}),
                ...(variant === "denied"
                  ? {
                      hard_deny: [
                        { action: "web.fetch", effect: "deny", resource: url },
                      ],
                    }
                  : {}),
                profiles: {
                  scripts: [
                    ...(variant === "disabled"
                      ? [
                          {
                            action: "status",
                            effect: "allow",
                            resource: "backend",
                          },
                        ]
                      : []),
                    { action: "web.fetch", effect: "allow", resource: url },
                    { action: "web.search", effect: "allow", resource: query },
                    ...(batch
                      ? [
                          {
                            action: "web.fetch",
                            effect: "allow",
                            resource: otherUrl,
                          },
                        ]
                      : []),
                  ],
                },
              }),
            },
          },
        );
        const closed = once(child, "close");
        const watchdog = setTimeout(() => child.kill("SIGKILL"), 22_000);
        const lines = createInterface({ input: child.stdout });
        const send = (value: object): void => {
          child.stdin.write(JSON.stringify(value) + "\n");
        };
        let prompts = 0;
        let settled = 0;
        try {
          send({ type: "prompt", message: "Run the web fixture." });
          for await (const line of lines) {
            // The raw RPC events (including nested results) never carry the web body.
            assert.doesNotMatch(line, new RegExp(marker, "u"));
            const event = parseRpcEvent(line);
            if (
              event?.type === "extension_ui_request" &&
              event.method !== "notify"
            ) {
              prompts++;
              assert.ok(event.options && event.id);
              assert.equal(await readFile(outbound, "utf8"), "");
              let value: string | undefined;
              if (batch) {
                if (prompts <= 3) {
                  const shown = [url, query, otherUrl][prompts - 1];
                  assert.ok(
                    shown && line.includes(shown) && !line.includes("#part"),
                  );
                  value =
                    variant === "batch-skipped" || prompts === 3
                      ? "Skip item"
                      : "Select item";
                } else {
                  assert.match(line, /One-time result recipient/);
                  assert.match(line, /Send web batch items 1, 2/);
                  value =
                    variant === "batch-cancel"
                      ? "Cancel batch"
                      : "Send 2 selected requests";
                }
              } else {
                assert.match(line, /One-time result recipient/);
                assert.ok(
                  line.includes(search ? query : url) &&
                    !line.includes("#part"),
                );
                value = variant === "cancel" ? "Cancel" : event.options.at(-1);
              }
              assert.ok(value && event.options.includes(value));
              send({ type: "extension_ui_response", id: event.id, value });
            }
            if (event?.type === "agent_settled") {
              settled++;
              if (settled === 1 && delivered)
                send({
                  type: "prompt",
                  message: "Continue without fetching again.",
                });
              else break;
            }
          }
          if (failure) throw failure;
          assert.equal(settled, delivered ? 2 : 1);
          assert.equal(
            prompts,
            blocked || auto
              ? 0
              : batch
                ? variant === "batch-skipped"
                  ? 3
                  : 4
                : 1,
          );
          assert.equal(deliveredOnce, delivered);
        } finally {
          clearTimeout(watchdog);
          lines.close();
          child.stdin.end();
          const stop = setTimeout(() => child.kill("SIGKILL"), 1000);
          await closed;
          clearTimeout(stop);
        }
        assert.equal(await readFile(outbound, "utf8"), expectedOutbound);
        assert.equal(
          (await readFile(providerProbes, "utf8")).length,
          search || batch ? 1 : 0,
        );
        for (const file of (await readdir(sessions)).filter((name) =>
          name.endsWith(".jsonl"),
        )) {
          const journal = await readFile(join(sessions, file), "utf8");
          assert.doesNotMatch(journal, new RegExp(marker, "u"));
          if (delivered || variant === "revoked")
            assert.match(journal, /mediated web output is not retained/);
        }
      } finally {
        server.close();
        server.closeAllConnections();
        await rm(box, { recursive: true, force: true });
      }
    },
    28_000,
  );
}
