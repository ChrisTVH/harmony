import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { modelIdentity, sameDestination } from "../../interaction/delivery.ts";
import {
  checkPolicy,
  interact,
  stopTurn,
} from "../../interaction/lifecycle.ts";
import type { SecretApprovals } from "../approvals.ts";
import { result, type SecretResult } from "../outcome.ts";
import { randomUUID } from "node:crypto";
import {
  SSH_DESTINATION,
  SSH_EXEC,
  SSH_LIST,
  SSH_CLOSE,
  type SecretInput,
} from "../contract.ts";
import { brokerTarget } from "../broker.ts";
import { automaticReview } from "../../permissions/policy.ts";
import { reviewSecret, reviewSecretApproval } from "../review.ts";
import {
  authenticateSsh,
  configuredSsh,
  sshEndpointKey,
  sshLabel,
  sshProposalEnabled,
  sshTarget,
  validSshDestination,
} from "./ssh.ts";
import {
  commandLaunch,
  commandResource,
  directoryPath,
  eligibleCommands,
  grantCurrent,
  grantDisplayCurrent,
  listGrantedDirectories,
  runGrantedCommand,
  type SshCommandGrant,
} from "./session.ts";
import type { SecretDetails } from "../outcome.ts";

export function sshHandlers(
  declined: WeakSet<object>,
  approvals: SecretApprovals,
): {
  run(
    ctx: ExtensionContext,
    params: SecretInput,
    signal?: AbortSignal,
  ): Promise<SecretResult>;
  close(owner: object): boolean;
  active(ctx: ExtensionContext): boolean;
  shutdown(owner: object): void;
} {
  const trusted = new WeakMap<object, Map<string, string>>();
  const connections = new WeakMap<object, SshCommandGrant>();
  function close(owner: object): boolean {
    const session = connections.get(owner);
    connections.delete(owner);
    session?.pipe.close();
    return Boolean(session);
  }
  const notice = (
    text: string,
    status: SecretDetails["status"] = "unavailable",
  ): SecretResult => ({
    content: [{ type: "text", text }],
    details: { status, consumer: SSH_DESTINATION },
  });
  async function run(
    ctx: ExtensionContext,
    params: SecretInput,
    signal?: AbortSignal,
  ): Promise<SecretResult> {
    const manager = ctx.sessionManager;
    if (params.apiTarget || params.apiBody || params.batch)
      return result({ status: "rejected" });
    if (
      params.consumer === SSH_EXEC ||
      params.consumer === SSH_LIST ||
      params.consumer === SSH_CLOSE
    ) {
      if (
        params.destination ||
        (params.commands &&
          (params.consumer !== SSH_EXEC ||
            params.command ||
            params.commands.length !== 1)) ||
        (params.consumer !== SSH_EXEC && params.command) ||
        (params.consumer !== SSH_LIST && params.path)
      )
        return notice(
          "Invalid SSH action arguments. Use command (singular) for ssh-exec, or path for ssh-list-directories. No command was submitted.",
          "rejected",
        );
      if (params.consumer === SSH_CLOSE)
        return notice(
          close(manager) ? "SSH session closed." : "No SSH session is open.",
          "session-closed",
        );
      const grant = connections.get(manager);
      if (!grant) return notice("No SSH command session is open.");
      try {
        const path = directoryPath(params.path);
        const command = params.command ?? params.commands?.[0];
        const report =
          params.consumer === SSH_LIST
            ? path
              ? await listGrantedDirectories(
                  ctx,
                  grant,
                  path,
                  approvals,
                  signal,
                )
              : undefined
            : command
              ? await runGrantedCommand(ctx, grant, command, approvals, signal)
              : undefined;
        if (!report)
          return notice(
            "Supply one exact command, or use a relative directory path without parent segments.",
            "rejected",
          );
        return notice(report.text, report.status);
      } catch {
        close(manager);
        return notice(
          "SSH command interrupted. Its outcome was not confirmed; do not retry automatically.",
        );
      }
    }
    if (params.path || params.command) return result({ status: "rejected" });
    const commandConfig = process.env.HARMONY_SECRET_SSH_COMMANDS;
    const launch = commandLaunch();
    const requested = eligibleCommands(params.commands);
    if (!requested) {
      const ceiling =
        commandConfig === undefined ? undefined : eligibleCommands(undefined);
      if (ceiling)
        return notice(
          "The local SSH configuration only allows the following exact commands. No connection was opened. Do not guess substitutes for a specific user request.\n" +
            ceiling.join("\n"),
          "policy-denied",
        );
      return notice(
        commandConfig === undefined
          ? "SSH commands must be unique, nonempty, single-line strings, up to 120 UTF-8 bytes each. No connection was opened."
          : "The local SSH command list is invalid. No connection was opened.",
        commandConfig === undefined ? "rejected" : "policy-denied",
      );
    }
    if (connections.get(manager)?.pipe.isOpen())
      return notice(
        "An SSH session is already open. Use ssh-exec for its approved commands or disconnect before opening another.",
      );
    const fixed = configuredSsh();
    const proposed = params.destination;
    if (
      (!fixed &&
        (!proposed ||
          !sshProposalEnabled() ||
          !validSshDestination(proposed))) ||
      !process.env.HARMONY_PERMISSION_RULES ||
      (fixed &&
        proposed &&
        (fixed.endpoint !== proposed.endpoint || fixed.user !== proposed.user))
    ) {
      return result({ status: "unavailable", consumer: SSH_DESTINATION });
    }
    if (declined.has(manager)) return result({ status: "retry-blocked" });
    const leaf = manager.getLeafId();
    const model = modelIdentity(ctx.model);
    if (!model) return result({ status: "rejected" });
    const current = (): boolean =>
      (fixed
        ? configuredSsh()?.resource === fixed.resource
        : sshProposalEnabled() && !configuredSsh()) &&
      ctx.sessionManager === manager &&
      manager.getLeafId() === leaf &&
      sameDestination(ctx.model, model);
    const candidate: { grant?: SshCommandGrant } = {};
    try {
      const rules = process.env.HARMONY_PERMISSION_RULES;
      const outcome = await interact(ctx, signal, async (active) => {
        const unchanged = (): boolean =>
          current() &&
          process.env.HARMONY_PERMISSION_RULES === rules &&
          process.env.HARMONY_SECRET_SSH_COMMANDS === commandConfig &&
          commandLaunch() === launch;
        const destination = fixed ?? proposed;
        if (!destination || !unchanged() || active.aborted) return "cancelled";
        const endpoint = sshEndpointKey(destination);
        let pins = trusted.get(manager);
        if (!pins) {
          pins = new Map();
          trusted.set(manager, pins);
        }
        const sessionPins = pins;
        const known = fixed?.pin ?? sessionPins.get(endpoint);
        if (!known && sessionPins.size >= 32) return "unavailable";
        const resource = (pin: string): string =>
          `${destination.user}@${destination.endpoint}#${pin}`;
        const commands =
          requested &&
          (!requested.length ||
            (await checkPolicy(
              ctx,
              "secret.ssh.command",
              requested.map((command) =>
                commandResource(resource(known ?? "unverified"), command),
              ),
              active,
            )) !== "deny")
            ? requested
            : undefined;
        if (params.commands && !commands) return "policy-denied";
        const flexible =
          commandConfig === undefined &&
          (await checkPolicy(
            ctx,
            "secret.ssh.command",
            [
              commandResource(
                resource(known ?? "unverified"),
                "operation:session-commands",
              ),
            ],
            active,
          )) !== "deny";
        const listDirectories = Boolean(
          commandConfig === undefined &&
          (await checkPolicy(
            ctx,
            "secret.ssh.command",
            [
              commandResource(
                resource(known ?? "unverified"),
                "operation:list-directories",
              ),
            ],
            active,
          )) !== "deny",
        );
        const approvedOperations = [
          ...(commands ?? []),
          ...(listDirectories ? ["operation:list-directories"] : []),
          ...(flexible ? ["operation:session-commands"] : []),
        ];
        const keepConnection = approvedOperations.length > 0;
        const approved = async (
          pin: string,
          live: AbortSignal,
        ): Promise<boolean> =>
          !live.aborted &&
          unchanged() &&
          (await checkPolicy(ctx, "secret.ssh", [resource(pin)], live)) !==
            "deny" &&
          (!keepConnection ||
            (await checkPolicy(
              ctx,
              "secret.ssh.command",
              approvedOperations.map((operation) =>
                commandResource(resource(pin), operation),
              ),
              live,
            )) !== "deny") &&
          !live.aborted &&
          unchanged();
        if (!(await approved(known ?? "unverified", active)))
          return "policy-denied";
        const binary = brokerTarget();
        const display = `${destination.user}@${destination.endpoint}`;
        const scope = (pin: string): readonly unknown[] => [
          "ssh-auth",
          resource(pin),
          commands ?? [],
          listDirectories,
          flexible,
        ];
        const draftScope = scope(known ?? "unverified");
        const automatic =
          !commands?.length &&
          (await automaticReview(
            ctx,
            "secret.ssh",
            [resource(known ?? "unverified")],
            active,
          ));
        const consent =
          automatic || (known && approvals.has(ctx, draftScope))
            ? "once"
            : await reviewSecretApproval(
                ctx,
                keepConnection
                  ? "Authorize this SSH command session?"
                  : "Verify SSH authentication once?",
                [
                  { label: "Destination", value: "Remote SSH" },
                  { label: "Host", value: display },
                  {
                    label: "Access",
                    value: keepConnection
                      ? "Keep this connection open for later tasks."
                      : "Verify credentials only. No shell or command will run.",
                  },
                  ...(keepConnection
                    ? [{ label: "Idle limit", value: "30 minutes" }]
                    : []),
                  ...(commands ?? []).map((command) => ({
                    label: "Command",
                    value: command,
                  })),
                  ...(listDirectories
                    ? [
                        {
                          label: "Folders",
                          value: "Listings are covered by this approval.",
                        },
                      ]
                    : []),
                  ...(flexible
                    ? [
                        {
                          label: "Later tasks",
                          value:
                            "New commands follow your SSH command permissions.",
                        },
                      ]
                    : []),
                ],
                active,
                approvals.available(ctx, draftScope),
              );
        if (consent === "cancel")
          return active.aborted ? "cancelled" : "declined";
        if (!(await approved(known ?? "unverified", active)))
          return "cancelled";
        const authenticated = await authenticateSsh(
          ctx,
          destination,
          known,
          binary,
          active,
          async (pin, live) =>
            (await approved(pin, live)) &&
            (!automatic ||
              (await automaticReview(
                ctx,
                "secret.ssh",
                [resource(pin)],
                live,
              ))),
          async (pin, live) => {
            const reviewed = sshTarget(destination, pin);
            if (!reviewed || sessionPins.has(endpoint)) return false;
            return reviewSecret(
              ctx,
              "Trust this SSH host for this Pi session?",
              [
                { label: "Destination", value: "Remote SSH" },
                { label: "Host", value: display },
                {
                  label: "Fingerprint",
                  value:
                    sshLabel(reviewed)
                      .split("\n")
                      .at(-1)
                      ?.replace(/^Host key: /, "") ?? "",
                },
                {
                  label: "Trust",
                  value:
                    "Accept only if you recognize the host and trust its key.",
                },
                {
                  label: "Retention",
                  value: "This Pi session only; never written to disk.",
                },
              ],
              live,
            );
          },
          (pin) => sessionPins.set(endpoint, pin),
          keepConnection && rules
            ? {
                commands: commands ?? [],
                listDirectories,
                flexible,
                take(pipe, pin) {
                  candidate.grant = {
                    pipe,
                    model,
                    cwd: ctx.cwd,
                    session: manager.getSessionId(),
                    leaf,
                    rules,
                    config: commandConfig,
                    launch,
                    commands: commands ?? [],
                    listDirectories,
                    flexible,
                    destination: display,
                    resource: resource(pin),
                  };
                },
              }
            : undefined,
        );
        const acceptedPin = known ?? sessionPins.get(endpoint);
        if (
          consent === "session" &&
          authenticated === "verified" &&
          acceptedPin &&
          !active.aborted &&
          unchanged()
        ) {
          approvals.remember(ctx, scope(acceptedPin));
        }
        return authenticated;
      });
      if (outcome === "declined") declined.add(manager);
      if (!outcome || outcome === "cancelled") stopTurn(ctx);
      if (
        candidate.grant &&
        outcome === "verified" &&
        !signal?.aborted &&
        current() &&
        grantCurrent(ctx, candidate.grant)
      ) {
        connections.set(manager, candidate.grant);
        const { commands, listDirectories } = candidate.grant;
        delete candidate.grant;
        return result({
          status: "session-open",
          consumer: SSH_DESTINATION,
          receipt: randomUUID(),
          commands,
          listDirectories,
        });
      }
      return result({
        status:
          candidate.grant && outcome === "verified"
            ? "unavailable"
            : (outcome ?? "cancelled"),
        consumer: SSH_DESTINATION,
        ...(outcome === "verified" ? { receipt: randomUUID() } : {}),
      });
    } catch {
      return result({ status: "unavailable", consumer: SSH_DESTINATION });
    } finally {
      candidate.grant?.pipe.close();
    }
  }
  return {
    run,
    close,
    active(ctx) {
      const grant = connections.get(ctx.sessionManager);
      return !!grant && grantDisplayCurrent(ctx, grant);
    },
    shutdown(owner) {
      trusted.delete(owner);
      close(owner);
    },
  };
}
