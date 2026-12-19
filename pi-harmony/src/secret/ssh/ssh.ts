import { brokerTarget, startBroker } from "../broker.ts";
import { isIP } from "node:net";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { enterSecret } from "../dialog.ts";
import { commandPipe, type CommandPipe } from "./command-pipe.ts";

export interface SshDestination {
  endpoint: string;
  user: string;
}
export interface SshTarget extends SshDestination {
  pin: string;
  resource: string;
}
export type SshOutcome =
  | "declined"
  | "verified"
  | "rejected"
  | "cancelled"
  | "unavailable"
  | "host-mismatch"
  | "policy-denied"
  | "connect-failed"
  | "handshake-failed";

export function sshProposalEnabled(): boolean {
  return (
    process.env.HARMONY_SECRET_SSH === "1" &&
    process.env.HARMONY_SECRET_SSH_PROPOSED === "1" &&
    Boolean(process.env.HARMONY_PERMISSION_RULES)
  );
}

export function validSshDestination({
  endpoint,
  user,
}: SshDestination): boolean {
  if (!/^[A-Za-z0-9_.-]{1,64}$/.test(user)) return false;
  const match = /^(?:\[([0-9A-Fa-f:.]+)\]|([0-9.]+)):([1-9][0-9]{0,4})$/.exec(
    endpoint,
  );
  const ip = match?.[1] ?? match?.[2];
  return Boolean(
    ip && match && isIP(ip) === (match[1] ? 6 : 4) && Number(match[3]) <= 65535,
  );
}

export function sshTarget(
  destination: SshDestination,
  pin: string,
): SshTarget | undefined {
  if (!validSshDestination(destination) || !/^[0-9a-f]{64}$/.test(pin)) return;
  const { endpoint, user } = destination;
  return { endpoint, user, pin, resource: `${user}@${endpoint}#${pin}` };
}

export function configuredSsh(): SshTarget | undefined {
  const endpoint = process.env.HARMONY_SECRET_SSH_ENDPOINT;
  const user = process.env.HARMONY_SECRET_SSH_USER;
  const pin = process.env.HARMONY_SECRET_SSH_SHA256;
  if (process.env.HARMONY_SECRET_SSH !== "1" || !endpoint || !user || !pin)
    return;
  return sshTarget({ endpoint, user }, pin);
}

export function sshEndpointKey({ endpoint }: SshDestination): string {
  const url = new URL("ssh://" + endpoint);
  return url.host;
}

export function sshLabel(target: SshTarget): string {
  return `${target.user}@${target.endpoint}\nHost key: SHA256:${Buffer.from(target.pin, "hex").toString("base64").replace(/=$/, "")}`;
}

