import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Model } from "@earendil-works/pi-ai";
import { secondaryEndpoint } from "../../../src/agents/delegation/config.ts";
import { pinSecondaryPngRecipient } from "../../../src/agents/delegation/generation.ts";
import {
  parseReply,
  requestBoundedCompletion,
} from "../../../src/agents/delegation/provider.ts";
import { test } from "bun:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getCapabilities, setCapabilities } from "@earendil-works/pi-tui";
import { reviewDelegatedPng } from "../../../src/agents/delegation/visual-review.ts";
import {
  reviewAssignedSecondaryPng,
  scopedVisualSource,
} from "../../../src/agents/delegation/visual-source.ts";
import {
  secondarySelection,
  selectSecondary,
} from "../../../src/agents/delegation/config.ts";
import { backendRules } from "../../../src/codemode/authority.ts";
import {
  delegationWorkspace,
  type DelegationWorkspace,
} from "../../../src/agents/delegation/workspace.ts";
import { parsePolicyDecision } from "../../../src/permissions/schema.ts";
import { request } from "../../../src/transport/request.ts";
import { harmonyBin, piCli } from "../../fixtures/paths.ts";

const png =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/X1sAAAAASUVORK5CYII=";
const path = "fixture.png";
const testRecipient = { label: "worker/fixture", verify: () => {} };
const frame = {
  kind: "delegated_image_preview",
  path,
  mime: "image/png",
  revision: "1:2:3:4:5:6:7",
  source_sha256: "a".repeat(64),
  preview_sha256: createHash("sha256")
    .update(Buffer.from(png, "base64"))
    .digest("hex"),
  data: png,
};

function fixture(
  action: "accept" | "hidden" | "resized" | "abort",
  controller: AbortController,
  label = "worker/fixture",
) {
  const writes: string[] = [];
  let prompts = 0;
  const ui = {
    async custom(
      factory: (
        tui: unknown,
        theme: unknown,
        keys: unknown,
        done: (approved: boolean) => void,
      ) => {
        render(width: number): readonly string[];
        handleInput(data: string): void;
        dispose(): void;
      },
    ) {
      prompts++;
      const terminal = {
        rows: 30,
        columns: 90,
        write: (text: string) => writes.push(text),
      };
      const terminalSize = { terminal };
      let accepted: boolean | undefined;
      const component = factory(
        terminalSize,
        { fg: (_kind: string, text: string) => text },
        {
          matches: (key: string, binding: string) => binding.endsWith(key),
        },
        (approval) => {
          accepted = approval;
        },
      );
      try {
        if (action !== "hidden") {
          const lines = component.render(90);
          assert.ok(lines.some((line) => line.startsWith("\x1b_Ga=T,")));
          assert.ok(lines.some((line) => line.includes(label)));
        }
        if (action === "resized") terminal.rows = 10;
        if (action === "abort") controller.abort();
        component.handleInput("confirm");
        if (accepted === undefined) component.handleInput("cancel");
        return accepted;
      } finally {
        component.dispose();
      }
    },
  };
  return {
    ctx: { hasUI: true, mode: "tui", ui } as unknown as ExtensionContext,
    writes,
    prompts: () => prompts,
  };
}

async function withKitty(run: () => Promise<void>) {
  const previous = getCapabilities();
  setCapabilities({ ...previous, images: "kitty" });
  try {
    await run();
  } finally {
    setCapabilities(previous);
  }
}

test("only a visible PNG with the reviewed identity and bytes can be returned", () =>
  withKitty(async () => {
    for (const mode of ["accept", "hidden", "resized", "abort"] as const) {
      const controller = new AbortController();
      const host = fixture(mode, controller);
      let loads = 0;
      const result = await reviewDelegatedPng(
        host.ctx,
        path,
        path,
        testRecipient,
        controller.signal,
        async () => {},
        async () => {
          loads++;
          return frame;
        },
      );
      if (mode === "accept") {
        assert.ok(result);
        assert.deepEqual(Object.keys(result).sort(), ["discard", "take"]);
        assert.deepEqual(await result.take(controller.signal), frame);
        await assert.rejects(
          result.take(controller.signal),
          /no longer available/u,
        );
      } else assert.equal(result, undefined, mode);
      assert.equal(loads, mode === "accept" ? 3 : 1);
      assert.equal(host.prompts(), 1);
      assert.equal(host.writes.length, mode === "hidden" ? 0 : 1);
      if (mode !== "hidden") assert.match(host.writes[0]!, /a=d,d=I/i);
    }
  }));

