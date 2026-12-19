import {
  backendRules,
  rulesWithoutSavedGrants,
} from "../codemode/authority.ts";
import { spawn } from "node:child_process";
import { isAbsolute } from "node:path";
import { startAuthorityBroker } from "../secret/broker.ts";

import {
  decodeResponse,
  encodeRequest,
  MAX_LINE_BYTES,
  RESPONSE_TOO_LARGE,
  responseError,
} from "./frame.ts";
export { HarmonyError } from "./frame.ts";
export class MutationOutcomeUnknown extends Error {}
// A fresh process handles one request; the caller's ID is only needed locally.
const WIRE_ID = "harmony-pi";

interface RequestFields {
  id?: string;
  params?: unknown;
}
export interface DiscoveryScope {
  path: string;
  home: string;
  dev: string;
  ino: string;
  cwd: string;
  cwd_dev: string;
  cwd_ino: string;
  secondary_list?: {
    agent: string;
    limits: {
      profile?: string;
      deny: readonly { action: string; resource: string }[];
    };
    directories: readonly string[];
    recursive?: true;
  };
}
type RequestOptions = RequestFields &
  (
    | { lifecycle?: "read"; timeoutMs?: number; discovery?: DiscoveryScope }
    | { lifecycle: "mutation"; timeoutMs?: never; discovery?: never }
  );

export function request(
  operation: string,
  cwd: string,
  signal?: AbortSignal,
  options: RequestOptions = {},
): Promise<unknown> {
  return exchange(operation, cwd, signal, options, "tool");
}

export function requestSecretAuthority(
  operation: "capabilities" | "permissions.check",
  cwd: string,
  signal?: AbortSignal,
  params?: unknown,
): Promise<unknown> {
  return exchange(operation, cwd, signal, { params }, "secret-authority");
}

export function requestLocalGoal(
  operation: "goal" | "goal.scope",
  params: unknown,
  cwd: string,
  signal?: AbortSignal,
  mutate = false,
): Promise<unknown> {
  return exchange(
    operation,
    cwd,
    signal,
    mutate ? { lifecycle: "mutation", params } : { params },
    "goal",
  );
}

export function requestPatchSnapshots(
  operation:
    "patch.snapshot.apply" | "patch.snapshot.preview" | "patch.snapshot.undo",
  cwd: string,
  signal: AbortSignal | undefined,
  params: object,
): Promise<unknown> {
  return exchange(
    operation,
    cwd,
    signal,
    operation === "patch.snapshot.preview"
      ? { params, timeoutMs: 16_000 }
      : { params, lifecycle: "mutation" },
    "patch-snapshots",
  );
}

