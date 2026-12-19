import { bindAsideSource } from "../../src/tui/aside/sources.ts";
import { notifyOperator } from "../../src/tui/host/operator.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Value } from "typebox/value";
import type { CommandRoute } from "../../src/commands/router.ts";
import { SecretApprovals } from "../../src/secret/approvals.ts";
import type { ApiKeyLease } from "../../src/secret/http/api-lease.ts";
import {
  approvalPreferences,
  observePreferences,
} from "../../src/preferences/operator.ts";
import { apiEnabled } from "../../src/secret/http/api.ts";
import {
  PROBE_DESTINATION,
  SECRET_TOOL,
  SecretParameters,
} from "../../src/secret/contract.ts";
import { handleHttp } from "../../src/secret/http/http-handler.ts";
import { localSudoEnabled } from "../../src/secret/sudo/local-sudo.ts";
import { result } from "../../src/secret/outcome.ts";
import { handleProbe } from "../../src/secret/probe/probe-handler.ts";
import { configuredSsh, sshProposalEnabled } from "../../src/secret/ssh/ssh.ts";
import { sshHandlers } from "../../src/secret/ssh/ssh-handler.ts";
import { handleSudo } from "../../src/secret/sudo/sudo-handler.ts";
import {
  API_BODY_BYTES,
  API_BATCH_STEPS,
  API_BATCH_BYTES,
} from "../../src/secret/http/api-limits.ts";

