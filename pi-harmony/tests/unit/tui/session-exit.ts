import assert from "node:assert/strict";
import { test } from "bun:test";
import { bindCleanSuspend } from "../../../src/tui/host/session-suspend.ts";
import { bindCleanExitDefault, formatHarmonyExitNotice, resumeContext, resumeProfile } from "../../../src/tui/host/session-exit.ts";

const home = "/home/example";
const root = home + "/.pi/harmony/sessions";
const cwd = "/project";
const heading = "▌ Resume Harmony session";
const notice = "\x1b[2mTo resume this session:\x1b[22m\n";
const command = "pi --session-dir " + root + " --session fixture-123\n";
const session = {
	getHeader: () => ({ type: "session" as const, cwd, id: "fixture-123", timestamp: "2026-01-01" }),
	getSessionFile: () => root + "/fixture-123.jsonl",
	getSessionDir: () => root,
	getSessionId: () => "fixture-123",
	getCwd: () => cwd,
};
const standard = resumeContext(session, cwd, cwd, root, "standard");

test("quit notice shortens only the persisted Harmony session in its original folder", () => {
	assert.equal(formatHarmonyExitNotice(notice + command, heading, root, standard),
		heading + "\npi --session fixture-123\nOr run pi --continue from this folder to resume the latest session.\n");
	for (const custom of ["pi --session-dir '/custom path' --session fixture-123", "pi --agent-dir /custom --session /saved.jsonl"]) {
		assert.equal(formatHarmonyExitNotice(notice + custom + "\n", heading, root, standard), heading + "\n" + custom + "\n");
	}
	assert.equal(formatHarmonyExitNotice("Pi startup warning\n", heading, root, standard), undefined);
	assert.equal(formatHarmonyExitNotice(notice + "pi --session bad\x1b]8;;\n", heading, root, standard), undefined);
	for (const context of [
		resumeContext(session, cwd, "/other", root, "standard"),
		resumeContext(session, "/other", cwd, root, "standard"),
		resumeContext({ ...session, getHeader: () => null }, cwd, cwd, root, "standard"),
		resumeContext({ ...session, getHeader: () => ({ ...session.getHeader(), cwd: "/other" }) }, cwd, cwd, root, "standard"),
		resumeContext({ ...session, getCwd: () => "/other" }, cwd, cwd, root, "standard"),
	]) {
		const output = formatHarmonyExitNotice(notice + command, heading, root, context)!;
		assert.ok(output.includes("original session folder") && output.endsWith(command));
		assert.ok(!output.includes("--continue") && !output.includes("/other"));
	}
	for (const change of [
		{ getSessionFile: () => undefined }, { getSessionFile: () => "/elsewhere/fixture.jsonl" },
		{ getSessionDir: () => "/custom" }, { getSessionId: () => "another-id" },
	]) {
		const context = resumeContext({ ...session, ...change }, cwd, cwd, root, "standard");
		assert.equal(formatHarmonyExitNotice(notice + command, heading, root, context), heading + "\n" + command);
	}
});

