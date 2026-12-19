import assert from "node:assert/strict";
import { test } from "bun:test";
import { mkdtemp, mkdir, readdir, rm, statfs, symlink } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  FILE_BYTES,
  scratchCapacity,
  ScratchStore,
} from "../../../src/scratch/store.ts";

const root = "/tmp/harmony/";
async function fixture(
  use: (store: ScratchStore, directory: string) => Promise<void>,
) {
  const base = await mkdtemp(join(tmpdir(), "harmony-scratch-store-"));
  const directory = join(base, "scratch");
  const store = new ScratchStore(directory);
  try {
    await use(store, directory);
  } finally {
    await store.close();
    await rm(base, { recursive: true, force: true });
  }
}

test("scratch maps exact virtual file paths and stores no named payloads", async () => {
  await fixture(async (store, directory) => {
    for (const path of [
      "/tmp/not-scratch",
      root,
      root + "../escape",
      root + "/x",
      root + "a/./file",
      root + "a\\file",
      root + "file\n",
      root + ".env",
      root + "a\0b",
    ]) {
      await assert.rejects(store.write(path, "fixture"), /exact file path/);
    }
    await store.write(root + "tests/sample.txt", "example");
    await assert.rejects(store.write(root + "tests", "collision"), /conflicts/);
    await assert.rejects(
      store.write(root + "tests/sample.txt/child", "collision"),
      /conflicts/,
    );
    assert.equal(await store.read(root + "tests/sample.txt"), "example");
    assert.deepEqual(await readdir(directory), []);
  });
});

test("scratch checks actual free blocks and has no 128 KiB aggregate data cap", async () => {
  await fixture(async (store, directory) => {
    const text = "é".repeat(FILE_BYTES / 2);
    for (let i = 0; i < 9; ++i) await store.write(root + i, text);
    const info = await store.capacity();
    const fs = await statfs(directory, { bigint: true });
    assert.equal(info.files, 9);
    assert.ok(info.availableBytes !== null && info.availableBytes >= 0);
    assert.ok(
      Math.abs(info.availableBytes - Number(fs.bavail * fs.bsize)) <
        32 * 1024 * 1024,
    );
    await assert.rejects(store.write(root + "0", text + "x"), /16 KiB/);
    assert.equal(await store.read(root + "0"), text);
    assert.equal(await store.remove(root + "0"), true);
    assert.equal(await store.remove(root + "0"), false);
    await store.close();
    await assert.rejects(store.read(root + "1"), /closed/);
    const newArea = new ScratchStore(directory);
    try {
      await assert.rejects(newArea.read(root + "1"), /not found/);
    } finally {
      await newArea.close();
    }
  });
});

test("scratch refuses a link root and does not resolve model paths on disk", async () => {
  await fixture(async (store, directory) => {
    const target = directory + "-outside";
    await mkdir(target, { mode: 0o700 });
    await symlink(target, directory);
    await assert.rejects(store.write(root + "fixture", "test input"));
    assert.deepEqual(await readdir(target), []);
  });
});

test("empty files are bounded by the number of open handles", async () => {
  await fixture(async (store) => {
    for (let i = 0; i < 32; ++i) await store.write(root + i, "");
    await assert.rejects(store.write(root + "32", ""), /too many open files/);
    await store.write(root + "0", "replace");
    assert.equal(await store.read(root + "0"), "replace");
  });
});

test("scratch warns based on available filesystem blocks instead of a fixed byte cap", () => {
  const fs = { bsize: 4096n, blocks: 10_000n };
  assert.deepEqual(scratchCapacity({ ...fs, bavail: 5000n }), {
    availableBytes: 20_480_000,
  });
  assert.match(
    scratchCapacity({ ...fs, bavail: 999n }).warning ?? "",
    /almost full/,
  );
  assert.equal(scratchCapacity({ ...fs, bavail: 0n }).availableBytes, 0);
});

test("scope revocation before write or removal preserves the existing file", async () => {
  await fixture(async (store) => {
    const name = root + "owned";
    await store.write(name, "before");
    let checks = 0;
    await assert.rejects(
      store.write(name, "after", () => {
        if (++checks === 2) throw new Error("cancelled");
      }),
      /cancelled/,
    );
    assert.equal(checks, 2);
    await assert.rejects(
      store.remove(name, () => {
        throw new Error("cancelled");
      }),
      /cancelled/,
    );
    assert.equal(await store.read(name), "before");
  });
});

