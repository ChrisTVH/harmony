import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request } from "../../../src/transport/request.ts";

test("a mutation can be cancelled before spawn but is never killed after spawn", async () => {
	const cwd = await mkdtemp(join(tmpdir(), "harmony-patch-client-"));
	const previous = process.env.HARMONY_BIN;
	try {
		const binary = join(cwd, "fixture");
		await writeFile(binary, `#!${process.execPath}
const { id, params } = JSON.parse(await Bun.stdin.text());
if (params.overflow) console.write("x".repeat(70_000));
await Bun.sleep(50);
await Bun.write("finished", "yes");
if (!params.overflow) console.log(JSON.stringify({id, status:"ok", result:{changes:[]}}));
`, { mode: 0o700 });
		process.env.HARMONY_BIN = binary;
		await expect(request("apply_patch", cwd, AbortSignal.abort(), { lifecycle: "mutation", params: {} })).rejects.toMatchObject({ name: "AbortError" });
		await expect(readFile(join(cwd, "finished"))).rejects.toMatchObject({ code: "ENOENT" });
		const controller = new AbortController();
		const pending = request("apply_patch", cwd, controller.signal, { lifecycle: "mutation", params: {} });
		controller.abort();
		await expect(pending).resolves.toEqual({ changes: [] });
		expect(await readFile(join(cwd, "finished"), "utf8")).toBe("yes");
		await rm(join(cwd, "finished"));
		await expect(request("apply_patch", cwd, undefined, { lifecycle: "mutation", params: { overflow: true } })).rejects.toThrow(/verify the workspace/i);
		expect(await readFile(join(cwd, "finished"), "utf8")).toBe("yes");
	} finally {
		if (previous === undefined) delete process.env.HARMONY_BIN;
		else process.env.HARMONY_BIN = previous;
		await rm(cwd, { recursive: true, force: true });
	}
});
