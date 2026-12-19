import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request } from "../../../src/transport/request.ts";
import { JsonlSessionClient } from "../../../src/transport/session.ts";

test("a mutation can be cancelled before spawn but is never killed after spawn", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "harmony-patch-client-"));
  const previous = process.env.HARMONY_BIN;
  try {
    const binary = join(cwd, "fixture");
    await writeFile(
      binary,
      `#!${process.execPath}
const { id, params } = JSON.parse(await Bun.stdin.text());
if (params.overflow) console.write("x".repeat(70_000));
await Bun.sleep(50);
await Bun.write("finished", "yes");
if (!params.overflow) console.log(JSON.stringify({id, status:"ok", result:{changes:[]}}));
`,
      { mode: 0o700 },
    );
    process.env.HARMONY_BIN = binary;
    await expect(
      request("apply_patch", cwd, AbortSignal.abort(), {
        lifecycle: "mutation",
        params: {},
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
    await expect(readFile(join(cwd, "finished"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    const controller = new AbortController();
    const pending = request("apply_patch", cwd, controller.signal, {
      lifecycle: "mutation",
      params: {},
    });
    controller.abort();
    await expect(pending).resolves.toEqual({ changes: [] });
    expect(await readFile(join(cwd, "finished"), "utf8")).toBe("yes");
    await rm(join(cwd, "finished"));
    await expect(
      request("apply_patch", cwd, undefined, {
        lifecycle: "mutation",
        params: { overflow: true },
      }),
    ).rejects.toThrow(/verify the workspace/i);
    expect(await readFile(join(cwd, "finished"), "utf8")).toBe("yes");
  } finally {
    if (previous === undefined) delete process.env.HARMONY_BIN;
    else process.env.HARMONY_BIN = previous;
    await rm(cwd, { recursive: true, force: true });
  }
});

test("both clients accept only a matching typed response and retain backend error data", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "harmony-jsonl-clients-"));
  const previous = process.env.HARMONY_BIN;
  try {
    const binary = join(cwd, "fixture");
    await writeFile(
      binary,
      `#!${process.execPath}
import { createInterface } from "node:readline";
for await (const line of createInterface({input:process.stdin})) {
  const { id, operation } = JSON.parse(line);
  let response;
  switch (operation) {
    case "ok": response = { id, status:"ok", result: null }; break;
    case "error": response = { id, status:"error", error:{ code:"rate_limited", message:"Retry later.", data:{retry_after_seconds:23} } }; break;
    case "missing": response = { id, status:"ok" }; break;
    case "mixed": response = { id, status:"ok", result:null, error:{ code:"deny", message:"Denied." } }; break;
    case "foreign": response = { id: "other", status:"ok", result:42 }; break;
    case "unbound": response = { id: null, status:"error", error:{ code:"invalid", message:"Unbound." } }; break;
    case "bad_error": response = { id, status:"error", error:{ code:23, message:"Invalid." } }; break;
  }
  console.log(JSON.stringify(response));
}
`,
      { mode: 0o700 },
    );
    process.env.HARMONY_BIN = binary;
    await expect(request("ok", cwd)).resolves.toBeNull();
    await expect(
      request("error", cwd, undefined, { id: "operator-call" }),
    ).rejects.toMatchObject({
      name: "HarmonyError",
      id: "operator-call",
      code: "rate_limited",
      retryAfterSeconds: 23,
      data: { retry_after_seconds: 23 },
    });
    const session = new JsonlSessionClient(cwd);
    try {
      await expect(session.request("error", null)).rejects.toMatchObject({
        code: "rate_limited",
        retryAfterSeconds: 23,
      });
      const first = session.request("ok", null);
      let authorized = true;
      const waiting = session.request("missing", null, undefined, () => {
        if (!authorized) throw new Error("Revoked while queued.");
      });
      authorized = false;
      const rejected = expect(waiting).rejects.toThrow("Revoked while queued.");
      await expect(first).resolves.toBeNull();
      await rejected;
      await expect(session.request("ok", null)).resolves.toBeNull();
    } finally {
      await session.close(true);
    }

    for (const operation of [
      "missing",
      "mixed",
      "foreign",
      "unbound",
      "bad_error",
    ]) {
      await expect(request(operation, cwd)).rejects.toThrow(
        "Invalid Harmony response",
      );
      await expect(
        request(operation, cwd, undefined, { lifecycle: "mutation" }),
      ).rejects.toThrow(/outcome is unknown/i);
      const active = new JsonlSessionClient(cwd);
      try {
        await expect(active.request(operation, null)).rejects.toThrow(
          /outcome is unknown/i,
        );
        await expect(active.request("ok", null)).rejects.toThrow(
          "connection closed",
        );
      } finally {
        await active.close(true);
      }
    }
  } finally {
    if (previous === undefined) delete process.env.HARMONY_BIN;
    else process.env.HARMONY_BIN = previous;
    await rm(cwd, { recursive: true, force: true });
  }
});

test("retirement stays bounded and does not replay an ambiguous request", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "harmony-terminal-close-"));
  const previous = process.env.HARMONY_BIN;
  const client = new JsonlSessionClient(cwd, {}, "Fixture");
  try {
    const binary = join(cwd, "fixture");
    await writeFile(
      binary,
      `#!${process.execPath}
import { createInterface } from "node:readline";
for await (const line of createInterface({input: process.stdin})) {
  await Bun.write("requests", (await Bun.file("requests").text().catch(() => "")) + line + "\\n");
  console.log("not JSON");
}
while (!(await Bun.file("release").exists())) await Bun.sleep(10);
`,
      { mode: 0o700 },
    );
    process.env.HARMONY_BIN = binary;
    await expect(client.request("exec", null)).rejects.toThrow(
      /outcome is unknown/i,
    );
    expect(client.isClosed).toBe(true);
    expect(await client.retire()).toBe(false);
    await expect(client.request("exec", null)).rejects.toThrow(
      /connection closed/i,
    );
    expect(
      (await readFile(join(cwd, "requests"), "utf8")).trim().split("\n"),
    ).toHaveLength(1);
    await writeFile(join(cwd, "release"), "");
    expect(await client.retire()).toBe(true);
  } finally {
    await client.close(true);
    if (previous === undefined) delete process.env.HARMONY_BIN;
    else process.env.HARMONY_BIN = previous;
    await rm(cwd, { recursive: true, force: true });
  }
});