test("scratch diagnostics keep only fixed safe messages and no auxiliary payload", async () => {
  const {
    safeScratchDiagnostic,
    sanitizeScratchError,
    ScratchError,
    SCRATCH_TOOL,
  } = await import("../../../src/scratch/errors.ts");
  const result = {
    role: "toolResult",
    toolName: SCRATCH_TOOL,
    isError: true,
    details: {},
    content: [{ type: "text", text: new ScratchError("full").message }],
  };
  assert.equal(safeScratchDiagnostic(result), true);
  assert.equal(
    safeScratchDiagnostic({ ...result, details: { hidden: "fixture secret" } }),
    false,
  );
  const internal = {
    ...result,
    content: [{ type: "text", text: "ENOSPC reading /tmp/synthetic-private" }],
  };
  assert.doesNotMatch(
    JSON.stringify(sanitizeScratchError(internal)),
    /synthetic-private/,
  );
  assert.match(
    JSON.stringify(sanitizeScratchError(result)),
    /Not enough space/,
  );
});

test("Terminal snapshots preserve exact selected inputs only, subject to size and freshness", async () => {
  await fixture(async (store) => {
    await store.write(root + "selected", "abc");
    await store.write(root + "ignored", "remaining local");
    const captured = await store.snapshot([root + "selected"]);
    assert.deepEqual(captured.items, [{ path: "selected", text: "abc" }]);
    assert.doesNotThrow(captured.assertCurrent);
    await store.write(root + "selected", "changed");
    assert.throws(captured.assertCurrent, /changed/);
    await store.write(root + "large", "a".repeat(8193));
    await assert.rejects(store.snapshot([root + "large"]), /8 KiB/);
    await assert.rejects(
      store.snapshot([root + "ignored", root + "ignored"]),
      /distinct/,
    );
  });
});

test("scratch revisions change on replacement and cannot cross areas with identical files", async () => {
  await fixture(async (store, directory) => {
    const other = new ScratchStore(directory);
    const path = root + "example";
    const revision = (area: ScratchStore) =>
      area.patch(
        [path],
        false,
        () => {},
        async (before, revisionOf) => ({
          after: before,
          report: revisionOf("fixture patch"),
        }),
      );
    try {
      for (const area of [store, other]) await area.write(path, "same text");
      const reviewed = await revision(store);
      assert.equal(await revision(store), reviewed);
      assert.notEqual(await revision(other), reviewed);
      await store.write(path, "same text");
      assert.notEqual(await revision(store), reviewed);
      await assert.rejects(store.write(path, "\ud800"), /valid UTF-8/);
      assert.equal(await store.read(path), "same text");
      await store.write(path, "emoji: 🧪");
      assert.equal(await store.read(path), "emoji: 🧪");
    } finally {
      await other.close();
    }
  });
});

test("scratch grep keeps matches from long Unicode lines and later files", async () => {
  const { grepScratch } = await import("../../../src/scratch/query.ts");
  await fixture(async (store) => {
    await store.write(
      root + "a",
      "İ".repeat(3000) + "🧪".repeat(500) + "TaRgEt" + "ó".repeat(1000),
    );
    await store.write(root + "b", "target two");
    const result = await grepScratch(store, "/tmp/harmony", {
      pattern: "target",
      literal: true,
      ignore_case: true,
    });
    assert.deepEqual(
      result.matches.map((match) => match.path),
      [root + "a", root + "b"],
    );
    assert.match(result.matches[0]!.match.text, /TaRgEt/);
    assert.doesNotMatch(result.matches[0]!.match.text, /\uFFFD/u);
    assert.equal(result.matches[0]!.match.line_truncated, true);
    assert.equal(result.truncated, false);
  });
});

test("scratch patch rolls back all prepared descriptors when the scope is revoked at commit", async () => {
  await fixture(async (store, directory) => {
    const a = root + "a",
      b = root + "b";
    await store.write(a, "old a");
    await store.write(b, "old b");
    let checks = 0;
    await assert.rejects(
      store.patch(
        [a, b],
        true,
        () => {
          if (++checks === 6) throw new Error("revoked");
        },
        async (before) => ({
          after: before.map(({ path }) => ({ path, text: "new" })),
          report: {},
        }),
      ),
      /revoked/,
    );
    assert.equal(await store.read(a), "old a");
    assert.equal(await store.read(b), "old b");
    assert.deepEqual(await readdir(directory), []);
  });
});