export function registerSecret(pi: ExtensionAPI): CommandRoute[] {
  if (
    process.platform !== "linux" ||
    (process.env.HARMONY_SECRET_PROBE !== "1" &&
      !configuredSsh() &&
      !sshProposalEnabled() &&
      !apiEnabled() &&
      !localSudoEnabled())
  )
    return [];
  const declined = new WeakSet<object>();
  const apiLeases = new WeakMap<object, ApiKeyLease>();
  const approvals = new SecretApprovals();
  const ssh = sshHandlers(declined, approvals);
  const secretEnvironment = [
    "HARMONY_PERMISSION_RULES",
    "HARMONY_SECRET_HTTP_PROFILES",
    "HARMONY_BIN",
  ].map((name) => ({ name, value: process.env[name] }));
  bindAsideSource(pi, "Secrets", (ctx) => {
    if (
      pi.getActiveTools().includes("bash") ||
      secretEnvironment.some(({ name, value }) => process.env[name] !== value)
    )
      return [];
    const http =
      apiEnabled() &&
      approvalPreferences(ctx).high_risk.remember_http_credentials
        ? (apiLeases.get(ctx.sessionManager)?.activeCount() ?? 0)
        : 0;
    const sshCount = Number(ssh.active(ctx));
    return [
      [
        http ? http + (http === 1 ? " HTTP lease" : " HTTP leases") : "",
        sshCount ? sshCount + " SSH session" : "",
      ]
        .filter(Boolean)
        .join(" · "),
    ].filter(Boolean);
  });
  observePreferences(pi, (owner, preferences) => {
    const high = preferences.high_risk;
    if (!high.remember_http_credentials) apiLeases.get(owner)?.forget();
    else if (!high.remember_http_approvals)
      apiLeases.get(owner)?.forgetApprovals();
    approvals.revokeDisabled(owner, high);
  });
  pi.on("before_agent_start", (_event, ctx) => {
    declined.delete(ctx.sessionManager);
  });
  pi.on("session_shutdown", (_event, ctx) => {
    apiLeases.get(ctx.sessionManager)?.forget();
    approvals.clear(ctx.sessionManager);
    ssh.shutdown(ctx.sessionManager);
  });
  pi.on("session_tree", (_event, ctx) => {
    apiLeases.get(ctx.sessionManager)?.forget();
    approvals.clear(ctx.sessionManager);
    ssh.close(ctx.sessionManager);
  });
  pi.on("model_select", (_event, ctx) => {
    apiLeases.get(ctx.sessionManager)?.forget();
    approvals.clear(ctx.sessionManager);
    ssh.close(ctx.sessionManager);
  });
  pi.registerTool({
    name: SECRET_TOOL,
    label: "Secret",
    executionMode: "sequential",
    description:
      "Send exactly one top-level harmony_secret call per assistant response; do not group it with any other call. sudo-processes is an opt-in read-only list of processes on this computer, not SSH. Arguments are not accepted for this operation; if available Pi asks for the local sudo password privately. Never ask for a system password in chat. Use api-catalog to discover operator-registered HTTP profiles, operations, and public fields. For multiple HTTP requests, use one api-batch with up to " +
      API_BATCH_STEPS +
      " ordered steps and " +
      API_BATCH_BYTES +
      " UTF-8 bytes total. Each body accepts at most " +
      API_BODY_BYTES +
      " UTF-8 bytes of JSON. If needed, use one api-request per assistant response instead. Draft profiles can bind only to registered profiles, not set endpoints or headers. A value can reference a published field of an earlier step with {from, field}. For api-request, select the profile ID as apiTarget and supply the public JSON object in apiBody. Never ask for keys in chat or pass a key to a script. The operator supplies a key or password in the masked Pi dialog according to the profile. The trusted broker injects it directly into the reviewed request. If the operator opts in, the same destination can reuse the key while the session lease is valid. local-probe tests the offline path with a public value. For ssh-auth, when the operator gives an SSH user and literal IP in conversation, set destination with user and endpoint including a port (default 22). Harmony asks for consent and shows an unfamiliar host key once, then opens the private password dialog. Use no passwords or fingerprints in tool arguments. If there is no proposed destination, use only the configured target. Use ssh-auth to connect. Include commands only when the user request calls for them. If the user simply asks to connect, omit commands; Harmony will offer its default commands in the initial approval. For a later request to list folders, use ssh-list-directories with an optional path relative to the SSH login directory. Do not reconnect. For tasks in the initial request, send the needed commands in ssh-auth. For later tasks, use ssh-exec with the singular command field on the open session. Local policy may ask about a new command, but the SSH password is not needed. For sudo, use noninteractive sudo -n; never ask for a password in chat or embed one in a command. ssh-close disconnects.",
    parameters: SecretParameters,
    async execute(_id, params, signal, _update, ctx) {
      if (
        !Value.Check(SecretParameters, params) ||
        ctx.mode !== "tui" ||
        !ctx.hasUI
      )
        return result({ status: "rejected" });
      const manager = ctx.sessionManager;
      if (
        params.consumer !== PROBE_DESTINATION &&
        pi.getActiveTools().includes("bash")
      ) {
        apiLeases.get(manager)?.forget();
        approvals.clear(manager);
        ssh.close(manager);
        return {
          content: [
            {
              type: "text",
              text: "Secret requires a session without Pi's unisolated Bash tool.",
            },
          ],
          details: { status: "unavailable" },
        };
      }
      switch (params.consumer) {
        case "sudo-processes":
          return handleSudo(ctx, params, signal, declined, approvals);
        case "api-catalog":
        case "api-request":
        case "api-batch":
          return handleHttp(
            ctx,
            params,
            signal,
            declined,
            approvals,
            apiLeases,
          );
        case PROBE_DESTINATION:
          return handleProbe(ctx, params, signal, declined);
        default:
          return ssh.run(ctx, params, signal);
      }
    },
  });
  return [
    {
      group: "ssh",
      action: "close",
      description: "Close the active SSH command session.",
      async run(ctx) {
        notifyOperator(
          ctx.ui,
          ssh.close(ctx.sessionManager)
            ? "SSH session closed."
            : "No SSH session is open.",
        );
      },
    },
    {
      group: "api",
      action: "forget",
      description: "Forget the API key remembered for this Pi session.",
      async run(ctx) {
        notifyOperator(
          ctx.ui,
          apiLeases.get(ctx.sessionManager)?.forget()
            ? "Remembered API key forgotten."
            : "No API key is remembered.",
        );
      },
    },
    {
      group: "secret",
      action: "forget-approvals",
      description: "Forget temporary Secret approvals without clearing keys.",
      async run(ctx) {
        const leaseApprovals = apiLeases
          .get(ctx.sessionManager)
          ?.forgetApprovals();
        const savedApprovals = approvals.clear(ctx.sessionManager);
        notifyOperator(
          ctx.ui,
          leaseApprovals || savedApprovals
            ? "Temporary Secret approvals cleared."
            : "No temporary Secret approvals.",
        );
      },
    },
  ];
}
