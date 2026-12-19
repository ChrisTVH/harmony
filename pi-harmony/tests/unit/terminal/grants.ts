import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "bun:test";
import { grantStore } from "../../../src/permissions/store.ts";
import {
  supportsTerminalSavedReview,
  terminalGrant,
} from "../../../src/terminal/grants.ts";
import type { parseTerminalReview } from "../../../src/terminal/schema.ts";

test("system Terminal grants are exact, revocable and retain no command or provider data", async () => {
  const temp = await mkdtemp(join(tmpdir(), "harmony-terminal-grant-"));
  try {
    const project = join(temp, "project");
    const subdirectory = join(project, "nested");
    const backend = join(temp, "backend");
    await mkdir(subdirectory, { recursive: true });
    await writeFile(backend, "fixture");
    const review: ReturnType<typeof parseTerminalReview> = {
      ticket: "a-b-review-1",
      cwd: project,
      command: "printf synthetic-private-command",
      tty: false,
      shell: "sh",
      timeout_ms: 500,
      review_required: false,
      isolation: {
        mode: "bubblewrap-v1",
        files: [],
        scratch: { path: "/tmp/harmony", tmpfs_bytes: 32 * 1024 * 1024 },
        toolchain: "system",
      },
    };
    const scope = {
      backend,
      project,
      foreground: true,
      waitMs: 500,
      rules: '{"profile":"primary"}',
      review,
      destination: {
        provider: "example",
        id: "sample",
        api: "openai-completions",
        baseUrl: "https://example.invalid/synthetic-private-route",
      },
    };
    const grant = terminalGrant(scope);
    assert.ok(grant);
    assert.ok(grant.label.startsWith("Terminal " + grant.key.slice(0, 12)));
    assert.doesNotMatch(JSON.stringify(grant), /synthetic-private/u);
    assert.equal(
      terminalGrant({ ...scope, review: { ...review, ticket: "c-d-review-2" } })
        ?.key,
      grant.key,
    );
    const changed = [
      { ...scope, waitMs: 501 },
      {
        ...scope,
        review: {
          ...review,
          isolation: {
            ...review.isolation!,
            home_tools: { bun: "a".repeat(64) },
          },
        },
      },
      { ...scope, rules: '{"profile":"another"}' },
      { ...scope, destination: { ...scope.destination, id: "another" } },
      { ...scope, review: { ...review, command: "printf another" } },
      { ...scope, review: { ...review, timeout_ms: 501 } },
      { ...scope, review: { ...review, cwd: subdirectory } },
      { ...scope, review: { ...review, shell: "bash" as const } },
      {
        ...scope,
        review: {
          ...review,
          isolation: { ...review.isolation!, files: ["fixture.txt"] },
        },
      },
    ];
    for (const request of changed) {
      const candidate = terminalGrant(request);
      assert.ok(candidate);
      assert.notEqual(candidate.key, grant.key);
    }
    for (const denied of [
      { ...scope, foreground: false },
      {
        ...scope,
        review: {
          ...review,
          isolation: {
            ...review.isolation!,
            network_origins: ["https://example.org"],
          },
        },
      },
      { ...scope, review: { ...review, tty: true } },
      { ...scope, review: { ...review, review_required: true } },
      { ...scope, review: { ...review, review_required: undefined } },
      { ...scope, review: { ...review, isolation: undefined } },
      {
        ...scope,
        review: {
          ...review,
          isolation: { ...review.isolation!, toolchain: undefined },
        },
      },
      {
        ...scope,
        review: {
          ...review,
          isolation: { ...review.isolation!, stdout_capture: true as const },
        },
      },
      {
        ...scope,
        review: {
          ...review,
          isolation: {
            ...review.isolation!,
            imports: [
              { path: "fixture.txt", bytes: 4, sha256: "0".repeat(64) },
            ],
          },
        },
      },
    ])
      assert.equal(terminalGrant(denied), undefined);

    const store = grantStore(temp);
    store.save(grant.key, grant.label);
    assert.equal(grantStore(temp).has(grant.key), true);
    assert.equal(grantStore(temp).list()[0]?.key, grant.key);
    assert.equal(store.revoke(grant.key), true);
    assert.equal(grantStore(temp).has(grant.key), false);
    await writeFile(backend, "changed fixture");
    assert.notEqual(terminalGrant(scope)?.key, grant.key);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test("Terminal saved reviews require current backend support", () => {
  assert.equal(supportsTerminalSavedReview({}), false);
  assert.equal(
    supportsTerminalSavedReview({ terminal_toolchain: "system-v1" }),
    false,
  );
  assert.equal(
    supportsTerminalSavedReview({ terminal_saved_review: "fresh-review-v1" }),
    true,
  );
});
