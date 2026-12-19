import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";

export function pinBackend(binary: string, native = false): () => void {
  const path = realpathSync(binary);
  const fd = openSync(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const initial = fstatSync(fd, { bigint: true });
    const header = Buffer.alloc(4);
    if (!initial.isFile())
      throw new Error("The Harmony backend must be a regular file.");
    if (
      native &&
      (readSync(fd, header, 0, header.length, 0) !== header.length ||
        !header.equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46])))
    ) {
      throw new Error(
        "This Code Mode operation requires an absolute native Harmony executable, not a launch script.",
      );
    }
    return () => {
      const current = statSync(path, { bigint: true });
      if (
        process.env.HARMONY_BIN !== binary ||
        realpathSync(binary) !== path ||
        current.dev !== initial.dev ||
        current.ino !== initial.ino ||
        current.ctimeNs !== initial.ctimeNs
      ) {
        throw new Error(
          "The Harmony executable changed; request a new review.",
        );
      }
    };
  } finally {
    closeSync(fd);
  }
}

export function verifyNativeBinary(binary: string): () => void {
  return pinBackend(binary, true);
}
