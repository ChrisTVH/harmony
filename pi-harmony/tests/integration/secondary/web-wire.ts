import assert from "node:assert/strict";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "bun:test";
import { harmonyBin } from "../../fixtures/paths.ts";
import { runScenario, unavailable, waitForJob } from "./scenario.ts";

const url = "https://example.org/";
const outside = "https://example.net/outside";
const query = "public fixture query";
const marker = "SYNTHETIC_WEB_PAGE";
const html =
  "<p>" + marker + "</p><script>SYNTHETIC_SCRIPT_NOT_FOR_WORKER</script>";
const searchMarker = "SYNTHETIC_WEB_RESULTS";
const subsequent = "New prompt without earlier web evidence.";
const report = "SYNTHETIC_WEB_REPORT " + marker;
const fetchTool = "harmony_webfetch";
const searchTool = "harmony_websearch";
const rule = (action: string, resource: string, effect: string) => ({
  action,
  resource,
  effect,
});
const delegate = rule("delegate", "worker", "ask");
const net = [rule("web.fetch", url, "ask"), rule("web.search", query, "ask")];
const policy = {
  profile: "primary",
  secondary_baseline: "baseline",
  profiles: {
    primary: [delegate, ...net],
    baseline: net,
    worker: [delegate, ...net],
  },
};
const profiles = [
  {
    id: "worker",
    files: [],
    question: false,
    web_urls: ["https://example.org"],
    web_queries: [query],
    permission_profile: "worker",
  },
];
const definition =
  "---\nrole: secondary\nname: Test worker\ndescription: Review public fixture data.\n" +
  "permission_profile: worker\n---\nUse only assigned sources.";
const answer = (content: string) => ({
  finish_reason: "stop",
  message: { role: "assistant", content },
});
const call = (step: number, name: string, args: object) => ({
  finish_reason: "tool_calls",
  message: {
    role: "assistant",
    content: null,
    tool_calls: [
      {
        id: "web-" + step,
        type: "function",
        function: { name, arguments: JSON.stringify(args) },
      },
    ],
  },
});
const start = {
  action: "start",
  agent: "worker",
  prompt: "Review the assigned public sources.",
};
type Mode =
  | "success"
  | "redirect"
  | "declined"
  | "revoked"
  | "provider-changed"
  | "provider-revoked";

function harness(mode: Mode) {
  let log: string;
  let routing: string;
  return {
    async prepare({ agents }: { agents: string }) {
      await writeFile(join(agents, "worker.md"), definition);
    },
    web: {
      approve: mode !== "declined",
      async beforeApproval() {
        if (mode === "provider-changed") await writeFile(routing, "tavily");
      },
      async backend(temp: string, agents: string) {
        log = join(temp, "outbound.jsonl");
        routing = join(temp, "routing");
        await Promise.all([
          writeFile(log, ""),
          writeFile(routing, "firecrawl"),
        ]);
        const binary = join(temp, "web-fixture");
        const worker = join(agents, "worker.md");
        await writeFile(
          binary,
          `#!${process.execPath}
import assert from "node:assert/strict";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
const reader = createInterface({input: process.stdin});
const [line] = await once(reader, "line");
reader.close();
const {id, operation, params} = JSON.parse(line);
const url = ${JSON.stringify(url)};
const mode = ${JSON.stringify(mode)};
let result;
if (operation.startsWith("web")) {
	assert.equal(process.cwd(), "/");
	assert.deepEqual(JSON.parse(process.env.HARMONY_PERMISSION_RULES).saved, []);
	assert.equal(process.env.HARMONY_SECONDARY_TOKEN, undefined);
}
switch (operation) {
	case "webfetch.prepare":
		assert.equal(params.url, url);
		result = {url}; break;
	case "webfetch.get":
		assert.deepEqual(params, {url, format:"text", complete:true, report_redirect:true, timeout:8});
		appendFileSync(${JSON.stringify(log)}, "fetch\\n");
		if (mode === "revoked") writeFileSync(${JSON.stringify(worker)}, ${JSON.stringify(
      definition.replace(
        "permission_profile: worker\n",
        'permission_profile: worker\ndeny: [{"action":"web.fetch","resource":"*"}]\n',
      ),
    )});
		result = mode === "redirect" ? {url, redirect_url:${JSON.stringify(outside)}} :
			{url, content_type:"text/html", text:${JSON.stringify(html)}, trust:"untrusted_external",
			 offset:0, next_offset:null, total_bytes:${Buffer.byteLength(html)}};
		break;
	case "websearch.providers":
		result = {providers:[{id:readFileSync(${JSON.stringify(routing)}, "utf8"),name:"Direct fixture",state:"available"},
			{id:"codex",name:"Codex",state:"available"}]}; break;
	case "websearch.query":
		assert.deepEqual(params, {query:${JSON.stringify(query)}, reviewed_providers:["firecrawl"]});
		appendFileSync(${JSON.stringify(log)}, "search\\n");
		if (mode === "provider-revoked") writeFileSync(${JSON.stringify(routing)}, "tavily");
		result = {provider:"firecrawl",results:[{url,snippet:${JSON.stringify(searchMarker)}}]}; break;
	default: {
		const reply = Bun.spawnSync([${JSON.stringify(harmonyBin)}],
			{stdin:new TextEncoder().encode(line + "\\n"), env:process.env});
		process.stdout.write(reply.stdout);
		process.exit(reply.exitCode);
	}
}
process.stdout.write(JSON.stringify({id,status:"ok",result}) + "\\n", () => process.exit(0));
`,
          { mode: 0o700 },
        );
        return binary;
      },
    },
    async changeProvider() {
      await writeFile(routing, "tavily");
    },
    async outbound() {
      return (await readFile(log, "utf8")).trim().split("\n").filter(Boolean);
    },
  };
}