test("PNG review refuses mismatches, changed previews, and a revoked recipient", () =>
  withKitty(async () => {
    const controller = new AbortController();
    const host = fixture("accept", controller);
    const run = (current: () => Promise<void>, load: () => Promise<unknown>) =>
      reviewDelegatedPng(
        host.ctx,
        path,
        path,
        testRecipient,
        controller.signal,
        current,
        load,
      );
    await assert.rejects(
      run(
        async () => {},
        async () => ({ ...frame, preview_sha256: "0".repeat(64) }),
      ),
      /Invalid secondary PNG/u,
    );
    assert.equal(host.prompts(), 0);
    let loads = 0;
    await assert.rejects(
      run(
        async () => {},
        async () =>
          ++loads === 1 ? frame : { ...frame, revision: "1:9:3:4:5:6:7" },
      ),
      /approved PNG changed/u,
    );
    await assert.rejects(
      run(
        async () => {
          if (host.prompts() === 2) throw new Error("Recipient revoked.");
        },
        async () => frame,
      ),
      /Recipient revoked/u,
    );
  }));

test("RPC and an unassigned PNG never open a review or load any bytes", () =>
  withKitty(async () => {
    const controller = new AbortController();
    const host = fixture("accept", controller);
    const noLoad = async () => assert.fail("must not load");
    assert.equal(
      await reviewDelegatedPng(
        { ...host.ctx, mode: "rpc" },
        path,
        path,
        testRecipient,
        controller.signal,
        async () => {},
        noLoad,
      ),
      undefined,
    );
    assert.equal(
      await reviewDelegatedPng(
        host.ctx,
        path,
        "other.png",
        testRecipient,
        controller.signal,
        async () => {},
        noLoad,
      ),
      undefined,
    );
    assert.equal(host.prompts(), 0);
  }));

test("one approved synthetic 1×1 PNG reaches only the local fixture without a resend", () =>
  withKitty(async () => {
    const imageUrl = "data:image/png;base64," + png;
    const packet = {
      model: "fixture-vision",
      stream: false,
      store: false,
      max_completion_tokens: 64,
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "Synthetic local transport fixture." },
            { type: "image_url", image_url: { url: imageUrl } },
          ],
        },
      ],
    };
    let packets = 0;
    let failure: unknown;
    const server = createServer(async (req, res) => {
      try {
        packets++;
        assert.equal(req.socket.localAddress, "127.0.0.1");
        assert.equal(req.url, "/chat/completions");
        assert.equal(req.method, "POST");
        assert.equal(req.headers.authorization, undefined);
        assert.deepEqual(
          JSON.parse(
            Buffer.concat(await Array.fromAsync(req)).toString("utf8"),
          ),
          packet,
        );
        res.writeHead(200, { "Content-Type": "application/json" }).end(
          JSON.stringify({
            model: packet.model,
            choices: [
              {
                finish_reason: "stop",
                message: { role: "assistant", content: "Synthetic receipt." },
              },
            ],
          }),
        );
      } catch (error) {
        failure ??= error;
        res.writeHead(400).end();
      }
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const address = server.address();
      assert.ok(
        address &&
          typeof address === "object" &&
          address.address === "127.0.0.1",
      );
      const origin = "http://127.0.0.1:" + address.port;
      const endpoint = secondaryEndpoint({
        HARMONY_SECONDARY_ENDPOINT: origin + "/chat/completions",
        HARMONY_SECONDARY_MODEL: packet.model,
      });
      const model: Model<"openai-completions"> = {
        id: packet.model,
        name: "Synthetic visual fixture",
        provider: "fixture",
        api: "openai-completions",
        baseUrl: origin,
        input: ["text", "image"],
        reasoning: false,
        contextWindow: 4096,
        maxTokens: 64,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      };
      const controller = new AbortController();
      const signal = controller.signal;
      const host = fixture("accept", controller, packet.model);
      const recipient = pinSecondaryPngRecipient(
        { getAll: () => [model] },
        endpoint,
        () => endpoint,
      );
      assert.ok(recipient);
      // This is the only payload allowed by the fixture: no filesystem input,
      // environment-selected recipient, provider credential or model tools.
      const reviewed = await reviewDelegatedPng(
        host.ctx,
        path,
        path,
        recipient,
        signal,
        async () => {},
        async () => frame,
      );
      assert.ok(reviewed);
      assert.equal((await reviewed.take(signal)).data, png);
      const bytes = Buffer.from(png, "base64");
      assert.equal(bytes.readUInt32BE(16), 1);
      assert.equal(bytes.readUInt32BE(20), 1);
      recipient.verify(signal);
      const reply = await requestBoundedCompletion(
        endpoint,
        JSON.stringify(packet),
        signal,
      );
      if (failure) throw failure;
      assert.deepEqual(parseReply(reply, packet.model), {
        kind: "answer",
        text: "Synthetic receipt.",
      });
      assert.equal(packets, 1);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }));

