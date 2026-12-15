import assert from "node:assert/strict";
import { test } from "bun:test";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { permitsSessionApproval } from "../../../src/secret/approvals.ts";
import { ApiKeyLease } from "../../../src/secret/api-lease.ts";
import { startBroker } from "../../../src/secret/broker.ts";
import { requestSecretAuthority } from "../../../src/transport/request.ts";
import { checkPolicy } from "../../../src/permissions/policy.ts";
import { hasPolicyEnforcement } from "../../../src/permissions/schema.ts";
import { harmonyBin } from "../../fixtures/paths.ts";

test("Secret keeps independently scoped remembered values and forgets them", () => {
	const lease = new ApiKeyLease();
	const a = new Uint8Array([1, 2, 3]);
	const b = new Uint8Array([4, 5, 6]);
	try {
		lease.remember("profile-a", a);
		const aLive = lease.fence("profile-a");
		lease.remember("profile-b", b);
		const bLive = lease.fence("profile-b");
		assert.deepEqual(lease.copy("profile-a"), a);
		assert.deepEqual(lease.copy("profile-b"), b);
		assert.ok(aLive() && bLive());
		assert.equal(lease.copy("different-destination"), undefined);
		lease.forget("profile-a");
		assert.ok(!aLive() && bLive());
		assert.deepEqual(lease.copy("profile-b"), b);
		lease.forget();
		assert.ok(!bLive());
	} finally { lease.forget(); }
});

test.skipIf(process.platform !== "linux")("Secret broker refuses a replaced image rather than launching it", async () => {
	const home = await mkdtemp(join(tmpdir(), "harmony-pinned-secret-"));
	const path = join(home, "broker");
	const approved = "#!/bin/sh\nprintf baseline\n";
	const pin = createHash("sha256").update(approved).digest("hex");
	const previousBin = process.env.HARMONY_BIN;
	const previousPin = process.env.HARMONY_SECRET_BROKER_SHA256;
	async function run(): Promise<{ code: unknown; text: string }> {
		const child = startBroker({ path, identity: pin }, []);
		const chunks: Buffer[] = [];
		child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
		child.stdin.end();
		const [code] = await once(child, "close");
		return { code, text: Buffer.concat(chunks).toString("utf8") };
	}
	try {
		process.env.HARMONY_BIN = path;
		process.env.HARMONY_SECRET_BROKER_SHA256 = pin;
		await writeFile(path, approved, { mode: 0o700 });
		assert.deepEqual(await run(), { code: 0, text: "baseline" });
		await writeFile(path, "#!/bin/sh\nprintf replaced\n");
		assert.deepEqual(await run(), { code: 1, text: "" });
	} finally {
		if (previousBin === undefined) delete process.env.HARMONY_BIN; else process.env.HARMONY_BIN = previousBin;
		if (previousPin === undefined) delete process.env.HARMONY_SECRET_BROKER_SHA256;
		else process.env.HARMONY_SECRET_BROKER_SHA256 = previousPin;
		await rm(home, { recursive: true, force: true });
	}
});

test("Secret session approvals fail closed on explicitly managed review and no-save rules", () => {
	assert.equal(permitsSessionApproval('{"rules":[]}'), true);
	for (const rules of [undefined, "null", "{", '{"force_ask":[{}]}', '{"no_save":[{}]}', '{"force_ask":"invalid"}']) {
		assert.equal(permitsSessionApproval(rules), false);
	}
});

test.skipIf(process.platform !== "linux")("Secret authority requires a matching binary before answering", async () => {
	const previous = [process.env.HARMONY_BIN, process.env.HARMONY_SECRET_BROKER_SHA256, process.env.HARMONY_PERMISSION_RULES];
	const cwd = process.cwd();
	const digest = createHash("sha256");
	for await (const chunk of createReadStream(harmonyBin)) digest.update(chunk);
	try {
		process.env.HARMONY_BIN = harmonyBin;
		process.env.HARMONY_SECRET_BROKER_SHA256 = digest.digest("hex");
		process.env.HARMONY_PERMISSION_RULES = JSON.stringify({ rules: [
			{ action: "secret.api", resource: "fixture", effect: "deny" },
		] });
		assert.ok(hasPolicyEnforcement(await requestSecretAuthority("capabilities", cwd)));
		assert.equal(await checkPolicy({ cwd }, "secret.api", ["fixture"]), "deny");
		process.env.HARMONY_SECRET_BROKER_SHA256 = "0".repeat(64);
		await assert.rejects(requestSecretAuthority("capabilities", cwd));
		await assert.rejects(checkPolicy({ cwd }, "secret.api", ["fixture"]));
	} finally {
		for (const [index, key] of ["HARMONY_BIN", "HARMONY_SECRET_BROKER_SHA256", "HARMONY_PERMISSION_RULES"].entries()) {
			const value = previous[index];
			if (value === undefined) delete process.env[key]; else process.env[key] = value;
		}
	}
}, 20_000);
