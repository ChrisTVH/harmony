import { SSH_DESTINATION } from "./contract.ts";
import type { SshCommandReport } from "./ssh/session.ts";
import type { SshOutcome } from "./ssh/ssh.ts";

export interface SecretResult {
  content: [{ type: "text"; text: string }];
  details: {
    status: string;
    receipt?: string;
    commands?: readonly string[];
    listDirectories?: boolean;
    consumer?: typeof SSH_DESTINATION;
  };
}
export interface SecretDetails {
  status:
    | SshOutcome
    | "retry-blocked"
    | "session-open"
    | "session-closed"
    | SshCommandReport["status"];
  receipt?: string;
  commands?: readonly string[];
  listDirectories?: boolean;
  consumer?: typeof SSH_DESTINATION;
}

export function result(details: SecretDetails): SecretResult {
  const ssh = details.consumer === SSH_DESTINATION;
  const message =
    details.status === "session-open"
      ? "SSH command session opened. The password is no longer needed. " +
        (details.listDirectories
          ? "Use ssh-list-directories to list folders starting at the login directory (omit path for that directory); it is covered by the session. "
          : "") +
        "Use ssh-exec with the singular command field. New commands follow local permissions on the same connection. Already approved:\n" +
        (details.commands ?? []).join("\n")
      : details.status === "retry-blocked"
        ? "The operator cancelled Secret in this turn. No prompt was opened. Wait for a new user request."
        : ssh
          ? details.status === "verified"
            ? "SSH password authentication succeeded. No shell or command ran."
            : details.status === "host-mismatch"
              ? "SSH host key did not match the configured fingerprint. No password was sent."
              : details.status === "declined"
                ? "The operator cancelled SSH authentication before submitting a password. No password was sent. Do not retry unless the operator asks."
                : details.status === "cancelled"
                  ? "SSH authentication was interrupted. No successful authentication was confirmed. Do not retry automatically."
                  : details.status === "rejected"
                    ? "The SSH server did not accept password authentication."
                    : details.status === "policy-denied"
                      ? "The local policy denied this SSH destination. No password was sent."
                      : details.status === "connect-failed"
                        ? "Could not open a TCP connection to the SSH destination. No password was sent."
                        : details.status === "handshake-failed"
                          ? "The SSH handshake failed or did not provide a verifiable host key. No password was sent."
                          : "SSH authentication is unavailable. No authenticated connection was verified."
          : details.status === "verified"
            ? "Local public Secret probe verified. No credential was used."
            : details.status === "declined"
              ? "The operator cancelled the local Secret probe without submitting input. Do not retry unless the operator asks."
              : details.status === "cancelled"
                ? "Local Secret probe interrupted."
                : "Local Secret probe rejected.";
  return { content: [{ type: "text", text: message }], details };
}