test.skipIf(unavailable)(
  "saved secondary Web uses only reviewed exact requests and no Codex or replay",
  async () => {
    const fixture = harness("success");
    let step = 0;
    let childId = "";
    const result = await runScenario({
      profiles,
      policy,
      savedEffect: true,
      prepare: fixture.prepare,
      web: fixture.web,
      workerChoice(raw) {
        const body = JSON.parse(raw);
        assert.doesNotMatch(raw, /SYNTHETIC_SCRIPT_NOT_FOR_WORKER/u);
        const prior =
          step >= 1 && step <= 3
            ? JSON.parse(body.messages.at(-1).content)
            : undefined;
        switch (step++) {
          case 0:
            assert.ok(
              body.tools.some(
                (item: { function: { name: string } }) =>
                  item.function.name === fetchTool,
              ),
            );
            return call(step, fetchTool, { url: outside });
          case 1:
            assert.deepEqual(prior, { status: "web_not_assigned" });
            return call(step, searchTool, { query });
          case 2:
            assert.deepEqual(prior, {
              kind: "untrusted_web_search",
              provider: "firecrawl",
              text: url + "\n" + searchMarker,
              truncated: false,
            });
            return call(step, fetchTool, { url: "https://example.org" });
          case 3:
            assert.deepEqual(prior, {
              kind: "untrusted_web_fetch",
              url,
              text: marker,
              truncated: false,
            });
            return answer(report);
          case 4:
            assert.deepEqual(body.messages.slice(1), [
              { role: "user", content: subsequent },
            ]);
            assert.doesNotMatch(raw, /SYNTHETIC_WEB_(?:PAGE|RESULTS|REPORT)/u);
            return answer("Followup verified.");
          default:
            return assert.fail("Unexpected worker turn.");
        }
      },
      steps: [
        () => start,
        (previous) => {
          childId = JSON.parse(previous).session_id;
          assert.ok(childId);
          return waitForJob(previous);
        },
        (previous) => {
          assert.ok(previous.includes(report), previous);
          return { ...start, session_id: childId, prompt: subsequent };
        },
        waitForJob,
        (previous) => {
          assert.match(previous, /Followup verified/u);
        },
      ],
      verify: async (_cwd, sessions) => {
        assert.deepEqual(await fixture.outbound(), ["search", "fetch"]);
        const children = join(sessions, "children");
        assert.deepEqual(await readdir(children), [childId]);
        const first = await readFile(
          join(children, childId, "1.completed.jsonl"),
          "utf8",
        );
        assert.match(first, /SYNTHETIC_WEB_REPORT/u);
        assert.doesNotMatch(
          first,
          /SYNTHETIC_WEB_RESULTS|untrusted_web|tool_calls/u,
        );
        const second = await readFile(
          join(children, childId, "2.completed.jsonl"),
          "utf8",
        );
        assert.doesNotMatch(second, /SYNTHETIC_WEB/u);
      },
    });
    assert.equal(result.calls, 5);
    assert.equal(result.approvals, 2);
    assert.doesNotMatch(result.journal, /SYNTHETIC_WEB/u);
  },
  90_000,
);