test("a PNG permit reserves its sole use before rechecking, even on failure", () =>
  withKitty(async () => {
    const controller = new AbortController();
    const host = fixture("accept", controller);
    const entered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    let loads = 0;
    const permit = await reviewDelegatedPng(
      host.ctx,
      path,
      path,
      testRecipient,
      controller.signal,
      async () => {},
      async () => {
        if (++loads === 3) {
          entered.resolve();
          await finish.promise;
        }
        return loads === 3
          ? { ...frame, source_sha256: "f".repeat(64) }
          : frame;
      },
    );
    assert.ok(permit);
    const original = assert.rejects(
      permit.take(controller.signal),
      /approved PNG changed/u,
    );
    await entered.promise;
    await assert.rejects(
      permit.take(controller.signal),
      /no longer available/u,
    );
    finish.resolve();
    await original;
    await assert.rejects(
      permit.take(controller.signal),
      /no longer available/u,
    );
    assert.equal(loads, 3);
  }));

test("a PNG permit cannot be taken after cancellation, recipient revocation or discard", () =>
  withKitty(async () => {
    for (const cause of ["cancelled", "revoked", "discarded"] as const) {
      const controller = new AbortController();
      const host = fixture("accept", controller);
      let valid = true;
      const recipient = {
        ...testRecipient,
        verify() {
          if (!valid) throw new Error("Recipient changed.");
        },
      };
      const permit = await reviewDelegatedPng(
        host.ctx,
        path,
        path,
        recipient,
        controller.signal,
        async () => {},
        async () => frame,
      );
      assert.ok(permit);
      if (cause === "cancelled") controller.abort();
      if (cause === "revoked") valid = false;
      if (cause === "discarded") permit.discard();
      await assert.rejects(
        permit.take(new AbortController().signal),
        /no longer available|Recipient changed/u,
        cause,
      );
      await assert.rejects(
        permit.take(new AbortController().signal),
        /no longer available/u,
        cause,
      );
    }
  }));

test("discarding a PNG permit aborts its in-flight local recheck", () =>
  withKitty(async () => {
    const controller = new AbortController();
    const host = fixture("accept", controller);
    const entered = Promise.withResolvers<AbortSignal>();
    let calls = 0;
    const permit = await reviewDelegatedPng(
      host.ctx,
      path,
      path,
      testRecipient,
      controller.signal,
      async () => {},
      async (signal) => {
        if (++calls !== 3) return frame;
        return new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          });
          entered.resolve(signal);
        });
      },
    );
    assert.ok(permit);
    const taking = assert.rejects(permit.take(new AbortController().signal), {
      name: "AbortError",
    });
    const active = await entered.promise;
    permit.discard();
    assert.equal(active.aborted, true);
    await taking;
    await assert.rejects(
      permit.take(new AbortController().signal),
      /no longer available/u,
    );
    assert.equal(calls, 3);
  }));