function exchange(
  operation: string,
  cwd: string,
  signal: AbortSignal | undefined,
  options: RequestOptions,
  channel: "tool" | "goal" | "secret-authority" | "patch-snapshots",
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const id = options.id ?? "harmony-pi";
    if (signal?.aborted) {
      reject(new DOMException("Harmony request cancelled.", "AbortError"));
      return;
    }
    const payload = encodeRequest(
      WIRE_ID,
      operation,
      options.params,
      process.env.HARMONY_PERMISSION_RULES !== undefined,
      "Harmony",
      id,
    );
    // After spawning, a mutation must not be killed on cancellation,
    // timeout, or overflow. Its caller must get a result or an explicit
    // unknown-outcome diagnostic.
    const mutation = options.lifecycle === "mutation";
    const deadline = mutation
      ? undefined
      : AbortSignal.timeout(options.timeoutMs ?? 5000);
    const unknownOutcome = (reason: string) =>
      new MutationOutcomeUnknown(
        `${reason} ${channel === "goal" ? "Goal outcome is unknown; inspect the record before retrying." : "Patch outcome is unknown; verify the workspace before retrying."}`,
      );
    const binary = process.env.HARMONY_BIN;
    const discovery = options.discovery;
    if (discovery && (!binary || !isAbsolute(binary))) {
      reject(new Error("Scoped discovery requires an absolute HARMONY_BIN."));
      return;
    }
    const active =
      deadline && (signal ? AbortSignal.any([signal, deadline]) : deadline);
    const child =
      channel === "secret-authority"
        ? startAuthorityBroker(
            cwd,
            backendRules(process.env.HARMONY_PERMISSION_RULES),
            active,
          )
        : spawn(
            binary || "harmony",
            channel === "goal"
              ? ["--operator-goals"]
              : channel === "patch-snapshots"
                ? ["--operator-patch-snapshots"]
                : [],
            {
              cwd: discovery ? "/" : cwd,
              env: {
                ...(!discovery && process.env),
                ...(discovery && {
                  HOME: discovery.home,
                  HARMONY_READ_ROOT: discovery.path,
                  HARMONY_REQUIRE_READ_ROOT: "1",
                }),
                HARMONY_DISCOVERY_SCOPE: discovery
                  ? JSON.stringify({
                      cwd: discovery.cwd,
                      dev: discovery.dev,
                      ino: discovery.ino,
                      cwd_dev: discovery.cwd_dev,
                      cwd_ino: discovery.cwd_ino,
                      ...(discovery.secondary_list
                        ? { secondary_list: discovery.secondary_list }
                        : {}),
                    })
                  : undefined,
                HARMONY_PERMISSION_RULES: discovery
                  ? rulesWithoutSavedGrants(
                      process.env.HARMONY_PERMISSION_RULES,
                    )
                  : backendRules(process.env.HARMONY_PERMISSION_RULES),
                HARMONY_SECONDARY_TOKEN: undefined,
                HARMONY_TERMINAL_MODE: "disabled",
                HARMONY_TERMINAL_TRUSTED: "0",
              },
              ...(active && { signal: active, killSignal: "SIGKILL" as const }),
              stdio: ["pipe", "pipe", "ignore"],
            },
          );
    const chunks: Buffer[] = [];
    let bytes = 0;
    child.stdout.on("data", (chunk: Buffer) => {
      if (bytes > MAX_LINE_BYTES + 1) return;
      bytes += chunk.length;
      if (bytes > MAX_LINE_BYTES + 1) {
        if (!mutation) {
          reject(new Error(RESPONSE_TOO_LARGE));
          child.kill("SIGKILL");
        }
        return;
      }
      chunks.push(chunk);
    });
    child.once("error", (error) => {
      if (deadline?.aborted) reject(new Error("Harmony request timed out."));
      else if (!mutation && signal?.aborted)
        reject(new DOMException("Harmony request cancelled.", "AbortError"));
      else reject(error);
    });
    // A child that exits before reading its request may close stdin. `close` reports the result.
    child.stdin.once("error", () => {});
    child.once("close", (code) => {
      if (code !== 0) {
        const reason = `Harmony exited with code ${code}.`;
        reject(mutation ? unknownOutcome(reason) : new Error(reason));
        return;
      }
      if (bytes > MAX_LINE_BYTES + 1) {
        reject(
          mutation
            ? unknownOutcome(RESPONSE_TOO_LARGE)
            : new Error(RESPONSE_TOO_LARGE),
        );
        return;
      }
      const frame = Buffer.concat(chunks);
      const lineBytes =
        frame[frame.length - 1] === 10 ? frame.subarray(0, -1) : frame;
      const response = decodeResponse(lineBytes, WIRE_ID);
      switch (response.status) {
        case "ok":
          resolve(response.result);
          break;
        case "error":
          reject(responseError(id, response.error));
          break;
        case "oversized":
          reject(
            mutation
              ? unknownOutcome(RESPONSE_TOO_LARGE)
              : new Error(RESPONSE_TOO_LARGE),
          );
          break;
        case "invalid": {
          const reason = "Invalid Harmony response.";
          reject(mutation ? unknownOutcome(reason) : new Error(reason));
          break;
        }
      }
    });
    child.stdin.end(payload);
  });
}