for (const mode of ["redirect", "declined", "revoked"] as const)
  test.skipIf(unavailable)(
    "secondary Web stops on " + mode,
    async () => {
      const fixture = harness(mode);
      let step = 0;
      const result = await runScenario({
        profiles,
        policy,
        prepare: fixture.prepare,
        web: fixture.web,
        workerChoice(raw) {
          if (step++ === 0) return call(step, fetchTool, { url });
          assert.notEqual(
            mode,
            "revoked",
            "Revoked data must not reach the worker.",
          );
          assert.deepEqual(
            JSON.parse(JSON.parse(raw).messages.at(-1).content),
            {
              status:
                mode === "redirect"
                  ? "web_redirect_not_followed"
                  : "web_not_approved",
            },
          );
          assert.doesNotMatch(raw, /SYNTHETIC_WEB_PAGE|example\.net/u);
          return answer("No evidence delivered.");
        },
        steps: [
          () => ({ ...start, ephemeral: true }),
          waitForJob,
          (previous, raw) => {
            assert.match(
              previous,
              mode === "revoked"
                ? /operation refused/u
                : /No evidence delivered/u,
            );
            assert.doesNotMatch(raw, /SYNTHETIC_WEB_PAGE/u);
          },
        ],
        verify: async () =>
          assert.deepEqual(
            await fixture.outbound(),
            mode === "declined" ? [] : ["fetch"],
          ),
      });
      assert.equal(result.calls, mode === "revoked" ? 1 : 2);
    },
    70_000,
  );

test.skipIf(unavailable)(
  "secondary Web requires a new approval if the direct search provider changes",
  async () => {
    const fixture = harness("provider-changed");
    const result = await runScenario({
      profiles,
      policy,
      prepare: fixture.prepare,
      web: fixture.web,
      workerChoice: () => call(1, searchTool, { query }),
      steps: [
        () => ({ ...start, ephemeral: true }),
        waitForJob,
        (previous) => {
          assert.match(previous, /operation refused/u);
        },
      ],
      verify: async () => assert.deepEqual(await fixture.outbound(), []),
    });
    assert.equal(result.calls, 1);
  },
  70_000,
);

test.skipIf(unavailable)(
  "secondary Web withholds evidence if its search provider is withdrawn before delivery",
  async () => {
    const fixture = harness("provider-revoked");
    let steps = 0;
    const result = await runScenario({
      profiles,
      policy,
      prepare: fixture.prepare,
      web: fixture.web,
      workerChoice(raw) {
        assert.equal(steps++, 0);
        assert.doesNotMatch(raw, /SYNTHETIC_WEB_RESULTS/u);
        return call(1, searchTool, { query });
      },
      steps: [
        () => ({ ...start, ephemeral: true }),
        waitForJob,
        (previous, raw) => {
          assert.match(previous, /operation refused/u);
          assert.doesNotMatch(raw, /SYNTHETIC_WEB_RESULTS/u);
        },
      ],
      verify: async () =>
        assert.deepEqual(await fixture.outbound(), ["search"]),
    });
    assert.equal(result.calls, 1);
  },
  70_000,
);

const codeTool = "harmony_execute";
const webInputTool = "harmony_read_web_evidence";
const codeRule = rule("code.execute", "secondary", "ask");
const compositionPolicy = {
  ...policy,
  profiles: {
    primary: [delegate, ...net, codeRule],
    baseline: [...net, codeRule],
    worker: [delegate, ...net, codeRule],
  },
};
const compositionProfiles = profiles.map((profile) => ({
  ...profile,
  code_mode: true,
}));
const program = `
	const names = ALL_TOOLS.map(tool => tool.name);
	const page = await tools.harmony_read_web_evidence({action:"web.fetch", resource:${JSON.stringify(url)}});
	const search = await tools.harmony_read_web_evidence({action:"web.search", resource:${JSON.stringify(query)}});
	let thirdDenied = false;
	try { await tools.harmony_read_web_evidence({action:"web.fetch", resource:${JSON.stringify(url)}}); }
	catch { thirdDenied = true; }
	return { names, first: page.split("_").at(-1), second: search.split("_").at(-1), thirdDenied };
`;