test("a launcher assigns one exact PNG per profile without granting text read", () => {
  const profile = {
    id: "visual",
    files: [],
    question: false,
    visual_path: "shots/preview.png",
  };
  const selection = secondarySelection(
    JSON.stringify([profile, { id: "report", files: [], question: false }]),
  );
  assert.ok(selection);
  assert.deepEqual(selectSecondary(selection, "visual", []), {
    id: "visual",
    question: false,
    visualPath: "shots/preview.png",
  });
  assert.equal(selectSecondary(selection, "report", []).visualPath, undefined);
  assert.throws(
    () => selectSecondary(selection, "visual", [profile.visual_path]),
    /not allowed/u,
  );
  for (const value of [
    "",
    ["one.png", "two.png"],
    "shots/*.png",
    "screens/../one.png",
    "/one.png",
    "shots\\one.png",
    "shots/.git/one.png",
    "shots/one.pdf",
    "shots/one.PNG",
  ]) {
    assert.equal(
      secondarySelection(JSON.stringify([{ ...profile, visual_path: value }])),
      undefined,
      JSON.stringify(value),
    );
  }
});

test("scoped PNG source binds path and project, strips saved grants and checks delivery again", async () => {
  const previous = {
    flag: process.env.HARMONY_SECONDARY_IMAGE_PREVIEW,
    binary: process.env.HARMONY_BIN,
  };
  const working: DelegationWorkspace = {
    root: "/fixture",
    cwd: "/fixture/sub",
    root_identity: ["1", "2"],
    cwd_identity: ["1", "3"],
  };
  let assigned: string | undefined = "shots/preview.png";
  let workspace = working;
  let v: "allow" | "deny" | "ask" = "allow";
  let dispatches = 0;
  let revokeOnReply = false;
  let moveDuringView = false;
  let revokeDefinitionDuringView = false;
  let definitionCurrent = true;
  const limits = { profile: "visual", deny: [] };
  const scope = {
    agent: "visual",
    path: assigned,
    workspace: working,
    policy: {
      limits,
      async verify() {
        if (!definitionCurrent)
          throw new Error("The secondary definition changed.");
      },
      async check(action: string, resources: readonly string[]) {
        assert.deepEqual(resources, [
          "sub",
          "sub/shots",
          "sub/shots/preview.png",
        ]);
        assert.deepEqual(
          JSON.parse(backendRules('{"saved":[{"fixture":true}]}')!).saved,
          [],
        );
        if (moveDuringView && action === "view")
          workspace = { ...working, cwd_identity: ["1", "4"] };
        if (revokeDefinitionDuringView && action === "view")
          definitionCurrent = false;
        return action === "view" ? v : ("allow" as const);
      },
    },
  };
  const install = () =>
    scopedVisualSource(
      {},
      scope,
      () => assigned,
      async () => workspace,
      async (operation, cwd, signal, options) => {
        dispatches++;
        assert.equal(operation, "read.delegated_image");
        assert.equal(cwd, working.cwd);
        assert.equal(signal?.aborted, false);
        assert.deepEqual(options?.params, {
          agent: "visual",
          path: "shots/preview.png",
          secondary: limits,
        });
        assert.deepEqual(
          JSON.parse(backendRules('{"saved":[{"fixture":true}]}')!).saved,
          [],
        );
        if (revokeOnReply) assigned = undefined;
        return { local: "fixture" };
      },
    );
  const signal = new AbortController().signal;
  try {
    process.env.HARMONY_BIN = process.execPath;
    process.env.HARMONY_SECONDARY_IMAGE_PREVIEW = "0";
    assert.equal(install(), undefined);
    process.env.HARMONY_SECONDARY_IMAGE_PREVIEW = "1";
    const load = install();
    assert.ok(load);
    assigned = "different.png";
    await assert.rejects(load(signal), /assignment changed/u);
    assigned = "shots/preview.png";
    workspace = { ...working, cwd_identity: ["1", "4"] };
    await assert.rejects(load(signal), /project changed/u);
    workspace = working;
    for (v of ["ask", "deny"] as const)
      await assert.rejects(load(signal), /requires View/u);
    assert.equal(dispatches, 0);
    v = "allow";
    moveDuringView = true;
    await assert.rejects(load(signal), /project changed/u);
    assert.equal(dispatches, 0);
    moveDuringView = false;
    workspace = working;
    revokeDefinitionDuringView = true;
    await assert.rejects(load(signal), /definition changed/u);
    assert.equal(dispatches, 0);
    revokeDefinitionDuringView = false;
    definitionCurrent = true;
    assert.deepEqual(await load(signal), { local: "fixture" });
    revokeOnReply = true;
    await assert.rejects(load(signal), /assignment changed/u);
    assert.equal(dispatches, 2);
  } finally {
    for (const [name, value] of [
      ["HARMONY_SECONDARY_IMAGE_PREVIEW", previous.flag],
      ["HARMONY_BIN", previous.binary],
    ]) {
      if (value === undefined) delete process.env[name!];
      else process.env[name!] = value;
    }
  }
});