test("terminal scratch destinations refuse a full file count before and after review", async () => {
  await fixture(async (store) => {
    const target = root + "captured";
    for (let index = 0; index < 31; index++)
      await store.write(root + "file-" + index, "");
    assert.doesNotThrow(() => store.assertAvailable(target)); // Initial reservation can proceed.
    await store.write(root + "last", "");
    assert.throws(
      () => store.assertAvailable(target),
      /too many|file limit|32/i,
    ); // Dispatch must recheck.
    await assert.rejects(
      store.write(target, "sample"),
      /too many|file limit|32/i,
    );
    await store.remove(root + "last");
    assert.doesNotThrow(() => store.assertAvailable(target));
  });
});

test("retained operator attachments stay exact, read-only and invisible to normal scratch tools", async () => {
  await fixture(async (store, directory) => {
    await store.write(root + "work.txt", "ordinary work");
    let approve = true;
    const lease = await store.retainAttachments(
      [
        {
          name: "../../résumé.txt",
          mimeType: "text/plain",
          bytes: Buffer.from("temporary text"),
        },
        {
          name: "screenshot.png",
          mimeType: "image/png",
          bytes: Buffer.from(
            "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAYAAADED76LAAAAFklEQVQY02P8z8DwnwEPYGIgAIaHAgASWwIOiR8oFgAAAABJRU5ErkJggg==",
            "base64",
          ),
        },
      ],
      () => {
        if (!approve) throw new Error("initial scope ended");
      },
    );
    approve = false;
    assert.doesNotThrow(lease.assertCurrent);
    const [text, image] = lease.paths;
    assert.ok(text && image);
    assert.match(
      text,
      /^\/tmp\/harmony\/operator-attachments\/[0-9a-f-]+\/1-r-sum\.txt$/u,
    );
    assert.match(image, /\/2-screenshot\.png$/u);
    assert.equal(
      (await store.readAttachment(text, "text")).bytes.toString("utf8"),
      "temporary text",
    );
    assert.equal(
      (await store.readAttachment(image, "image")).mimeType,
      "image/png",
    );
    assert.deepEqual(await readdir(directory), []);
    assert.deepEqual(await store.list(), [
      { path: root + "work.txt", bytes: 13 },
    ]);
    assert.deepEqual(await store.searchText(root.slice(0, -1), () => true), [
      { path: root + "work.txt", text: "ordinary work" },
    ]);
    await assert.rejects(
      store.readAttachment(text, "image"),
      /unsupported format/,
    );
    await assert.rejects(store.read(text), /read-only/);
    await assert.rejects(store.write(text, "modified"), /read-only/);
    await assert.rejects(store.snapshot([text]), /read-only/);
    await assert.rejects(
      store.patch(
        [text],
        false,
        () => {},
        async (before) => ({ after: before, report: "unexpected" }),
      ),
      /read-only/,
    );
    assert.throws(() => store.assertAvailable(text), /read-only/);
    await assert.rejects(store.remove(text), /read-only/);
    const other = new ScratchStore(directory);
    try {
      await assert.rejects(other.readAttachment(text, "text"), /not found/);
    } finally {
      await other.close();
    }
    const verified = await store.readAttachment(image, "image");
    const discarded = lease.discard();
    assert.throws(verified.assertCurrent, /scope changed/);
    await assert.rejects(store.readAttachment(image, "image"), /not found/);
    await discarded;
    assert.equal(await store.read(root + "work.txt"), "ordinary work");
  });
});

