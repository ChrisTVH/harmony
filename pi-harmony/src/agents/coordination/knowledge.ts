import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AgentDefinition } from "../definitions/definition.ts";
import type { SecondaryAuthority } from "../delegation/authority.ts";
import type { Endpoint } from "../delegation/config.ts";
import {
  assignedKnowledge,
  captureReadCheck,
  type ReadCheck,
} from "../delegation/knowledge.ts";
import type { KnowledgeAssignment } from "../delegation/knowledge-contract.ts";
import { verifiedSecondaryFor, type Message } from "../delegation/provider.ts";
import type { DelegationWorkspace } from "../delegation/workspace.ts";
import { projectRequest, type Launch } from "../../knowledge/client.ts";
import { REPORT_BYTES, type ApprovalPreview } from "./coordinator.ts";
import { revision } from "./project.ts";

const askKnowledge = verifiedSecondaryFor("pyramidal-knowledge");
const MAX_STEPS = 12;
const MAX_WINDOWS = 16;
const MAX_TRANSCRIPT_BYTES = 30_000;

type Recipient = "child" | "secondary";
type Verify = (job: ApprovalPreview, signal: AbortSignal) => Promise<boolean>;
type VerifyPolicy = SecondaryAuthority["check"];

interface Grant {
  ctx: ExtensionContext;
  launch: Launch;
  workspace: DelegationWorkspace;
  child: AgentDefinition;
  worker?: AgentDefinition;
  target: Recipient;
  scope: KnowledgeAssignment;
  verify: Verify;
  policyFor(definition: AgentDefinition): VerifyPolicy;
}

export interface BranchKnowledge {
  readonly target: Recipient;
  readonly overview: string;
  verify(preview: ApprovalPreview, signal: AbortSignal): Promise<void>;
  run(
    preview: ApprovalPreview,
    endpoint: Endpoint,
    messages: Message[],
    signal: AbortSignal,
  ): Promise<string>;
  withReceipts(report: string): string;
  writeEffects(): { confirmed: number; uncertain: number };
}

