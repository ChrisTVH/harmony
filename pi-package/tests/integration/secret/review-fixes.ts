import assert from "node:assert/strict";
import { test } from "bun:test";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { permitsSessionApproval } from "../../../src/secret/approvals.ts";
import { ApiKeyLease } from "../../../src/secret/http/api-lease.ts";
import { brokerMatches, startBroker } from "../../../src/secret/broker.ts";
import { requestSecretAuthority } from "../../../src/transport/request.ts";
import { checkPolicy } from "../../../src/permissions/policy.ts";
import { hasPolicyEnforcement } from "../../../src/permissions/schema.ts";
import { harmonyBin } from "../../fixtures/paths.ts";

test("Secret leases only native channels and revokes them by scope or authority", () => {
	const lease = new ApiKeyLease();
	function channel(): import("../../../src/secret/http/api-pipe.ts").ApiPipe {
		let open = true;
		return { isOpen: () => open, close: () => { open = false; },
			async request() { return { status: "unavailable" }; } };
	}
	const a = channel();
	const b = channel();
	lease.bindAuthority("first");
	lease.remember("profile-a", a);
	lease.remember("profile-b", b);
	const aLive = lease.fence("profile-a");
	const bLive = lease.fence("profile-b");
	assert.equal(lease.get("profile-a"), a);
	assert.ok(aLive() && bLive());
	assert.equal(lease.get("different-destination"), undefined);
	lease.forget("profile-a");
	assert.ok(!aLive() && bLive() && !a.isOpen());
	assert.equal(lease.get("profile-b"), b);
	lease.bindAuthority("changed");
	assert.ok(!bLive() && !b.isOpen());
	assert.equal(lease.get("profile-b"), undefined);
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
		assert.ok(brokerMatches({ path, identity: pin }));
		await writeFile(path, approved, { mode: 0o700 });
		assert.deepEqual(await run(), { code: 0, text: "baseline" });
		await writeFile(path, "#!/bin/sh\nprintf replaced\n");
		assert.deepEqual(await run(), { code: 1, text: "" });
		process.env.HARMONY_SECRET_BROKER_SHA256 = "0".repeat(64);
		assert.equal(brokerMatches({ path, identity: pin }), false);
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
