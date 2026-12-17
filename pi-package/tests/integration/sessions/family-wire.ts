import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { test } from "bun:test";
import { admitChildTurn, completeChildTurn } from "../../../src/agents/delegation/child-journal.ts";
import { claimSecondaryRound, prepareSecondaryRound, protectChildParent, saveSecondaryRound } from "../../../src/agents/delegation/sessions.ts";
import { harmonyBin, piCli } from "../../fixtures/paths.ts";

const launcher = fileURLToPath(new URL("../../../launcher/pi", import.meta.url));
const pkg = fileURLToPath(new URL("../../../", import.meta.url));
const current = () => true;

test.skipIf(!piCli || process.platform !== "linux")("Pi operator archives, restores and purges an inactive child family through the writer gate", async () => {
	const temp = await mkdtemp(join(tmpdir(), "harmony-pi-family-"));
	const home = join(temp, "home"), cwd = join(temp, "project");
	const bin = join(home, ".bun", "bin"), agent = join(home, ".pi", "agent");
	const root = join(home, ".pi", "harmony", "sessions");
	try {
		await Promise.all([mkdir(bin, { recursive: true }), mkdir(agent, { recursive: true }), mkdir(cwd),
			mkdir(root, { recursive: true, mode: 0o700 })]);
		await Promise.all([symlink(process.execPath, join(bin, "bun")), symlink(piCli!, join(bin, "pi")),
			writeFile(join(agent, "settings.json"), JSON.stringify({ packages: [pkg] })),
			writeFile(join(root, "..", "preferences.toml"), "version = 1\n[session_retention]\nauto_cleanup = false\n", { mode: 0o600 })]);

		const parent = SessionManager.create(cwd, root);
		parent.appendMessage({ role: "user", content: "Synthetic parent fixture", timestamp: Date.now() });
		const ctx = { sessionManager: parent };
		const pi = { appendEntry: (type: string, data?: unknown): void => { parent.appendCustomEntry(type, data); } };
		const pin = { provider: "fixture", model: "reader", thinking: "off" as const };
		const binding = "a".repeat(64);
		const round = await prepareSecondaryRound(ctx, home, binding, undefined, "Fixture child", { initial: pin, bind: () => binding });
		await claimSecondaryRound(ctx, home, round, current);
		protectChildParent(pi, ctx, round, current);
		const parentPath = parent.getSessionFile();
		assert.ok(parentPath);
		const identity = { id: round.sessionId, parentSession: parentPath, cwd, ...pin };
		const admitted = await admitChildTurn(home, identity, 1, "Synthetic prompt");
		const done = await completeChildTurn(home, identity, admitted, "Synthetic reply");
		await saveSecondaryRound(pi, ctx, home, round, { task: "unused", report: "unused" }, binding, current, done.digest);
		const childPath = join(root, "children", round.sessionId, "1.completed.jsonl");
		const parentBefore = await readFile(parentPath);
		const childBefore = await readFile(childPath);
		const archived = join(root, "archived-families", parent.getSessionId() + ".family.gz");

		const active = SessionManager.create(cwd, root);
		active.appendMessage({ role: "user", content: "Separate active operator session", timestamp: Date.now() });
		const activePath = active.getSessionFile();
		assert.ok(activePath);
		const child = spawn("/bin/sh", [launcher, "--session", activePath, "--mode", "rpc", "--no-mcp", "--no-skills"], {
			cwd, env: { HOME: home, PATH: process.env.PATH, PI_OFFLINE: "1", TERM: "dumb", HARMONY_BIN: harmonyBin, HARMONY_READ_ROOT: cwd },
			stdio: ["pipe", "pipe", "pipe"],
		});
		const closed = once(child, "close");
		let diagnostics = "";
		child.stderr.setEncoding("utf8").on("data", data => { diagnostics += data; });
		const lines = createInterface({ input: child.stdout });
		const events = lines[Symbol.asyncIterator]();
		const watchdog = setTimeout(() => child.kill("SIGKILL"), 30_000);
		const send = (object: object) => child.stdin.write(JSON.stringify(object) + "\n");
		const until = async (testEvent: (event: any) => boolean) => {
			for (;;) {
				const next = await events.next();
				if (next.done) throw new Error("Pi closed before the family event: " + diagnostics);
				const event = JSON.parse(next.value);
				if (event.method === "notify" && event.notifyType === "warning") diagnostics += event.message + "\n";
				if (testEvent(event)) return event;
			}
		};
		async function command(action: string, receipt: string): Promise<void> {
			send({ type: "prompt", id: action, message: "/harmony sessions " + action + " " + parent.getSessionId() });
			const approval = await until(event => event.method === "confirm");
			assert.match(approval.message, /Child sessions: 1/u);
			assert.ok(approval.message.includes(parent.getSessionId()));
			send({ type: "extension_ui_response", id: approval.id, confirmed: true });
			await until(event => event.method === "notify" && event.message === receipt);
		}
		try {
			send({ type: "get_state", id: "before" });
			const before = await until(event => event.type === "response" && event.id === "before");
			assert.equal(before.data.sessionFile, activePath);
			await command("archive-family", "Session family archived.");
			const archiveBefore = await readFile(archived);
			await assert.rejects(stat(parentPath), { code: "ENOENT" });
			await assert.rejects(stat(childPath), { code: "ENOENT" });
			await command("restore-family", "Session family restored. No session was activated.");
			assert.deepEqual(await readFile(parentPath), parentBefore);
			assert.deepEqual(await readFile(childPath), childBefore);

			const publishedInode = (await stat(parentPath)).ino;
			await writeFile(archived, archiveBefore, { mode: 0o600 });
			send({ type: "prompt", id: "blocked-purge", message: "/harmony sessions purge-family " + parent.getSessionId() });
			await until(event => event.method === "notify" && event.message.includes("No eligible verified session family"));
			await command("restore-family", "Session family restored. No session was activated.");
			await assert.rejects(stat(archived), { code: "ENOENT" });
			assert.equal((await stat(parentPath)).ino, publishedInode);

			send({ type: "get_state", id: "after" });
			const after = await until(event => event.type === "response" && event.id === "after");
			assert.equal(after.data.sessionFile, activePath);
			await command("archive-family", "Session family archived.");
			await command("purge-family", "Archived session family permanently deleted.");
			await assert.rejects(stat(archived), { code: "ENOENT" });
			await assert.rejects(stat(parentPath), { code: "ENOENT" });
			await assert.rejects(stat(childPath), { code: "ENOENT" });
		} finally {
			clearTimeout(watchdog);
			lines.close();
			child.stdin.end();
			child.kill("SIGTERM");
			await closed;
		}
	} finally { await rm(temp, { recursive: true, force: true }); }
}, 45_000);