test("assigned PNG preflight combines local policy, assignment identity and pinned recipient", () =>
  withKitty(async () => {
    const previous = {
      flag: process.env.HARMONY_SECONDARY_IMAGE_PREVIEW,
      binary: process.env.HARMONY_BIN,
    };
    try {
      process.env.HARMONY_SECONDARY_IMAGE_PREVIEW = "1";
      process.env.HARMONY_BIN = process.execPath;
      const workspace: DelegationWorkspace = {
        root: "/fixture",
        cwd: "/fixture",
        root_identity: ["1", "2"],
        cwd_identity: ["1", "2"],
      };
      const endpoint = secondaryEndpoint({
        HARMONY_SECONDARY_ENDPOINT:
          "https://fixture.invalid/v1/chat/completions",
        HARMONY_SECONDARY_MODEL: "visual-test",
      });
      const model: Model<"openai-completions"> = {
        id: endpoint.model,
        name: "Synthetic local model metadata",
        provider: "fixture",
        api: "openai-completions",
        baseUrl: "https://fixture.invalid/v1",
        input: ["text", "image"],
        reasoning: false,
        contextWindow: 4096,
        maxTokens: 64,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      };
      const controller = new AbortController();
      const host = fixture("accept", controller, model.id);
      let registry = [model];
      let activeAssignment = 1;
      let prepares = 0;
      let replaceDuringView = false;
      const ctx = {
        ...host.ctx,
        modelRegistry: {
          getAll: () => registry,
        } as ExtensionContext["modelRegistry"],
      };
      const compose = (mode = ctx.mode) =>
        reviewAssignedSecondaryPng(
          { ...ctx, mode },
          {},
          {
            agent: "fixture",
            path,
            workspace,
            endpoint,
            currentEndpoint: () => endpoint,
            currentPath: () => path,
            currentWorkspace: async () => workspace,
            async verifyAssignment() {
              if (activeAssignment !== 1)
                throw new Error("Assignment replaced.");
            },
            policy: {
              limits: { profile: "fixture", deny: [] },
              async verify() {},
              async check(action) {
                if (replaceDuringView && action === "view")
                  activeAssignment = 2;
                return "allow";
              },
            },
          },
          controller.signal,
          async () => {
            prepares++;
            return frame;
          },
        );

      registry = [{ ...model, input: ["text"] }];
      assert.equal(await compose(), undefined);
      assert.equal(prepares, 0);
      assert.equal(host.prompts(), 0);
      registry = [model];
      assert.equal(await compose("rpc"), undefined);
      replaceDuringView = true;
      await assert.rejects(compose(), /Assignment replaced/u);
      assert.equal(prepares, 0);
      assert.equal(host.prompts(), 0);
      replaceDuringView = false;
      activeAssignment = 1;
      const original = await compose();
      assert.ok(original);
      assert.equal(prepares, 2);
      assert.equal(host.prompts(), 1);
      assert.deepEqual(await original.take(controller.signal), frame);
      assert.equal(prepares, 3);
      const replaced = await compose();
      assert.ok(replaced);
      activeAssignment = 2; // Same path and recipient, but a different job.
      await assert.rejects(
        replaced.take(controller.signal),
        /Assignment replaced/u,
      );
      assert.equal(prepares, 5);
      activeAssignment = 1;
      const cancelled = await compose();
      assert.ok(cancelled);
      controller.abort();
      await assert.rejects(
        cancelled.take(new AbortController().signal),
        /no longer available/u,
      );
      assert.equal(prepares, 7);
    } finally {
      for (const [name, value] of [
        ["HARMONY_SECONDARY_IMAGE_PREVIEW", previous.flag],
        ["HARMONY_BIN", previous.binary],
      ]) {
        if (value === undefined) delete process.env[name!];
        else process.env[name!] = value;
      }
    }
  }));

