import {
  bindChildAsideActivity,
  type DescendantPhase,
} from "../../src/sessions/children/aside-activity.ts";
import { notifyOperator } from "../../src/tui/host/operator.ts";
import type {
  AgentToolResult,
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute } from "node:path";
import {
  loadAgentDefinition,
  loadPrimaryDefinition,
} from "../../src/agents/definitions/store.ts";
import type { CommandRoute } from "../../src/commands/router.ts";
import {
  physicalDestination,
  recipientLabel,
  sameDestination,
  type Destination,
} from "../../src/interaction/delivery.ts";
import { quotedField as quote } from "../../src/interaction/quote.ts";
import { reviewChoice } from "../../src/interaction/review.ts";
import { branchKnowledge } from "../../src/agents/coordination/knowledge.ts";
import { projectKnowledgeEnabled } from "../../src/knowledge/contract.ts";
import { authorizeReadDisclosure } from "../../src/agents/coordination/authority.ts";
import { sealAssignment } from "../../src/agents/coordination/assignment.ts";
import {
  ORCHESTRATION_TOOL as NAME,
  OrchestrationArgs,
  isJobId,
  pilotChild,
} from "../../src/agents/coordination/contract.ts";
import {
  PrimaryCoordinator,
  type BranchBinding,
  type PrimaryChildHost,
} from "../../src/agents/coordination/coordinator.ts";
import {
  primaryChildDelivery,
  stagePrimaryReport,
} from "../../src/agents/coordination/delivery.ts";
import {
  projectAuthority,
  revision,
} from "../../src/agents/coordination/project.ts";
import { ChildReviews } from "../../src/agents/coordination/reviews.ts";
import type { SecondaryBranch } from "../../src/agents/coordination/child-secondary.ts";
import {
  childReportRunner,
  type ChildPatchSyntax,
} from "../../src/agents/coordination/runner.ts";
import {
  launchProfile,
  primaryScope,
} from "../../src/permissions/primary-context.ts";
import { readAuthority } from "../../src/read/delivery.ts";
import { exactSecondaryPath } from "../../src/agents/delegation/artifact.ts";
import { boundedPatchSyntax } from "../../src/patch/syntax-receipt.ts";
import { delegationWorkspace } from "../../src/agents/delegation/workspace.ts";

const LOCKED = [
  "HARMONY_ORCHESTRATOR_PILOT",
  "HARMONY_ORCHESTRATOR_CHILD",
  "HARMONY_PRIMARY_AGENT",
  "HARMONY_PERMISSION_RULES",
  "HARMONY_READ_ROOT",
  "HARMONY_BIN",
  "HOME",
];

interface Root {
  manager: ExtensionContext["sessionManager"];
  branch: string;
  session: string;
  cwd: string;
  coordinator?: PrimaryCoordinator;
  binding?: BranchBinding;
  recipient?: Readonly<Destination>;
  reviews: ChildReviews;
  descendants: Map<string, { name: string; phase: DescendantPhase }>;
  names: Map<string, string>;
}

function status(value: unknown): AgentToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(value) }],
    details: { harmony_primary_status: true },
  };
}

function identity(path: string): string {
  const value = statSync(path, { bigint: true });
  return [value.dev, value.ino, value.size, value.mtimeNs, value.ctimeNs].join(
    ":",
  );
}

function reviewText(
  root: string,
  model: Destination,
  name: string,
  instructions: string,
  assignment: ReturnType<typeof sealAssignment>,
  secondary: boolean,
): string {
  return [
    "Child primary: " + quote(name + " (" + assignment.child + ")"),
    "Destination: " + quote(assignment.recipient),
    "Report recipient: " + quote(recipientLabel(model)),
    ...(secondary
      ? [
          "The child can request one configured secondary. This dialog does not approve the secondary transfer.",
        ]
      : []),
    "Project: " + quote(root),
    "Child instructions: " + quote(instructions),
    "Task: " + quote(assignment.task),
    ...assignment.inputs.map(
      (file) => quote(file.resource) + ": " + quote(file.text),
    ),
  ].join("\n");
}

