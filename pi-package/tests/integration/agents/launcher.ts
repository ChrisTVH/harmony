import assert from "node:assert/strict";
import { spawn, spawnSync, type SpawnSyncReturns } from "node:child_process";
import { once } from "node:events";
import { chmod, copyFile, mkdir, mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { test } from "bun:test";
import { Type } from "typebox";
import { checked } from "../../fixtures/pi.ts";
import { harmonyBin, piCli } from "../../fixtures/paths.ts";
import { parseRpcEvent } from "../../fixtures/rpc.ts";

const fish = Bun.which("fish");
const launcher = fileURLToPath(new URL("../../../launcher/pi", import.meta.url));
const fishShim = fileURLToPath(new URL("../../../launcher/pi.fish", import.meta.url));
const pkg = fileURLToPath(new URL("../../../", import.meta.url));
const State = Type.Object({ data: Type.Object({ sessionFile: Type.Optional(Type.String()) }) });
const Commands = Type.Object({ data: Type.Object({ commands: Type.Array(Type.Object({ name: Type.String() })) }) });

test.skipIf(!piCli || process.platform !== "linux")("portable Pi launcher separates Harmony and native sessions", async () => {
	assert.ok(piCli);
	const sandbox = await mkdtemp(join(tmpdir(), "harmony-pi-launcher-"));
	const home = join(sandbox, "home");
	const bin = join(home, ".bun", "bin");
	const localBin = join(home, ".local", "bin");
	const installed = join(localBin, "pi");
	const agent = join(home, ".pi", "agent");
	const cwd = join(sandbox, "project");
	const sessionDir = join(home, ".pi", "harmony", "sessions");
	async function inspect(command: string, ...args: string[]): Promise<{ path?: string; harmony: boolean; mcp: boolean }> {
		const child = spawn(command, [...args, "--mode", "rpc"], {
			cwd, env: { HOME: home, PATH: localBin + ":" + process.env.PATH, PI_OFFLINE: "1", TERM: "dumb", HARMONY_BIN: harmonyBin },
			stdio: ["pipe", "pipe", "pipe"],
		});
		const closed = once(child, "close");
		const lines = createInterface({ input: child.stdout });
		let diagnostics = "";
		child.stderr.setEncoding("utf8").on("data", chunk => { diagnostics += chunk; });
		const timeout = setTimeout(() => child.kill("SIGKILL"), 10_000);
		try {
			child.stdin.write('{"id":"state","type":"get_state"}\n{"id":"commands","type":"get_commands"}\n');
			let state: ReturnType<typeof checked<typeof State>> | undefined;
			let commands: ReturnType<typeof checked<typeof Commands>> | undefined;
			for await (const line of lines) {
				const event = parseRpcEvent(line);
				if (event?.success && event.id === "state") state = checked(State, JSON.parse(line));
				if (event?.success && event.id === "commands") commands = checked(Commands, JSON.parse(line));
				if (state && commands) return {
					path: state.data.sessionFile,
					harmony: commands.data.commands.some(command => command.name === "harmony"),
					mcp: commands.data.commands.some(command => command.name === "mcp"),
				};
			}
			throw new Error("The Pi launcher did not answer RPC: " + diagnostics);
		} finally {
			clearTimeout(timeout);
			lines.close();
			child.stdin.end();
			child.kill("SIGTERM");
			await closed;
		}
	}
	try {
		await Promise.all([mkdir(bin, { recursive: true }), mkdir(agent, { recursive: true }), mkdir(localBin, { recursive: true }), mkdir(cwd)]);
		await Promise.all([
			symlink(process.execPath, join(bin, "bun")),
			copyFile(launcher, installed),
			symlink(piCli, join(bin, "pi")),
			writeFile(join(agent, "settings.json"), JSON.stringify({ packages: [pkg] })),
		]);
		const standard = await inspect("/bin/sh", "-c", 'exec pi "$@"', "sh");
		assert.ok(standard.harmony && standard.mcp && standard.path);
		assert.equal(dirname(standard.path), sessionDir);
		assert.equal((await stat(sessionDir)).mode & 0o777, 0o700);
		const native = await inspect(installed, "--native");
		assert.ok(native.harmony && native.mcp && native.path);
		assert.equal(dirname(dirname(native.path)), join(agent, "sessions"));
		await chmod(sessionDir, 0o750);
		const ephemeral = fish ?
			await inspect(fish, "--no-config", "-c", 'source "$argv[1]"; pi $argv[2..-1]', fishShim, "--no-session") :
			await inspect(installed, "--no-session");
		assert.ok(ephemeral.harmony && ephemeral.mcp && !ephemeral.path);
		const optedIn = await inspect(installed, "--with-mcp", "--no-session");
		assert.ok(optedIn.harmony && optedIn.mcp && !optedIn.path);
		assert.equal((await inspect(installed, "--with-mcp", "--no-session", "--no-mcp")).mcp, false);
		const explicit = join(sandbox, "override");
		assert.equal(dirname((await inspect(installed, "--session-dir", explicit)).path ?? ""), explicit);
	} finally {
		await rm(sandbox, { recursive: true, force: true });
	}
}, 45_000);

test.skipIf(process.platform !== "linux")("launcher distinguishes session flags from unrelated argument values", async () => {
	const home = await mkdtemp(join(tmpdir(), "harmony-launcher-args-"));
	try {
		const bin = join(home, ".bun", "bin");
		const sessionDir = join(home, ".pi", "harmony", "sessions");
		await Promise.all([mkdir(bin, { recursive: true }), mkdir(sessionDir, { recursive: true, mode: 0o750 })]);
		const modes = ["WEB", "PATCH", "PATCH_STATUS", "TERMINAL", "DELEGATE", "COMPOSE", "WORKER", "REPL", "CONTINUATION"];
		const flags = ["HARMONY_CODEMODE", ...modes.map(mode => "HARMONY_CODEMODE_" + mode)];
		const independent = ["HARMONY_WEBFETCH_ENABLED", "HARMONY_WEBSEARCH_MODE", "HARMONY_APPLY_PATCH_TRUSTED",
			"HARMONY_TERMINAL_MODE", "HARMONY_SECONDARY_ENABLED"];
		const report = [...flags, ...independent].map(name => `printf '%s\\000' "\${${name}-unset}"`).join("\n");
		await writeFile(join(bin, "bun"), '#!/bin/sh\n' + report + '\nfor arg do printf "%s\\000" "$arg"; done\n', { mode: 0o700 });
		const launchWith = (env: NodeJS.ProcessEnv, ...args: string[]) => spawnSync("/bin/sh", [launcher, ...args],
			{ cwd: home, env: { HOME: home, PATH: process.env.PATH, ...env }, encoding: "utf8" });
		const launch = (...args: string[]) => launchWith({}, ...args);
		const reported = (result: ReturnType<typeof launch>): string[] =>
			result.stdout.split("\0").slice(0, flags.length + independent.length);
		assert.deepEqual(reported(launch("--no-session")), [...flags.map(() => "1"), ...independent.map(() => "unset")]);
		assert.deepEqual(reported(launchWith({ HARMONY_CODEMODE: "0", HARMONY_CODEMODE_PATCH: "0" }, "--no-session"))
			.slice(0, flags.length), flags.map(name => name === "HARMONY_CODEMODE" || name === "HARMONY_CODEMODE_PATCH" ? "0" : "1"));
		assert.ok(reported(launch("--native")).every(value => value === "unset"));
		assert.equal(launch("--name", "--no-session").status, 1);
		assert.equal(launch("--", "--no-session").status, 1);
		assert.equal(launch("--no-session").status, 0);
		assert.ok(!launch("--no-session").stdout.split("\0").includes("--no-mcp"));
		assert.ok(launch("--no-session", "--no-mcp").stdout.split("\0").includes("--no-mcp"));
		assert.ok(launch("--mcp-only", "--no-session").stdout.split("\0")
			.includes("mcp__*,list_mcp_resources,list_mcp_resource_templates,read_mcp_resource"));
		assert.equal(launch("--mcp-only", "--no-session", "--tools", "read").status, 2);
		assert.equal(launch("--mcp-only", "--no-session", "--no-mcp").status, 2);
		assert.equal(launch("--mcp-only", "--no-session", "--name", "--no-mcp").status, 0);
		assert.ok(!launch("--with-mcp", "--no-session").stdout.split("\0").includes("--no-mcp"));
		assert.ok(launch("--no-session", "--name", "--with-mcp").stdout.split("\0").includes("--with-mcp"));
		assert.ok(launch("--no-session", "--", "--with-mcp").stdout.split("\0").includes("--with-mcp"));
		const named = launch("--name", "--exclude-tools", "--session-dir", join(home, "elsewhere"));
		assert.equal(named.status, 0, named.stderr);
		assert.deepEqual(named.stdout.split("\0").slice(-5),
			["--name", "--exclude-tools", "--session-dir", join(home, "elsewhere"), ""]);
	} finally {
		await rm(home, { recursive: true, force: true });
	}
});

test.skipIf(process.platform !== "linux")("opt-in Memory probe verifies the launch project without selecting another checkout or creating state", async () => {
	const sandbox = await mkdtemp(join(tmpdir(), "harmony-memory-project-launcher-"));
	const home = join(sandbox, "home");
	const bin = join(home, ".bun", "bin");
	const a = join(sandbox, "first", "repo");
	const b = join(sandbox, "second", "repo");
	const subdir = join(a, "docs");
	const alias = join(sandbox, "alias");
	const env = {
		HOME: home, PATH: "/usr/bin:/bin", HARMONY_BIN: harmonyBin, HARMONY_MEMORY_PROJECT_PROBE: "1",
		HARMONY_MEMORY_PROJECT_BINDING: "a".repeat(64),
	};
	const denied = { error: "project_unavailable" };
	const launch = (cwd: string, extras: Record<string, string> = {}, ...args: string[]) => {
		const child = spawnSync(launcher, [...args, "--no-session"], { cwd, env: { ...env, ...extras }, encoding: "utf8" });
		assert.equal(child.status, 0, child.stderr);
		return JSON.parse(child.stdout);
	};
	const verify = (cwd: string, root: string, binding: string) => {
		const child = spawnSync(harmonyBin, ["--operator-memory-project"], { cwd, encoding: "utf8",
			env: { ...env, HARMONY_MEMORY_PROJECT_BINDING: binding, HARMONY_READ_ROOT: root,
				HARMONY_MCP_ONLY: "0", HARMONY_REQUIRE_READ_ROOT: "1",
				HARMONY_PERMISSION_RULES: '{"profile":"harmony","profiles":{"harmony":[]}}' },
		});
		assert.equal(child.status, 0, child.stderr);
		return JSON.parse(child.stdout);
	};
	try {
		await Promise.all([mkdir(bin, { recursive: true }), mkdir(subdir, { recursive: true }), mkdir(b, { recursive: true })]);
		// Exercise the actual launcher and backend; the Bun entry point is a
		// local shim so no prompt, profile history, or model is involved.
		const shim = join(bin, "bun");
		await writeFile(shim, '#!/bin/sh\nexec "$HARMONY_BIN" --operator-memory-project\n', { mode: 0o700 });
		const git = Bun.which("git");
		assert.ok(git, "the launcher requires Git to infer these fixture roots");
		for (const cwd of [a, b]) {
			const init: SpawnSyncReturns<string> = spawnSync(git, ["init", "--quiet"], { cwd, env, encoding: "utf8" });
			assert.equal(init.status, 0, init.stderr);
		}
		const first = launch(a);
		const second = launch(b);
		assert.match(first.ok.project, /^[0-9a-f]{64}$/);
		assert.match(second.ok.project, /^[0-9a-f]{64}$/);
		assert.notEqual(first.ok.project, second.ok.project);
		assert.notEqual(first.ok.project, env.HARMONY_MEMORY_PROJECT_BINDING);
		assert.deepEqual(Object.keys(first.ok), ["project"]);
		assert.deepEqual(launch(subdir), first);
		assert.deepEqual(verify(b, b, first.ok.project), denied);
		assert.deepEqual(verify(b, a, first.ok.project), denied);
		assert.deepEqual(verify(a, a, "a".repeat(64)), denied);
		assert.deepEqual(launch(a, { HARMONY_MEMORY_PROJECT_PROBE: "0" }), denied);
		assert.deepEqual(launch(a, {}, "--mcp-only"), denied);
		await symlink(a, alias);
		assert.deepEqual(launch(a, { HARMONY_READ_ROOT: alias }), denied);

		// Re-create the same name and path with a different directory.
		const moved = join(sandbox, "moved");
		const { rename, readdir } = await import("node:fs/promises");
		await rename(a, moved);
		await mkdir(a);
		assert.deepEqual(verify(a, a, first.ok.project), denied);
		assert.deepEqual(verify(moved, moved, first.ok.project), denied);
		assert.notEqual(launch(a, { HARMONY_READ_ROOT: a }).ok.project, first.ok.project);
		assert.deepEqual(await readdir(home), [".bun"], "the identity probe never initializes Memory or preferences");
	} finally {
		await rm(sandbox, { recursive: true, force: true });
	}
});