test.skipIf(unavailable)(
  "Code Mode uses only previously shared Web text and loses it on resume",
  async () => {
    const fixture = harness("success");
    let step = 0,
      child = "";
    const result = await runScenario({
      profiles: compositionProfiles,
      policy: compositionPolicy,
      savedEffect: true,
      codeMode: true,
      prepare: fixture.prepare,
      web: fixture.web,
      workerChoice(raw) {
        const body = JSON.parse(raw);
        assert.doesNotMatch(raw, /SYNTHETIC_SCRIPT_NOT_FOR_WORKER/u);
        switch (step++) {
          case 0:
            return call(step, fetchTool, { url });
          case 1:
            return call(step, searchTool, { query });
          case 2:
            return call(step, codeTool, { code: program });
          case 3: {
            const output = JSON.parse(body.messages.at(-1).content);
            assert.equal(output.ok, true, output.text);
            assert.deepEqual(JSON.parse(output.text.split("\n").at(-1)), {
              names: [webInputTool],
              first: "PAGE",
              second: "RESULTS",
              thirdDenied: true,
            });
            return answer(report);
          }
          case 4:
            assert.deepEqual(body.messages.slice(1), [
              { role: "user", content: subsequent },
            ]);
            return call(step, codeTool, {
              code: "return ALL_TOOLS.map(tool => tool.name);",
            });
          case 5: {
            assert.doesNotMatch(raw, /SYNTHETIC_WEB_(?:PAGE|RESULTS|REPORT)/u);
            const output = JSON.parse(body.messages.at(-1).content);
            assert.equal(output.ok, true);
            assert.deepEqual(JSON.parse(output.text.split("\n").at(-1)), []);
            return answer("No Web evidence was carried over.");
          }
          default:
            return assert.fail("Unexpected worker turn.");
        }
      },
      steps: [
        () => start,
        (previous) => {
          child = JSON.parse(previous).session_id;
          assert.ok(child);
          return waitForJob(previous);
        },
        (previous) => {
          assert.match(previous, /SYNTHETIC_WEB_REPORT/u);
          return { ...start, session_id: child, prompt: subsequent };
        },
        waitForJob,
        (previous) => {
          assert.match(previous, /No Web evidence was carried over/u);
        },
      ],
      async verify(_cwd, sessions) {
        assert.deepEqual(await fixture.outbound(), ["fetch", "search"]);
        const journal = await readFile(
          join(sessions, "children", child, "1.completed.jsonl"),
          "utf8",
        );
        assert.doesNotMatch(
          journal,
          /untrusted_code_result|untrusted_web_search|SYNTHETIC_WEB_RESULTS|harmony_read_web_evidence/u,
        );
      },
    });
    assert.equal(result.calls, 6);
  },
  105_000,
);

test.skipIf(unavailable)(
  "a changed search provider prevents approved Web text from reaching Code Mode",
  async () => {
    const fixture = harness("success");
    let step = 0,
      reviewed = false;
    await runScenario({
      profiles: compositionProfiles,
      policy: compositionPolicy,
      codeMode: true,
      prepare: fixture.prepare,
      web: fixture.web,
      beforeCodeApproval: async () => {
        reviewed = true;
        await fixture.changeProvider();
      },
      workerChoice() {
        if (step++ === 0) return call(step, searchTool, { query });
        assert.equal(step, 2);
        return call(step, codeTool, {
          code: "return ALL_TOOLS.map(tool => tool.name);",
        });
      },
      steps: [
        () => ({ ...start, ephemeral: true }),
        waitForJob,
        (previous) => {
          assert.match(previous, /operation refused/u);
          assert.doesNotMatch(previous, new RegExp(searchMarker));
        },
      ],
      verify: async () => {
        assert.deepEqual(await fixture.outbound(), ["search"]);
      },
    });
    assert.equal(reviewed, true);
    assert.equal(step, 2);
  },
  85_000,
);
