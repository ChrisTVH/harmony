import { constants } from "node:fs";
import { open, stat } from "node:fs/promises";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { parseListing, parseSearch } from "../../discovery/schema.ts";
import { renderDiscovery } from "../../discovery/search.ts";
import { parsePatchSyntax } from "../../patch/schema.ts";
import { patchSyntaxError } from "../../patch/syntax-error.ts";
import { HarmonyError, request } from "../../transport/request.ts";
import { loadKey } from "../checkpoints/checkpoint-files.ts";
import { continuationRecords } from "./continuation-records.ts";
import {
  GrepEvidence,
  type ListEvidence,
  TaskInput,
  TaskResult,
  TaskSpec,
} from "./continuation-task.ts";

const GrepCapture = Type.Object(
  { ...GrepEvidence.properties, result: Type.Unknown() },
  { additionalProperties: false },
);

function discoveryFailure(error: unknown): string | undefined {
  if (!(error instanceof HarmonyError)) return;
  switch (error.code) {
    case "permission_required":
    case "permission_denied":
    case "sensitive_path":
      return "The current policy does not permit this discovery operation without approval.";
    case "workspace_required":
    case "stale_discovery":
    case "path_not_found":
    case "unsafe_path":
      return "The verified discovery workspace or source is unavailable.";
    case "invalid_request":
    case "invalid_pattern":
      return "Invalid discovery request or pattern.";
    case "limit_exceeded":
      return "The discovery operation exceeded its budget.";
  }
}

async function run(): Promise<void> {
  const input: unknown = JSON.parse(
    process.env.HARMONY_CONTINUATION_TASK ?? "null",
  );
  if (!Value.Check(TaskInput, input))
    throw new Error("Invalid continuation worker identity.");
  const dir = await open(
    "/proc/self/fd/3",
    constants.O_RDONLY | constants.O_DIRECTORY,
  );
  try {
    const info = await dir.stat({ bigint: true });
    if (
      info.uid !== BigInt(process.getuid?.() ?? -1) ||
      (info.mode & 0o777n) !== 0o700n
    )
      throw new Error("Unsafe continuation directory.");
    const store = continuationRecords(
      dir,
      await loadKey(dir, false),
      input.scope,
      input.job,
    );
    const spec = await store.read("task-" + input.step, false);
    if (!Value.Check(TaskSpec, spec) || Date.now() >= spec.expires)
      throw new Error("Invalid or expired continuation task.");
    if (
      (await store.read("backend-started-" + input.step, true)) !== undefined ||
      !(await store.write("backend-started-" + input.step, spec.operation))
    )
      return;
    if (process.cwd() !== "/")
      throw new Error("Continuation worker is not in its neutral directory.");
    const time = Math.min(5000, spec.expires - Date.now());
    if (time <= 0) return;
    const bounded = (text: string): string =>
      new TextDecoder().decode(Buffer.from(text).subarray(0, 4000), {
        stream: true,
      });
    let outcome: { ok: true; value: string } | { ok: false; message: string };
    let paths: string[] | undefined;
    let page: ListEvidence | undefined;
    let base: string | undefined;
    let grep: import("./continuation-task.ts").GrepEvidence | undefined;
    if ("name" in spec.request) {
      const discovery = spec.workspace;
      if (
        !discovery ||
        discovery.cwd !== spec.cwd ||
        discovery.cwd_dev !== spec.dev ||
        discovery.cwd_ino !== spec.ino
      ) {
        throw new Error("Missing verified discovery workspace.");
      }
      try {
        if (spec.request.name === "harmony_find") {
          const args = spec.request.args;
          const found = parseSearch(
            "fs.find",
            await request("fs.find", "/", AbortSignal.timeout(time), {
              params: args,
              timeoutMs: time,
              discovery,
            }),
            args,
          );
          if (!("paths" in found))
            throw new Error("Invalid detached search response.");
          base =
            args.path
              .split("/")
              .filter((part) => part && part !== ".")
              .join("/") || ".";
          paths = [...found.paths];
          while (
            Buffer.byteLength(renderDiscovery({ paths, truncated: true })) >
            4000
          )
            paths.pop();
          outcome = {
            ok: true,
            value: renderDiscovery({
              paths,
              truncated: found.truncated || paths.length < found.paths.length,
            }),
          };
        } else if (spec.request.name === "harmony_grep") {
          const args = spec.request.args;
          const captured = await request(
            "fs.grep_capture",
            "/",
            AbortSignal.timeout(time),
            { params: args, timeoutMs: time, discovery },
          );
          if (!Value.Check(GrepCapture, captured))
            throw new Error("Invalid detached excerpt evidence.");
          const result = parseSearch("fs.grep", captured.result, args);
          if (!("matches" in result))
            throw new Error("Invalid detached text search result.");
          const matches = [...result.matches];
          const render = () =>
            renderDiscovery({
              ...result,
              matches,
              truncated:
                result.truncated || matches.length < result.matches.length,
            });
          while (Buffer.byteLength(render()) > 4000 && matches.length)
            matches.pop();
          const retained = new Set(matches.map((match) => match.path));
          const sources = captured.sources.filter((source) =>
            retained.has(source.path),
          );
          if (
            new Set(sources.map((source) => source.path)).size !==
              retained.size ||
            sources.length !== retained.size
          ) {
            throw new Error("Missing or duplicated excerpt revision.");
          }
          grep = { base: captured.base, sources };
          outcome = { ok: true, value: render() };
        } else {
          const args = spec.request.args;
          const listing = parseListing(
            await request("fs.list", "/", AbortSignal.timeout(time), {
              params: args,
              timeoutMs: time,
              discovery,
            }),
            args,
          );
          const entries = [...listing.entries];
          let value = renderDiscovery(listing);
          while (Buffer.byteLength(value) > 4000 && entries.length > 1) {
            entries.pop();
            value = renderDiscovery({
              ...listing,
              entries,
              next_after: entries.at(-1)?.name ?? null,
            });
          }
          if (Buffer.byteLength(value) > 4000)
            throw new Error(
              "The bounded directory page cannot be represented.",
            );
          page = {
            path: listing.path,
            names: entries.map((entry) => entry.name),
          };
          outcome = { ok: true, value };
        }
      } catch (error) {
        const message = discoveryFailure(error);
        if (message === undefined) throw error;
        outcome = { ok: false, message };
      }
    } else {
      const actual = await stat(spec.cwd, { bigint: true });
      if (String(actual.dev) !== spec.dev || String(actual.ino) !== spec.ino) {
        throw new Error("Continuation workspace changed.");
      }
      try {
        const syntax = parsePatchSyntax(
          await request("patch.check_syntax", "/", AbortSignal.timeout(time), {
            params: spec.request,
            timeoutMs: time,
          }),
        );
        outcome = {
          ok: true,
          value: bounded(
            "Syntax check only. No files were checked or changed.\n" +
              JSON.stringify(syntax),
          ),
        };
      } catch (error) {
        const message = patchSyntaxError(error);
        if (message === undefined) throw error;
        outcome = { ok: false, message: bounded(message) };
      }
    }
    const result = {
      operation: spec.operation,
      at: Date.now(),
      outcome,
      ...(paths ? { paths } : {}),
      ...(base ? { base } : {}),
      ...(page ? { page } : {}),
      ...(grep ? { grep } : {}),
    };
    if (Date.now() < spec.expires && Value.Check(TaskResult, result))
      await store.write("task-result-" + input.step, result);
  } finally {
    await dir.close();
  }
}

await run().catch(() => {
  process.exitCode = 1;
});
