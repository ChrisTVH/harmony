import { lstat, rm } from "node:fs/promises";
import { isAbsolute } from "node:path";
import {
  anchored,
  withOperatorDirectory,
} from "../../agents/operator-files.ts";
import { digest } from "./checkpoint-files.ts";

export function codeModeSessionKey(id: string, path: string): string {
  return digest(JSON.stringify([id, path]));
}

/** Call only after definitive deletion, inside the exclusive session writer guard. */
export async function removeCodeModeSessionState(
  home: string,
  id: string,
  originalPath: string,
): Promise<void> {
  if (!id || !isAbsolute(originalPath))
    throw new Error("Missing deleted session identity.");
  try {
    await lstat(originalPath);
    throw new Error("The original session still exists.");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const key = codeModeSessionKey(id, originalPath);
  const prefix = [".pi", "harmony", "codemode"];
  for (const store of ["lexical", "continuations"]) {
    await withOperatorDirectory(
      home,
      [...prefix, store],
      true,
      async (parent) => {
        await withOperatorDirectory(
          home,
          [...prefix, store, key],
          true,
          async (state) => {
            const fromHandle = await state.stat({ bigint: true });
            const path = anchored(parent, key);
            const fromName = await lstat(path, { bigint: true });
            if (
              !fromName.isDirectory() ||
              fromName.dev !== fromHandle.dev ||
              fromName.ino !== fromHandle.ino ||
              (fromHandle.mode & 0o777n) !== 0o700n
            )
              throw new Error(
                "Code Mode session storage changed or is not private.",
              );
            await rm(path, { recursive: true, force: false });
            await parent.sync();
          },
        );
      },
    );
  }
}