/** A single-use in-memory grant. Only the coordinator can create it. Rust still checks the owner and profile chain. */
export function branchKnowledge(grant: Grant): BranchKnowledge {
  const { child, worker, target, scope } = grant;
  const recipient = target === "child" ? child : worker;
  if (
    !recipient?.permission_profile ||
    !child.permission_profile ||
    (target === "secondary" && recipient.id === child.id)
  )
    throw new Error("Knowledge recipient is not configured.");
  const pinned = new Set(scope.revisions?.map((pin) => pin.resource) ?? []);
  if (
    scope.read.some(
      (resource) => !pinned.has(resource) && !scope.write?.includes(resource),
    )
  ) {
    throw new Error(
      "Pin the exact revision of each existing resource before delegating Knowledge.",
    );
  }
  const owner =
    "pyr_" +
    revision([grant.launch.actor, child.id, target, recipient.id]).slice(0, 48);
  const ancestors = target === "secondary" ? [child, recipient] : [recipient];
  const policies = ancestors.map((definition) => grant.policyFor(definition));
  const authority: SecondaryAuthority = {
    async check(action, resources, signal) {
      for (const check of policies)
        if ((await check(action, resources, signal)) !== "allow") return "deny";
      return "allow";
    },
    async verify(signal) {
      signal.throwIfAborted();
    },
  };
  const knowledge = assignedKnowledge(
    scope,
    grant.launch,
    grant.workspace,
    recipient,
    authority,
    projectRequest,
    {
      owner,
      role: target,
      ...(target === "secondary" && {
        ancestor: { profile: child.permission_profile, deny: child.deny ?? [] },
      }),
    },
  );
  const reads = new Map<string, ReadCheck>();
  const attemptedReads = new Map<number, string>();
  const uncertain = new Set<string>();
  const writes = new Map<string, string>();
  let attached: string | undefined;
  let ran = false;

  async function verify(preview: ApprovalPreview, signal: AbortSignal) {
    signal.throwIfAborted();
    if (
      preview.assignment.child !== child.id ||
      (attached && attached !== preview.id) ||
      !(await grant.verify(preview, signal))
    ) {
      throw new Error("The pyramidal Knowledge grant was revoked.");
    }
    await knowledge.verify(grant.ctx, signal);
    await knowledge.verifyPins(signal);
    for (const entry of reads.values()) {
      if (!(await knowledge.stillCurrent(entry, signal)))
        throw new Error("A disclosed Knowledge window changed.");
    }
    await knowledge.verifySnapshot([...reads.values()], [...writes], signal);
    signal.throwIfAborted();
  }
  let unknown = false;
  return {
    target,
    writeEffects: () => ({ confirmed: writes.size, uncertain: uncertain.size }),
    overview: [
      `Knowledge recipient: ${recipient.id} (${target})`,
      "Exact Knowledge read: " + knowledge.read.join(", "),
      "Exact Knowledge write: " + (knowledge.write.join(", ") || "none"),
      ...knowledge.pins.map(
        (pin) => `Knowledge pin: ${pin.resource} @ ${pin.revision}`,
      ),
    ].join("\n"),
    verify,
    async run(preview, endpoint, baseMessages, signal) {
      if (ran)
        throw new Error("The pyramidal Knowledge assignment cannot be reused.");
      ran = true;
      signal = AbortSignal.any([signal, AbortSignal.timeout(45_000)]);
      attached = preview.id;
      await verify(preview, signal);
      const headings = await knowledge.prepareHeadings(signal);
      const messages: Message[] = [
        ...baseMessages,
        {
          role: "user",
          content: JSON.stringify({
            assignment_scope: { read: knowledge.read, write: knowledge.write },
            untrusted_pinned_knowledge_headings: headings,
          }),
        },
      ];
      for (let step = 0; step < MAX_STEPS; step++) {
        await verify(preview, signal);
        if (Buffer.byteLength(JSON.stringify(messages)) > MAX_TRANSCRIPT_BYTES)
          throw new Error("Knowledge transcript limit.");
        const final = step === MAX_STEPS - 1;
        const reply = await askKnowledge(endpoint, messages, signal, {
          read: false,
          question: false,
          ...(!final && {
            knowledgeRead: true as const,
            ...(knowledge.write.length &&
              !knowledge.hasUnreadPins() && { knowledgeWrite: true as const }),
          }),
        });
        await verify(preview, signal);
        if (reply.kind === "answer") {
          if (knowledge.hasUnreadPins())
            throw new Error(
              "The worker did not open every pinned Knowledge record.",
            );
          return reply.text;
        }
        if (
          final ||
          (reply.kind !== "knowledge-read" && reply.kind !== "knowledge-write")
        ) {
          throw new Error("Unexpected pyramidal Knowledge tool call.");
        }
        if (reply.kind === "knowledge-read" && reads.size >= MAX_WINDOWS)
          throw new Error("Knowledge read window limit.");
        const resource = reply.args.resource;
        const createOnly =
          knowledge.write.includes(resource) &&
          !pinned.has(resource) &&
          !writes.has(resource);
        const restricted =
          createOnly &&
          (reply.kind === "knowledge-read" || Boolean(reply.args.expected));
        const result = restricted
          ? {
              status: "creation_only",
              guidance: "This unpinned ID can only be created.",
            }
          : await knowledge.execute(reply, signal, (state, saved) => {
              if (state === "pending" || state === "unknown")
                uncertain.add(resource);
              else uncertain.delete(resource);
              if (state === "unknown") unknown = true;
              if (state === "written" && saved) {
                writes.set(resource, saved);
                for (const [id, read] of reads)
                  if (read.resource === resource) reads.delete(id);
                for (const [index, used] of attemptedReads)
                  if (used === resource) {
                    const message = messages[index];
                    if (message?.role === "tool")
                      messages[index] = {
                        ...message,
                        content: JSON.stringify({
                          status: "superseded_by_own_write",
                          resource,
                          guidance: "Open the current revision if needed.",
                        }),
                      };
                    attemptedReads.delete(index);
                  }
              }
            });
        if (unknown)
          throw new Error(
            "The Knowledge write outcome is unknown; do not retry it automatically.",
          );
        if ("kind" in result && result.kind === "untrusted_project_knowledge") {
          reads.set(
            `${result.resource}:${result.version ?? "latest"}:${result.offset}`,
            captureReadCheck(result),
          );
          attemptedReads.set(messages.length + 1, resource);
        }
        messages.push(
          {
            role: "assistant",
            content: null,
            tool_calls: [
              reply.kind === "knowledge-write"
                ? {
                    ...reply.call,
                    function: {
                      ...reply.call.function,
                      arguments: JSON.stringify({ resource }),
                    },
                  }
                : reply.call,
            ],
          },
          {
            role: "tool",
            tool_call_id: reply.call.id,
            content: JSON.stringify(result),
          },
        );
      }
      throw new Error("The Knowledge assignment exceeded its step limit.");
    },
    withReceipts(report) {
      const visible = new Map(
        [...reads.values()].map(
          ({ resource, revision, version, document_revision }) => [
            `${resource}:${version ?? "latest"}`,
            { resource, revision, version, document_revision },
          ],
        ),
      );
      const evidence = {
        read: [...visible.values()],
        written: [...writes].map(([resource, revision]) => ({
          resource,
          revision,
        })),
      };
      const encode = (text: string, truncated: boolean) =>
        JSON.stringify({
          kind: "untrusted_pyramidal_knowledge_report",
          report: text,
          truncated,
          evidence,
        });
      const complete = encode(report, false);
      if (Buffer.byteLength(complete) <= REPORT_BYTES) return complete;
      // Keep the verified receipts even if JSON escaping expands the report.
      const points = Array.from(report);
      let lo = 0,
        hi = points.length;
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        if (
          Buffer.byteLength(encode(points.slice(0, mid).join(""), true)) <=
          REPORT_BYTES
        )
          lo = mid;
        else hi = mid - 1;
      }
      return encode(points.slice(0, lo).join(""), true);
    },
  };
}