// The strict Pi suite already requires the native backend and disallows skips.
const visualBackend =
  process.env.HARMONY_TEST_VISUAL_BACKEND || (piCli ? harmonyBin : undefined);
test.skipIf(!visualBackend)(
  "assigned PNG review uses the native backend and withholds a changed source",
  () =>
    withKitty(async () => {
      const project = await mkdtemp(join(tmpdir(), "harmony-png-review-"));
      const endpoint = secondaryEndpoint({
        HARMONY_SECONDARY_ENDPOINT:
          "https://fixture.invalid/v1/chat/completions",
        HARMONY_SECONDARY_MODEL: "visual-test",
      });
      const model: Model<"openai-completions"> = {
        id: endpoint.model,
        name: "Offline visual fixture",
        provider: "fixture",
        api: "openai-completions",
        baseUrl: "https://fixture.invalid/v1",
        input: ["text", "image"],
        reasoning: false,
        contextWindow: 4096,
        maxTokens: 64,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      };
      const env = {
        HARMONY_BIN: visualBackend!,
        HARMONY_SECONDARY_IMAGE_PREVIEW: "1",
        HARMONY_READ_ROOT: project,
        HARMONY_PERMISSION_RULES: JSON.stringify({
          profile: "primary",
          secondary_baseline: "baseline",
          profiles: {
            primary: [
              { action: "delegate", resource: "fixture", effect: "allow" },
            ],
            baseline: [
              { action: "read", resource: path, effect: "allow" },
              { action: "view", resource: path, effect: "allow" },
            ],
          },
        }),
      };
      const previous = Object.fromEntries(
        Object.keys(env).map((key) => [key, process.env[key]]),
      );
      const controller = new AbortController();
      const host = fixture("accept", controller, model.id);
      const ctx = {
        ...host.ctx,
        modelRegistry: {
          getAll: () => [model],
        } as ExtensionContext["modelRegistry"],
      };
      try {
        Object.assign(process.env, env);
        const capture = (signal: AbortSignal) =>
          delegationWorkspace(project, signal);
        const workspace = await capture(controller.signal);
        const bytes = execFileSync("/usr/bin/magick", [
          "-size",
          "16x16",
          "xc:teal",
          "png:-",
        ]);
        const target = join(project, path);
        await writeFile(target, bytes);
        const limits = { deny: [] };
        const compose = () =>
          reviewAssignedSecondaryPng(
            ctx,
            {},
            {
              agent: "fixture",
              path,
              workspace,
              endpoint,
              currentEndpoint: () => endpoint,
              currentPath: () => path,
              currentWorkspace: capture,
              async verifyAssignment() {},
              policy: {
                limits,
                async verify() {},
                async check(action, resources, signal) {
                  return parsePolicyDecision(
                    await request("permissions.check", project, signal, {
                      params: { action, resources, secondary: limits },
                    }),
                  ).effect;
                },
              },
            },
            controller.signal,
          );

        const reviewed = await compose();
        assert.ok(reviewed);
        const preview = await reviewed.take(controller.signal);
        assert.equal(preview.path, path);
        assert.equal(
          preview.source_sha256,
          createHash("sha256").update(bytes).digest("hex"),
        );
        assert.ok(host.writes.some((text) => /a=d,d=I/i.test(text)));
        const changed = await compose();
        assert.ok(changed);
        // Recreate the same bytes under a new inode: the prior approval binds the source revision, not just its hash.
        await writeFile(join(project, "replacement.png"), bytes);
        await rename(join(project, "replacement.png"), target);
        await assert.rejects(
          changed.take(controller.signal),
          /approved PNG changed/u,
        );
        const revoked = await compose();
        assert.ok(revoked);
        const denied = JSON.parse(env.HARMONY_PERMISSION_RULES);
        denied.profiles.baseline[1].effect = "deny";
        process.env.HARMONY_PERMISSION_RULES = JSON.stringify(denied);
        await assert.rejects(revoked.take(controller.signal), /requires View/u);
        assert.equal(host.prompts(), 3);
      } finally {
        controller.abort();
        for (const [key, value] of Object.entries(previous)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
        await rm(project, { recursive: true, force: true });
      }
    }),
  20000,
);