test("a reviewed mutation on an abortable stream can finish after it is sent", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "harmony-mutation-stream-"));
  const previous = process.env.HARMONY_BIN;
  const client = new JsonlSessionClient(cwd, {}, "Fixture", true);
  try {
    const binary = join(cwd, "fixture");
    await writeFile(
      binary,
      `#!${process.execPath}
import { createInterface } from "node:readline";
for await (const line of createInterface({ input: process.stdin })) {
  const { id, operation } = JSON.parse(line);
  if (operation === "apply") {
    await Bun.sleep(50);
    await Bun.write("finished", "yes");
  }
  console.log(JSON.stringify({ id, status: "ok", result: operation }));
}
`,
      { mode: 0o700 },
    );
    process.env.HARMONY_BIN = binary;
    const controller = new AbortController();
    await expect(client.request("prepare", {})).resolves.toBe("prepare");
    let dispatched = 0;
    await expect(
      client.request("apply", {}, AbortSignal.abort(), undefined, {
        lifecycle: "mutation",
        onDispatch: () => {
          dispatched++;
        },
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(dispatched).toBe(0);
    await expect(readFile(join(cwd, "finished"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    const result = client.request("apply", {}, controller.signal, undefined, {
      lifecycle: "mutation",
      onDispatch: () => {
        dispatched++;
        controller.abort();
      },
    });
    await expect(result).resolves.toBe("apply");
    expect(dispatched).toBe(1);
    expect(await readFile(join(cwd, "finished"), "utf8")).toBe("yes");
  } finally {
    await client.close();
    if (previous === undefined) delete process.env.HARMONY_BIN;
    else process.env.HARMONY_BIN = previous;
    await rm(cwd, { recursive: true, force: true });
  }
});
