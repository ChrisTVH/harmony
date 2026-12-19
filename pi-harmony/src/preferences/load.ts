import { realpathSync, statSync } from "node:fs";
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { delimiter, isAbsolute } from "node:path";
import { parsePreferences, type PreferenceSnapshot } from "./schema.ts";

const MAX_OUTPUT = 32_768;
type Flag =
  | "--operator-init-preferences"
  | "--operator-preferences"
  | "--operator-edit-preferences";

function location() {
  const binary = process.env.HARMONY_BIN;
  const home = homedir();
  const path =
    (process.env.PATH ?? "")
      .split(delimiter)
      .filter(isAbsolute)
      .join(delimiter) || "/usr/bin:/bin";
  if (!isAbsolute(home) || (binary !== undefined && !isAbsolute(binary)))
    return;
  return { binary, home, path };
}

async function request(
  flag: Flag,
  input?: object,
  signal?: AbortSignal,
  launch = location(),
): Promise<unknown> {
  if (signal?.aborted || !launch) return;
  const { binary, home, path } = launch;
  const timer = AbortSignal.timeout(3000);
  const active = signal ? AbortSignal.any([timer, signal]) : timer;
  try {
    if (input && typeof Bun !== "undefined") {
      // The Node-compatible subprocess pipe can deliver EOF before
      // Bun writes this one-shot request. Supply stdin when spawning.
      const child = Bun.spawn([binary ?? "harmony", flag], {
        cwd: "/",
        env: { HOME: home, PATH: path },
        stdin: new Blob([JSON.stringify(input)]),
        stdout: "pipe",
        stderr: "ignore",
        signal: active,
        killSignal: "SIGKILL",
      });
      const reader = child.stdout.getReader();
      const chunks: Uint8Array[] = [];
      let bytes = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          bytes += value.byteLength;
          if (bytes > MAX_OUTPUT) {
            child.kill("SIGKILL");
            return;
          }
          chunks.push(value);
        }
        if ((await child.exited) !== 0 || active.aborted) return;
        return JSON.parse(
          new TextDecoder("utf-8", { fatal: true }).decode(
            Buffer.concat(chunks, bytes),
          ),
        );
      } finally {
        reader.releaseLock();
      }
    }
    return await new Promise((resolve) => {
      const child = spawn(binary ?? "harmony", [flag], {
        cwd: "/",
        env: { HOME: home, PATH: path },
        stdio: [input ? "pipe" : "ignore", "pipe", "ignore"],
        signal: active,
        killSignal: "SIGKILL",
      });
      let bytes = 0;
      const chunks: Buffer[] = [];
      child.once("error", () => resolve(undefined));
      child.stdin?.on("error", () => {});
      if (input) child.stdin?.end(JSON.stringify(input));
      child.stdout!.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > MAX_OUTPUT) child.kill("SIGKILL");
        else chunks.push(chunk);
      });
      child.once("close", (code) => {
        if (code !== 0 || bytes > MAX_OUTPUT) {
          resolve(undefined);
          return;
        }
        try {
          resolve(
            JSON.parse(
              new TextDecoder("utf-8", { fatal: true }).decode(
                Buffer.concat(chunks),
              ),
            ),
          );
        } catch {
          resolve(undefined);
        }
      });
    });
  } catch {
    return undefined;
  }
}

export async function loadPreferences(
  initialize = false,
): Promise<PreferenceSnapshot> {
  return parsePreferences(
    await request(
      initialize ? "--operator-init-preferences" : "--operator-preferences",
    ),
  );
}

function object(data: unknown): Record<string, unknown> | undefined {
  return data && typeof data === "object" && !Array.isArray(data)
    ? (data as Record<string, unknown>)
    : undefined;
}

export type EditablePreferences = {
  snapshot: PreferenceSnapshot;
  revision: string;
};
/** Operator edits never switch credentials, homes, or executable while a dialog is open. */
export function bindPreferenceEditor() {
  const launch = location();
  if (!launch?.binary) return;
  try {
    const selected = launch.binary;
    const binary = realpathSync(selected);
    const original = statSync(binary, { bigint: true });
    if (!original.isFile()) return;
    const fixed = { ...launch, binary };
    const current = () => {
      if (homedir() !== launch.home || process.env.HARMONY_BIN !== selected)
        return false;
      try {
        const actual = statSync(selected, { bigint: true });
        return (
          actual.dev === original.dev &&
          actual.ino === original.ino &&
          actual.ctimeNs === original.ctimeNs &&
          realpathSync(selected) === binary
        );
      } catch {
        return false;
      }
    };
    return {
      current,
      async inspect(
        signal?: AbortSignal,
      ): Promise<EditablePreferences | undefined> {
        if (!current()) return;
        const data = object(
          await request(
            "--operator-edit-preferences",
            { op: "inspect" },
            signal,
            fixed,
          ),
        );
        if (
          !current() ||
          data?.ok !== true ||
          typeof data.revision !== "string" ||
          !/^[0-9a-f:-]{1,160}$/u.test(data.revision)
        )
          return;
        const snapshot = parsePreferences(data.snapshot);
        if (snapshot.source === "file")
          return { snapshot, revision: data.revision };
      },
      async save(
        revision: string,
        field: string,
        value: boolean | number | string,
        signal?: AbortSignal,
      ): Promise<"saved" | "changed" | "unverified"> {
        if (!current()) return "changed";
        const data = object(
          await request(
            "--operator-edit-preferences",
            { op: "save", revision, field, value },
            signal,
            fixed,
          ),
        );
        return data?.ok === true
          ? "saved"
          : object(data?.diagnostic)?.code === "changed"
            ? "changed"
            : "unverified";
      },
    };
  } catch {
    return undefined;
  }
}