export async function authenticateSsh(
  ctx: Pick<ExtensionContext, "ui">,
  target: SshDestination,
  pin: string | undefined,
  binary: ReturnType<typeof brokerTarget>,
  signal: AbortSignal,
  authorize: (pin: string, signal: AbortSignal) => Promise<boolean>,
  reviewHost: (pin: string, signal: AbortSignal) => Promise<boolean>,
  trustHost: (pin: string) => void,
  retain?: {
    commands: readonly string[];
    listDirectories: boolean;
    flexible: boolean;
    take: (pipe: CommandPipe, pin: string) => void;
  },
): Promise<SshOutcome> {
  if (signal.aborted) return "cancelled";
  const actual = brokerTarget();
  if (actual.path !== binary.path || actual.identity !== binary.identity)
    return "unavailable";
  const ended = new AbortController();
  const active = AbortSignal.any([ended.signal, signal]);
  const ready = Promise.withResolvers<boolean>();
  const greeting = Promise.withResolvers<
    { kind: "closed" | "ready" } | { kind: "host-key"; pin: string }
  >();
  const result = Promise.withResolvers<SshOutcome>();
  const access = retain?.listDirectories
    ? retain.flexible
      ? "list-exec"
      : "list"
    : retain?.flexible
      ? "exec"
      : "fixed";
  const child = startBroker(binary, [
    retain ? "--operator-secret-ssh-scoped-session" : "--operator-secret-ssh",
    target.endpoint,
    target.user,
    pin ?? "discover",
    ...(retain ? [access, ...retain.commands] : []),
  ]);
  let transferred = false;
  let authenticated = false;
  let final: SshOutcome = "unavailable";
  let seenReady = false;
  let seenHostKey = false;
  let approvedPin: string | undefined = pin;
  let sent = false;
  let terminal = false;
  let line = "";
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const stop = (): void => {
    child.kill("SIGKILL");
  };
  signal.addEventListener("abort", stop, { once: true });
  if (signal.aborted) stop();
  const clearDeadline = (): void => {
    clearTimeout(deadline);
    deadline = undefined;
  };
  const setDeadline = (ms: number): void => {
    clearDeadline();
    deadline = setTimeout(stop, ms);
  };
  const authFrame = (data: Buffer): void => {
    for (const byte of data) {
      if (terminal || line.length >= 74 || byte > 127) {
        final = "unavailable";
        stop();
        break;
      }
      if (byte !== 10) {
        line += String.fromCharCode(byte);
        continue;
      }
      if (
        /^host-key:[0-9a-f]{64}$/.test(line) &&
        !seenHostKey &&
        !pin &&
        !seenReady
      ) {
        seenHostKey = true;
        clearDeadline();
        greeting.resolve({ kind: "host-key", pin: line.slice(9) });
      } else if (line === "ready" && !seenReady && approvedPin) {
        seenReady = true;
        clearDeadline();
        greeting.resolve({ kind: "ready" });
        ready.resolve(true);
      } else {
        terminal = true;
        if (line === "session-ready" && sent && retain) {
          authenticated = true;
          final = "verified";
        } else if (line === "verified" && sent && !retain) final = "verified";
        else if (line === "rejected" && sent) final = "rejected";
        else if (
          !seenReady &&
          (line === "host-mismatch" ||
            line === "connect-failed" ||
            line === "handshake-failed")
        )
          final = line;
      }
      line = "";
    }
    if (authenticated && final === "verified") {
      child.stdout.removeListener("data", authFrame);
      result.resolve("verified");
    }
  };
  child.stdout.on("data", authFrame);
  child.stdin.on("error", stop);
  child.on("error", stop);
  child.once("close", (code) => {
    clearDeadline();
    greeting.resolve({ kind: "closed" });
    ready.resolve(false);
    ended.abort();
    result.resolve(
      signal.aborted ? "cancelled" : code === 0 ? final : "unavailable",
    );
  });
  setDeadline(9500);
  try {
    const first = await greeting.promise;
    if (first.kind === "closed") return await result.promise;
    if (first.kind === "host-key") {
      if (active.aborted) return "cancelled";
      if (!(await authorize(first.pin, active))) return "policy-denied";
      const accepted = await reviewHost(first.pin, active);
      if (active.aborted) return "cancelled";
      if (!accepted) return "declined";
      if (!(await authorize(first.pin, active)) || active.aborted)
        return "cancelled";
      approvedPin = first.pin;
      setDeadline(3000);
      child.stdin.write(first.pin + "\n");
    }
    if (!(await ready.promise) || !approvedPin) return await result.promise;
    if (active.aborted || !(await authorize(approvedPin, active)))
      return "cancelled";
    if (first.kind === "host-key") trustHost(approvedPin);
    const bytes = await enterSecret(ctx, active, {
      title: "SSH password",
      lines: [
        `${target.user}@${target.endpoint}`,
        "Host key verified · Password not saved.",
        retain
          ? "Authenticate and keep this connection open for later tasks under SSH policy."
          : "Verify the password only; no command will run.",
      ],
      placeholder: "Type or paste password",
      submitLabel: "Authenticate",
      limit: 512,
    });
    if (!bytes)
      return active.aborted
        ? signal.aborted
          ? "cancelled"
          : await result.promise
        : "declined";
    try {
      if (!(await authorize(approvedPin, active)) || active.aborted)
        return "cancelled";
      sent = true;
      setDeadline(5500);
      if (!retain) {
        child.stdin.end(bytes);
        return await result.promise;
      }
      const frame = Buffer.alloc(bytes.length + 2);
      try {
        frame.writeUInt16BE(bytes.length);
        frame.set(bytes, 2);
        child.stdin.write(frame);
        const outcome = await result.promise;
        if (
          outcome !== "verified" ||
          active.aborted ||
          !(await authorize(approvedPin, active))
        )
          return "cancelled";
        retain.take(commandPipe(child), approvedPin);
        transferred = true;
        return "verified";
      } finally {
        frame.fill(0);
      }
    } finally {
      bytes.fill(0);
    }
  } finally {
    clearDeadline();
    signal.removeEventListener("abort", stop);
    if (!transferred && !ended.signal.aborted) {
      stop();
      await result.promise;
    }
  }
}