test("retained attachments enforce count, byte bounds and atomically roll back a revoked batch", async () => {
  await fixture(async (store) => {
    const item = {
      name: "sample.txt",
      mimeType: "text/plain",
      bytes: Buffer.from("synthetic"),
    } as const;
    const tooLarge = new Uint8Array(4 * 1024 * 1024);
    await assert.rejects(
      store.retainAttachments(
        Array.from({ length: 5 }, () => ({
          name: "fixture.png",
          mimeType: "image/png",
          bytes: tooLarge,
        })),
        () => {},
      ),
      /scratch capacity/,
    );
    await assert.rejects(
      store.retainAttachments(
        [{ ...item, bytes: Buffer.from([0xff]) }],
        () => {},
      ),
      /unsupported format/,
    );
    let checks = 0;
    await assert.rejects(
      store.retainAttachments([item, item], () => {
        if (++checks === 3) throw new Error("revoked while staging");
      }),
      /revoked while staging/,
    );
    assert.equal((await store.capacity()).files, 0);
    const full = await store.retainAttachments(
      Array.from({ length: 32 }, () => item),
      () => {},
    );
    assert.equal(new Set(full.paths).size, 32);
    await assert.rejects(
      store.retainAttachments([item], () => {}),
      /too many open files/,
    );
    await assert.rejects(
      store.write(root + "new.txt", "temporary"),
      /too many open files/,
    );
    await full.discard();
    assert.equal((await store.capacity()).files, 0);
  });
});
test("retained scratch tool results are one-shot and fenced to the authenticated recipient", async () => {
  const { registerScratch } = await import("../../../src/scratch/runtime.ts");
  await fixture(async (_store, directory) => {
    type Wire = { messages: unknown[] };
    type FixtureHook = (
      event: object,
      context: object,
    ) => Promise<Wire | undefined> | undefined;
    const callbacks = new Map<string, FixtureHook>();
    const pi = {
      on(event: string, handler: FixtureHook) {
        callbacks.set(event, handler);
      },
      registerTool() {},
      getSettings() {
        return {};
      },
    } as unknown as Parameters<typeof registerScratch>[0];
    const scratch = registerScratch(pi, directory);
    const model = {
      provider: "fixture",
      id: "text",
      api: "openai-completions",
      baseUrl: "https://fixture.invalid",
      input: ["text"],
    };
    let leaf = "user";
    let initial = true,
      outbound = 0;
    let actual = { ...model, baseUrl: "https://different-fixture.invalid" };
    type TransportOptions = {
      sessionId: string;
      onPayload(payload: unknown, actual: unknown): Promise<unknown>;
    };
    class Runtime {
      async streamSimple(
        _model: typeof model,
        context: Wire,
        options: TransportOptions,
      ) {
        const result = await options.onPayload(context, actual);
        outbound++;
        return result;
      }
    }
    const runtime = new Runtime();
    const ctx = {
      mode: "tui",
      hasUI: true,
      cwd: process.cwd(),
      model,
      modelRegistry: { runtime },
      sessionManager: { getSessionId: () => "fixture", getLeafId: () => leaf },
    } as unknown as Parameters<typeof scratch.retainAttachments>[0];
    const options = {
      sessionId: "fixture",
      async onPayload(payload: unknown, _actual: unknown) {
        return payload;
      },
    };
    try {
      const saved = await scratch.retainAttachments(
        ctx,
        [
          {
            name: "fixture.txt",
            mimeType: "text/plain",
            bytes: Buffer.from("retained-test-body"),
          },
        ],
        () => {
          if (!initial) throw new Error("original prompt is over");
        },
      );
      initial = false;
      assert.doesNotThrow(saved.assertCurrent);
      const path = saved.paths[0]!;
      const toolResponse = async (toolCallId: string) => {
        const receipt = await scratch.readAttachment(ctx, toolCallId, {
          path,
          offset: 1,
        });
        assert.doesNotMatch(JSON.stringify(receipt), /retained-test-body/u);
        leaf = "result/" + toolCallId;
        return {
          role: "toolResult",
          toolName: "harmony_read",
          toolCallId,
          ...receipt,
        };
      };
      const first = await toolResponse("first");
      const denied = await callbacks.get("context")!(
        { messages: [first] },
        ctx,
      );
      assert.ok(denied);
      assert.match(JSON.stringify(denied), /retained-test-body/u);
      await assert.rejects(
        runtime.streamSimple(model, denied, options),
        /authenticated recipient changed/u,
      );
      assert.equal(outbound, 0);
      assert.equal(
        await callbacks.get("context")!({ messages: [first] }, ctx)?.then(
          (v: unknown) => {
            if (v !== undefined)
              assert.doesNotMatch(JSON.stringify(v), /retained-test-body/u);
            return outbound;
          },
        ),
        0,
      );
      actual = model;
      const second = await toolResponse("second");
      const allowed = await callbacks.get("context")!(
        { messages: [first, second] },
        ctx,
      );
      assert.ok(allowed);
      const wire = await runtime.streamSimple(model, allowed, options);
      assert.match(JSON.stringify(wire), /retained-test-body/u);
      assert.doesNotMatch(
        JSON.stringify(wire),
        /Harmony retained attachment transport/u,
      );
      assert.equal(outbound, 1);
      await callbacks.get("session_tree")!({}, ctx);
      await assert.rejects(
        scratch.readAttachment(ctx, "after-tree", { path }),
        /not found/u,
      );
    } finally {
      await callbacks.get("session_shutdown")!({}, ctx);
    }
  });
});
