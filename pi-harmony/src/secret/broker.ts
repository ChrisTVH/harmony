import { spawn } from "node:child_process";
import { isAbsolute } from "node:path";
import type { ChildProcessByStdio } from "node:child_process";
import type { Readable, Writable } from "node:stream";

const bootstrap = [
  "import fcntl, hashlib, hmac, os, stat, sys",
  "path, expected, *args = sys.argv[1:]",
  "with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as source:",
  "    if not stat.S_ISREG(os.fstat(source.fileno()).st_mode): sys.exit(1)",
  "    fd = os.memfd_create('harmony-verified-secret-broker', os.MFD_ALLOW_SEALING)",
  "    with os.fdopen(os.dup(fd), 'wb') as sealed:",
  "        digest = hashlib.sha256()",
  "        total = 0",
  "        while block := source.read(1048576):",
  "            total += len(block)",
  "            if total > 268435456: sys.exit(1)",
  "            digest.update(block)",
  "            sealed.write(block)",
  "    if not hmac.compare_digest(digest.hexdigest(), expected): sys.exit(1)",
  "    os.fchmod(fd, 0o500)",
  "    fcntl.fcntl(fd, fcntl.F_ADD_SEALS, fcntl.F_SEAL_WRITE | fcntl.F_SEAL_GROW | fcntl.F_SEAL_SHRINK | fcntl.F_SEAL_SEAL)",
  "    env = {key: os.environ[key] for key in ['HARMONY_PERMISSION_RULES'] if key in os.environ}",
  "    os.execve(fd, [path, *args], env)",
].join("\n");

export interface BrokerTarget {
  path: string;
  identity: string;
}

export function brokerTarget(): BrokerTarget {
  const path = process.env.HARMONY_BIN;
  const identity = process.env.HARMONY_SECRET_BROKER_SHA256;
  if (
    !path ||
    !isAbsolute(path) ||
    !identity ||
    !/^[a-f0-9]{64}$/.test(identity)
  ) {
    throw new Error(
      "Secret requires a broker pinned by the operator at launch.",
    );
  }
  if (
    process.env.HARMONY_TERMINAL_TRUSTED === "1" &&
    process.env.HARMONY_TERMINAL_MODE !== "isolated"
  ) {
    throw new Error(
      "Secret is unavailable beside a trusted, unisolated terminal.",
    );
  }
  return { path, identity };
}

export function brokerMatches(target: BrokerTarget): boolean {
  try {
    const actual = brokerTarget();
    return target.path === actual.path && target.identity === actual.identity;
  } catch {
    return false;
  }
}

export function startBroker(
  target: BrokerTarget,
  args: readonly string[],
  signal?: AbortSignal,
): BrokerProcess {
  return startVerified(target, args, "/", {}, signal);
}

export function startAuthorityBroker(
  cwd: string,
  rules: string | undefined,
  signal?: AbortSignal,
): BrokerProcess {
  return startVerified(
    brokerTarget(),
    [],
    cwd,
    { HARMONY_PERMISSION_RULES: rules },
    signal,
  );
}

type BrokerProcess = ChildProcessByStdio<Writable, Readable, null>;

function startVerified(
  target: BrokerTarget,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): BrokerProcess {
  const current = brokerTarget();
  if (current.path !== target.path || current.identity !== target.identity)
    throw new Error("Secret broker changed.");
  return spawn(
    "/usr/bin/python3",
    ["-I", "-S", "-c", bootstrap, target.path, target.identity, ...args],
    {
      cwd,
      env,
      stdio: ["pipe", "pipe", "ignore"],
      ...(signal && { signal, killSignal: "SIGKILL" as const }),
    },
  );
}