test("resume hints retain MCP-only restrictions and never print a downgraded custom launch", () => {
	const args = ["--no-builtin-tools", "--exclude-tools", "read,bash,powershell,edit,write,grep,find,ls,codemode,tool_search"];
	const env = { HARMONY_PRIMARY_AGENT: "harmony", HARMONY_MCP_DEFAULT: "1", HARMONY_MCP_ONLY: "0",
		HARMONY_REQUIRE_READ_ROOT: "1", HARMONY_READ_ROOT: cwd, HARMONY_BIN: home + "/.local/bin/harmony" };
	assert.equal(resumeProfile(args, env, home, cwd), "standard");
	assert.equal(resumeProfile([...args, "--tui-mode", "fullscreen"], env, home, cwd), "standard");
	assert.equal(resumeProfile([...args, "--tui-mode", "--no-mcp"], env, home, cwd), "custom");
	const only = { ...env, HARMONY_MCP_ONLY: "1" };
	const mcpArgs = [...args, "--tools", "mcp__*,list_mcp_resources,list_mcp_resource_templates,read_mcp_resource"];
	const profile = resumeProfile(mcpArgs, only, home, cwd);
	assert.equal(profile, "mcp-only");
	const context = resumeContext(session, cwd, cwd, root, profile);
	assert.equal(formatHarmonyExitNotice(notice + command, heading, root, context),
		heading + "\npi --mcp-only --session fixture-123\nOr run pi --mcp-only --continue from this folder to resume the latest session.\n");
	for (const profile of [
		resumeProfile(args, only, home, cwd), resumeProfile(mcpArgs, env, home, cwd),
		resumeProfile([...args, "--no-mcp"], env, home, cwd), resumeProfile([...args, "--tools", "read"], env, home, cwd),
		resumeProfile([...args, "--system-prompt", "private"], env, home, cwd),
		resumeProfile([...args, "--name", "--", "--no-tools"], env, home, cwd),
		resumeProfile([...mcpArgs, "--no-context-files"], only, home, cwd),
		resumeProfile(args, { ...env, HARMONY_MCP_DEFAULT: "0" }, home, cwd),
		resumeProfile(args, { ...env, HARMONY_PRIMARY_AGENT: "other" }, home, cwd),
		resumeProfile(args, { ...env, HARMONY_CODEMODE: "0" }, home, cwd),
	]) {
		assert.equal(profile, "custom");
		const output = formatHarmonyExitNotice(notice + command, heading, root, { ...standard, profile })!;
		assert.ok(output.includes("restrictions") && !output.includes("pi --") && !output.includes("private"));
	}
});

test("clean exit default is reversible, respects explicit settings and never stacks", () => {
	const original = () => "transcript" as const;
	let explicit = false;
	const prototype = {
		getSettings: () => explicit ? { fullscreenExitOutput: "transcript" as const } : {},
		getFullscreenExitOutput: original,
	};
	const release = bindCleanExitDefault(prototype);
	assert.ok(release);
	assert.equal(bindCleanExitDefault(prototype), undefined);
	assert.equal(prototype.getFullscreenExitOutput(), "resume-hint");
	explicit = true;
	assert.equal(prototype.getFullscreenExitOutput(), "transcript");
	release();
	assert.equal(prototype.getFullscreenExitOutput, original);
	const reload = bindCleanExitDefault(prototype);
	assert.ok(reload);
	const replacement = () => "transcript" as const;
	prototype.getFullscreenExitOutput = replacement;
	reload();
	assert.equal(prototype.getFullscreenExitOutput, replacement);
});

test("fullscreen suspension leaves one shell hint and restores native stop immediately", () => {
	const events: unknown[] = [];
	const stop = (options?: { preserveScreen?: boolean }) => { events.push(options ?? "native stop"); };
	const renderer = { mode: "fullscreen" as "fullscreen" | "regular", stop,
		terminal: { write(text: string) { events.push(text); } } };
	const prototype = {
		renderer,
		handleCtrlZ() { this.renderer.stop(); events.push("native suspend"); },
	};
	const original = prototype.handleCtrlZ;
	const release = bindCleanSuspend(prototype as unknown as Parameters<typeof bindCleanSuspend>[0],
		() => "Harmony suspended · Run fg to return.");
	assert.ok(release);
	assert.equal(bindCleanSuspend(prototype as unknown as Parameters<typeof bindCleanSuspend>[0], () => ""), undefined);
	prototype.handleCtrlZ();
	assert.deepEqual(events, [{ preserveScreen: true }, "Harmony suspended · Run fg to return.\n", "native suspend"]);
	assert.equal(renderer.stop, stop);
	events.length = 0;
	renderer.mode = "regular";
	prototype.handleCtrlZ();
	assert.deepEqual(events, ["native stop", "native suspend"]);
	release();
	assert.equal(prototype.handleCtrlZ, original);
});
