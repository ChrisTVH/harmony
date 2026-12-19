import assert from "node:assert/strict";
import { test } from "bun:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { scopedSecondaryCode } from "../../../src/agents/delegation/scoped-code.ts";

const context = { cwd: "/fixture" } as ExtensionContext;
const approve = async () => "once" as const;
const permit = async () => {};
const source =
  'try { await tools.harmony_read({path:"note.txt"}); } catch {} return "must not be released";';

async function enabled(fn: () => Promise<void>) {
  const settings = {
    HARMONY_CODEMODE: "1",
    HARMONY_PERMISSION_RULES: "{}",
    HARMONY_READ_ROOT: "/fixture",
  };
  const previous = Object.entries(settings).map(
    ([name]) => [name, process.env[name]] as const,
  );
  Object.assign(process.env, settings);
  try {
    await fn();
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

test.skipIf(process.platform !== "linux")(
  "revocation inside Code Mode cannot be caught and turned into a result",
  () =>
    enabled(async () => {
      const scope = scopedSecondaryCode();
      let reads = 0;
      await assert.rejects(
        scope.run(
          context,
          "fixture",
          source,
          new AbortController().signal,
          permit,
          approve,
          {
            files: {
              paths: ["note.txt"],
              async get() {
                reads++;
                throw new Error("The reviewed file changed.");
              },
            },
          },
        ),
        /reviewed file changed|abort|cancel/i,
      );
      assert.equal(reads, 1);
    }),
);

test.skipIf(process.platform !== "linux")(
  "cancelling a secondary script aborts nested work and never retries",
  () =>
    enabled(async () => {
      const scope = scopedSecondaryCode();
      const controller = new AbortController();
      const nested = Promise.withResolvers<void>();
      let reads = 0;
      const result = scope.run(
        context,
        "fixture",
        source,
        controller.signal,
        permit,
        approve,
        {
          files: {
            paths: ["note.txt"],
            get(_path, signal) {
              reads++;
              return new Promise((_resolve, reject) => {
                signal.addEventListener("abort", () => reject(signal.reason), {
                  once: true,
                });
                nested.resolve();
              });
            },
          },
        },
      );
      const rejected = assert.rejects(result, /abort|cancel/i);
      await Promise.race([
        nested.promise,
        result.then(() =>
          assert.fail("The script must reach its nested read."),
        ),
      ]);
      controller.abort();
      await rejected;
      assert.deepEqual(
        await scope.run(
          context,
          "fixture",
          source,
          new AbortController().signal,
          permit,
          approve,
        ),
        { status: "code_already_requested" },
      );
      assert.equal(reads, 1);
    }),
);

test.skipIf(process.platform !== "linux")(
  "secondary Code Mode does not accept primary options",
  () =>
    enabled(async () => {
      const scope = scopedSecondaryCode();
      assert.deepEqual(
        await scope.run(
          context,
          "fixture",
          '// @options: {"background":true}\nreturn 7;',
          new AbortController().signal,
          permit,
          async () => assert.fail("Invalid options must not open a review."),
        ),
        { status: "code_invalid_source" },
      );
      assert.equal(scope.hasRun(), false);
    }),
);

test.skipIf(process.platform !== "linux")(
  "Code Mode revalidates after a worker slot opens and before starting the script",
  () =>
    enabled(async () => {
      const blockers = [0, 1].map(() => {
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<string>();
        const controller = new AbortController();
        const run = scopedSecondaryCode().run(
          context,
          "fixture",
          'return await tools.harmony_read({path:"note.txt"});',
          controller.signal,
          permit,
          approve,
          {
            files: {
              paths: ["note.txt"],
              get() {
                entered.resolve();
                return release.promise;
              },
            },
          },
        );
        return { entered, release, controller, run };
      });
      const entered = Promise.all(
        blockers.map((blocker) =>
          Promise.race([
            blocker.entered.promise,
            blocker.run.then(() =>
              assert.fail("Expected the worker to hold its slot."),
            ),
          ]),
        ),
      );
      const controller = new AbortController();
      let waiting: Promise<object> | undefined;
      try {
        await entered;
        const queued = Promise.withResolvers<void>();
        let checks = 0;
        let revoked = false;
        let nestedReads = 0;
        waiting = scopedSecondaryCode().run(
          context,
          "fixture",
          'return await tools.harmony_read({path:"note.txt"});',
          controller.signal,
          async () => {
            if (revoked)
              throw new Error(
                "Code Mode scope revoked after slot reservation.",
              );
            if (++checks === 2) queued.resolve();
          },
          approve,
          {
            files: {
              paths: ["note.txt"],
              async get() {
                nestedReads++;
                return "synthetic";
              },
            },
          },
        );
        const rejection = assert.rejects(
          waiting,
          /scope revoked after slot reservation/u,
        );
        await queued.promise;
        // Let the approved request enter the worker queue before revoking it.
        await new Promise<void>((resolve) => setImmediate(resolve));
        revoked = true;
        blockers[0]!.release.resolve("synthetic");
        await rejection;
        assert.equal(checks, 2);
        assert.equal(nestedReads, 0);
      } finally {
        controller.abort();
        for (const blocker of blockers) {
          blocker.release.resolve("synthetic");
          blocker.controller.abort();
        }
        await Promise.allSettled([
          ...blockers.map((blocker) => blocker.run),
          ...(waiting ? [waiting] : []),
        ]);
      }
    }),
  15_000,
);

test.skipIf(process.platform !== "linux")(
  "MCP and file reads share one Code Mode input budget",
  () =>
    enabled(async () => {
      let files = 0,
        mcp = 0;
      const scope = scopedSecondaryCode();
      const result = await scope.run(
        context,
        "fixture",
        `
		const file = await tools.harmony_read({path: "note.txt"});
		const resource = await tools.harmony_read_mcp_resource({server: "manual", uri: "docs://manual/start"});
		let thirdDenied = false;
		try { await tools.harmony_read({path: "note.txt"}); }
		catch { thirdDenied = true; }
		return {file, resource, thirdDenied};
	`,
        new AbortController().signal,
        permit,
        approve,
        {
          files: {
            paths: ["note.txt"],
            async get() {
              files++;
              return "file fixture";
            },
          },
          mcp: {
            server: "manual",
            uri: "docs://manual/start",
            async read() {
              mcp++;
              return "MCP fixture";
            },
          },
        },
      );
      assert.equal(files, 1);
      assert.equal(mcp, 1);
      assert.ok("text" in result && typeof result.text === "string");
      assert.deepEqual(JSON.parse(result.text.split("\n").at(-1)!), {
        file: "file fixture",
        resource: "MCP fixture",
        thirdDenied: true,
      });
    }),
);