export function registerOrchestration(pi: ExtensionAPI): CommandRoute[] {
  const configured = LOCKED.map((key) => process.env[key]);
  const child = pilotChild(process.env.HARMONY_ORCHESTRATOR_CHILD);
  const rules = process.env.HARMONY_PERMISSION_RULES;
  const agent = process.env.HARMONY_PRIMARY_AGENT;
  const binary = process.env.HARMONY_BIN;
  const rootPath = process.env.HARMONY_READ_ROOT;
  const profile = launchProfile(rules);
  if (
    process.platform !== "linux" ||
    process.env.HARMONY_ORCHESTRATOR_PILOT !== "1" ||
    !child ||
    !agent ||
    agent === child.id ||
    !profile ||
    !rootPath ||
    !isAbsolute(rootPath) ||
    !binary ||
    !isAbsolute(binary)
  )
    return [];
  const home = homedir();
  const scope = primaryScope(pi, profile, rules);
  const executable = binary;
  let binaryId: string;
  try {
    binaryId = identity(executable);
  } catch {
    return [];
  }
  let root: Root | undefined;

  function sameLaunch(): boolean {
    return (
      LOCKED.every((name, index) => process.env[name] === configured[index]) &&
      homedir() === home &&
      identity(executable) === binaryId
    );
  }

  function current(ctx: ExtensionContext): boolean {
    try {
      return (
        !!root &&
        ctx.sessionManager === root.manager &&
        ctx.cwd === root.cwd &&
        sameLaunch() &&
        scope.check(ctx) &&
        (!root.recipient || sameDestination(ctx.model, root.recipient))
      );
    } catch {
      return false;
    }
  }

  bindChildAsideActivity(pi, "pyramid", (ctx) => {
    const view = root;
    if (
      !view?.coordinator ||
      view.manager !== ctx.sessionManager ||
      view.session !== ctx.sessionManager.getSessionId() ||
      view.cwd !== ctx.cwd ||
      !view.recipient ||
      !sameDestination(ctx.model, view.recipient) ||
      !LOCKED.every((name, index) => process.env[name] === configured[index]) ||
      homedir() !== home
    )
      return [];
    const progress = [...view.coordinator.operatorProgress()];
    const seen = new Map<string, number>();
    for (const job of progress) {
      const name = view.names.get(job.id) ?? "Primary";
      seen.set(name, (seen.get(name) ?? 0) + 1);
    }
    return progress.reverse().map((job, index) => {
      const next = view.descendants.get(job.id);
      const descendant =
        next &&
        (job.phase === "failed" || job.phase === "cancelled") &&
        (next.phase === "review" ||
          next.phase === "running" ||
          next.phase === "ready")
          ? {
              ...next,
              phase: (job.phase === "failed"
                ? "failed"
                : "stopped") as DescendantPhase,
            }
          : next;
      const name = view.names.get(job.id) ?? "Primary";
      const label =
        (seen.get(name) ?? 0) > 1
          ? progress.length - index + ". " + name
          : name;
      return {
        name: label,
        phase: job.phase,
        ...(descendant && { descendant }),
      };
    });
  });

  const delivery = primaryChildDelivery(pi, current);
  function retire(ctx: ExtensionContext): void {
    root?.coordinator?.close();
    root = undefined;
    delivery.clear(ctx);
  }

  pi.on("session_start", (event, ctx) => {
    retire(ctx);
    if (
      (event.reason !== "startup" && event.reason !== "new") ||
      !ctx.hasUI ||
      ctx.sessionManager
        .getBranch()
        .some(
          (entry) =>
            entry.type === "message" ||
            entry.type === "compaction" ||
            entry.type === "branch_summary",
        )
    )
      return;
    root = {
      manager: ctx.sessionManager,
      session: ctx.sessionManager.getSessionId(),
      branch: randomUUID(),
      cwd: ctx.cwd,
      reviews: new ChildReviews(),
      descendants: new Map(),
      names: new Map(),
    };
  });
  pi.on("session_tree", (_event, ctx) => retire(ctx));
  pi.on("model_select", (_event, ctx) => {
    if (
      root?.manager === ctx.sessionManager &&
      !root.coordinator &&
      !root.recipient
    ) {
      root.branch = randomUUID();
      delivery.clear(ctx);
    } else retire(ctx);
  });
  pi.on("session_shutdown", (_event, ctx) => retire(ctx));
  pi.on("tool_call", (event) => {
    if (event.toolName === NAME && event.parentToolCallId)
      return {
        block: true,
        reason: "Use the primary coordinator only from the root turn.",
      };
  });

  pi.registerTool({
    name: NAME,
    label: "Harmony Child Primary",
    description:
      "Experimental child assignment in a fresh root. Open an exact task and configured text files; then list, follow, or stop by ID. If Knowledge is enabled, optionally grant an exact read/write scope to the child or its configured secondary. Writes are limited to assigned owned records. Report-only child profiles can opt into grammar-only Patch Syntax. No shell, project file edits, plan approval or archive maintenance. Follow presents any required disclosure reviews. Issue one call per assistant tool-call message. Do not batch calls.",
    promptGuidelines: [
      "Call harmony_primary_child once per assistant message; never batch it with another tool.",
      "Each child report is available only on the next model request. Before following another job, summarize only the non-sensitive conclusion you are authorized to retain or present. Never copy raw evidence or a full report into the conversation just to keep it available.",
    ],
    parameters: OrchestrationArgs,
    async execute(id, args, signal, _update, ctx) {
      try {
        const activeRoot = root;
        const model = physicalDestination(ctx.model);
        if (
          activeRoot?.recipient &&
          !sameDestination(ctx.model, activeRoot.recipient)
        )
          retire(ctx);
        if (!activeRoot || !current(ctx) || !ctx.hasUI || !model)
          throw new Error("Primary pilot unavailable.");
        const active = signal ?? new AbortController().signal;
        const fence = delivery.fence(ctx);
        const verifyLocalRoot = readAuthority(ctx);
        const stillCurrent = (): boolean => {
          try {
            verifyLocalRoot();
            return root === activeRoot && current(ctx);
          } catch {
            return false;
          }
        };
        switch (args.action) {
          case "list":
            return status(activeRoot.coordinator?.list() ?? []);
          case "stop":
            activeRoot.coordinator?.stop(args.id);
            return status({ id: args.id, cancelled: true });
          case "follow": {
            if (!activeRoot.coordinator) return status({ ids: [] });
            if (
              await activeRoot.reviews.show(
                args.id,
                async (body, jobSignal) =>
                  (await reviewChoice(
                    ctx,
                    "Review the child secondary disclosure?",
                    body,
                    "Approve once",
                    AbortSignal.any([active, jobSignal]),
                    async () => {
                      if (!stillCurrent() || !fence())
                        throw new Error(
                          "The child review is no longer current.",
                        );
                    },
                  )) === "once",
              )
            )
              return status({ id: args.id, phase: "review_resolved" });
            let receipt: AgentToolResult | undefined;
            const following = await activeRoot.coordinator.follow(
              args.id,
              (text, recheck, projected, discarded) => {
                if (!stillCurrent() || !fence() || active.aborted)
                  throw new Error("Primary report scope changed.");
                const destination = activeRoot.recipient;
                if (!destination || !sameDestination(ctx.model, destination))
                  throw new Error("Primary recipient changed.");
                receipt = stagePrimaryReport(
                  delivery,
                  ctx,
                  id,
                  destination,
                  text,
                  active,
                  stillCurrent,
                  recheck,
                  projected,
                  discarded,
                );
              },
            );
            return (
              receipt ??
              status(
                following.phase === "report"
                  ? { phase: "withheld" }
                  : following,
              )
            );
          }
          case "open":
            break;
        }

        if (
          args.files.some(
            (file) => !exactSecondaryPath(file) || !child.files.includes(file),
          )
        )
          throw new Error("File outside the child profile.");
        const workspace = await delegationWorkspace(ctx.cwd, active);
        const project = projectAuthority(workspace);
        const def = await loadAgentDefinition(child.id, home);
        if (
          def.role !== "primary" ||
          def.permission_profile !== child.profile ||
          def.generation
        )
          throw new Error("Child profile is not available.");
        const childRevision = revision(def);
        const primaryRevision = revision(
          await loadPrimaryDefinition(agent, home),
        );
        if (
          args.knowledge &&
          (!projectKnowledgeEnabled() ||
            (args.knowledge.target === "secondary" && !child.secondary))
        ) {
          throw new Error("Configured Knowledge branch unavailable.");
        }
        const worker =
          args.knowledge?.target === "child" ? undefined : child.secondary;
        const leaf = worker
          ? await loadAgentDefinition(worker.id, home)
          : undefined;
        const unsupportedLeafDenials =
          leaf?.deny &&
          args.knowledge?.target !== "secondary" &&
          !(
            worker?.patch_syntax === true &&
            leaf.deny.every((rule) => rule.action === "patch.syntax")
          );
        if (
          worker &&
          (!leaf ||
            leaf.role !== "secondary" ||
            leaf.permission_profile !== worker.profile ||
            leaf.generation ||
            unsupportedLeafDenials)
        ) {
          throw new Error("Configured secondary role is not available.");
        }
        if (worker && !(await project.profileExists(worker.profile, active)))
          throw new Error("Secondary profile is not configured in Rust.");
        const leafRevision = leaf ? revision(leaf) : undefined;
        const live = async (abort: AbortSignal): Promise<boolean> =>
          !abort.aborted &&
          stillCurrent() &&
          sameDestination(ctx.model, model) &&
          revision(await loadPrimaryDefinition(agent, home)) ===
            primaryRevision &&
          revision(await loadAgentDefinition(child.id, home)) ===
            childRevision &&
          (!worker ||
            revision(await loadAgentDefinition(worker.id, home)) ===
              leafRevision) &&
          stillCurrent() &&
          sameDestination(ctx.model, model);
        const canCheckPatch = async (signal: AbortSignal): Promise<boolean> =>
          (await project.effect(
            "patch.syntax",
            "patch",
            signal,
            child.profile,
          )) === "allow";
        const canLeafCheckPatch = async (
          signal: AbortSignal,
        ): Promise<boolean> =>
          !!worker &&
          !!leaf &&
          (await canCheckPatch(signal)) &&
          (await project.effect(
            "patch.syntax",
            "patch",
            signal,
            worker.profile,
            leaf.deny,
          )) === "allow";
        const leafPatchSyntax =
          worker?.patch_syntax === true &&
          !args.knowledge &&
          (await canLeafCheckPatch(active));
        const verifyLeaf: SecondaryBranch["verify"] = async (preview, abort) =>
          !!worker &&
          (await authorize(preview, "dispatch", abort)) &&
          revision(await loadAgentDefinition(worker.id, home)) ===
            leafRevision &&
          (await project.effect(
            "delegate",
            worker.id,
            abort,
            child.profile,
          )) !== "deny" &&
          !abort.aborted &&
          stillCurrent();
        const nested: SecondaryBranch | undefined =
          worker && leaf
            ? {
                config: worker,
                instructions: leaf.instructions,
                ...(leafPatchSyntax && {
                  checkPatchSyntax: (text: string, signal: AbortSignal) =>
                    boundedPatchSyntax(workspace.cwd, text, signal),
                }),
                verify: verifyLeaf,
                activity(preview, phase) {
                  if (root === activeRoot)
                    activeRoot.descendants.set(preview.id, {
                      name: leaf.name,
                      phase,
                    });
                },
                review(preview, text, abort) {
                  return activeRoot.reviews.request(
                    preview.id,
                    text,
                    abort,
                    (signal) => verifyLeaf(preview, signal),
                  );
                },
              }
            : undefined;
        const baseRunner = childReportRunner({
          ...child,
          revision: childRevision,
          instructions: def.instructions,
        });
        const binding: BranchBinding = {
          session: ctx.sessionManager.getSessionId(),
          branch: activeRoot.branch,
          workspaceRevision: revision(workspace),
          authorityRevision: primaryRevision,
          recipient: recipientLabel(model),
        };
        if (
          activeRoot.binding &&
          revision(activeRoot.binding) !== revision(binding)
        ) {
          retire(ctx);
          throw new Error("Primary root binding changed.");
        }
        const ownerCurrent = (): BranchBinding | undefined =>
          stillCurrent() ? binding : undefined;
        const authorizeFiles = authorizeReadDisclosure({
          ancestor: (file, abort) => project.effect("read", file, abort),
          child: (file, abort) =>
            project.effect("read", file, abort, child.profile),
          async verifyAssignment(preview, _stage, abort) {
            return (
              (await live(abort)) &&
              preview.assignment.profileRevision === childRevision &&
              preview.assignment.recipient === baseRunner.recipient &&
              (await project.verify(abort)) &&
              (await project.effect("delegate", child.id, abort)) !== "deny" &&
              (!worker ||
                ((await project.profileExists(worker.profile, abort)) &&
                  (await project.effect(
                    "delegate",
                    worker.id,
                    abort,
                    child.profile,
                  )) !== "deny")) &&
              (await live(abort))
            );
          },
          async verifySnapshot(file, expected, abort) {
            return (
              (await project.read(file, child.id, abort)).revision === expected
            );
          },
        });
        const knowledge = args.knowledge
          ? branchKnowledge({
              ctx,
              launch: {
                binary,
                home,
                root: rootPath,
                rules: rules!,
                actor: agent,
              },
              workspace,
              child: def,
              worker: leaf,
              target: args.knowledge.target,
              scope: args.knowledge.scope,
              verify: (preview, signal) =>
                authorizeFiles(preview, "dispatch", signal),
              policyFor(definition) {
                return async (action, resources, signal) => {
                  if (
                    action !== "knowledge.read" &&
                    action !== "knowledge.write"
                  )
                    return "deny";
                  return !resources.length ||
                    (await project.effect(
                      action,
                      resources,
                      signal,
                      definition.permission_profile,
                      definition.deny,
                    )) === "allow"
                    ? "allow"
                    : "deny";
                };
              },
            })
          : undefined;
        const patchSyntax: ChildPatchSyntax | undefined =
          child.patch_syntax === true &&
          !nested &&
          !knowledge &&
          (await canCheckPatch(active))
            ? {
                async verify(preview, signal) {
                  return (
                    (await authorizeFiles(preview, "dispatch", signal)) &&
                    (await canCheckPatch(signal)) &&
                    stillCurrent()
                  );
                },
                check: (patchText, signal) =>
                  boundedPatchSyntax(workspace.cwd, patchText, signal),
              }
            : undefined;
        const runner = childReportRunner(
          { ...child, revision: childRevision, instructions: def.instructions },
          undefined,
          nested,
          knowledge,
          patchSyntax,
        );
        const authorize: PrimaryChildHost["authorize"] = async (
          preview,
          stage,
          abort,
        ) => {
          if (knowledge) {
            try {
              await knowledge.verify(preview, abort);
              return true;
            } catch {
              return false;
            }
          }
          return (
            (await authorizeFiles(preview, stage, abort)) &&
            (!patchSyntax || (await canCheckPatch(abort))) &&
            (!leafPatchSyntax || (await canLeafCheckPatch(abort))) &&
            stillCurrent()
          );
        };
        if ((await project.effect("delegate", child.id, active)) === "deny")
          throw new Error("Child assignment denied.");
        const inputs = [];
        for (const file of args.files) {
          if (
            (await project.effect("read", file, active, child.profile)) !==
            "allow"
          )
            throw new Error("Child read denied.");
          inputs.push(await project.read(file, child.id, active));
        }
        if (!stillCurrent() || !fence() || active.aborted)
          throw new Error("Primary root changed.");
        const assignment = sealAssignment({
          child: child.id,
          profileRevision: childRevision,
          recipient: runner.recipient,
          task: args.task,
          inputs,
        });
        const approved = Promise.withResolvers<boolean>();
        let lastInterrupted = "";
        const host: PrimaryChildHost = {
          reportInterruptedWrites() {
            const effects = knowledge?.writeEffects();
            if (
              !ctx.hasUI ||
              !effects ||
              (!effects.confirmed && !effects.uncertain)
            )
              return;
            const summary = `Knowledge assignment interrupted: ${effects.confirmed} confirmed write(s), ${effects.uncertain} uncertain. Check the assigned records before retrying.`;
            if (summary === lastInterrupted) return;
            lastInterrupted = summary;
            notifyOperator(ctx.ui, summary, "warning");
          },
          current: ownerCurrent,
          live,
          authorize,
          run: runner.run,
          async approve(preview, abort) {
            let ok = false;
            try {
              ok =
                (await reviewChoice(
                  ctx,
                  "Open this child primary?",
                  reviewText(
                    workspace.root,
                    model,
                    def.name,
                    def.instructions,
                    preview.assignment,
                    nested !== undefined,
                  ) +
                    (knowledge ? "\n" + knowledge.overview : "") +
                    (patchSyntax
                      ? "\nThe child may check the grammar of one patch. It cannot read patch targets or apply the patch."
                      : "") +
                    (leafPatchSyntax
                      ? "\nThe configured secondary may check one patch's grammar after its separate task review."
                      : ""),
                  "Open child",
                  AbortSignal.any([active, abort]),
                  async (review) => {
                    if (
                      !fence() ||
                      !(await authorize(preview, "dispatch", review))
                    )
                      throw new Error("Child preview is no longer authorized.");
                  },
                )) === "once";
              return ok;
            } finally {
              approved.resolve(ok);
            }
          },
        };
        activeRoot.binding = binding;
        activeRoot.recipient ??= Object.freeze({ ...model });
        const coordinator = (activeRoot.coordinator ??= new PrimaryCoordinator(
          binding,
          { current: ownerCurrent },
        ));
        const started = coordinator.open(assignment, host);
        activeRoot.names.set(started.id, def.name);
        const currentJobs = new Set(
          coordinator.operatorProgress().map((job) => job.id),
        );
        for (const names of [activeRoot.descendants, activeRoot.names]) {
          for (const id of names.keys())
            if (!currentJobs.has(id)) names.delete(id);
        }
        const ok = await approved.promise;
        return status({
          id: started.id,
          child: started.child,
          phase: ok ? "approved" : "cancelled",
        });
      } catch {
        return status({ phase: "unavailable_or_denied" });
      }
    },
  });

  return [
    {
      group: "primary",
      action: "stop",
      description: "Stop an active child primary.",
      argument: { usage: "<job-id>", required: true, valid: isJobId },
      async run(ctx, id) {
        try {
          if (!id || !current(ctx) || !root?.coordinator) throw new Error();
          root.coordinator.stop(id);
          notifyOperator(ctx.ui, "Child primary stopped.", "info");
        } catch {
          notifyOperator(
            ctx.ui,
            "No matching child primary in the active root.",
            "warning",
          );
        }
      },
    },
  ];
}
