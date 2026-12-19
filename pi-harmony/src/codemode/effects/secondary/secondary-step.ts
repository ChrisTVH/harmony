import { randomUUID } from "node:crypto";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { Value } from "typebox/value";
import { requireSecondary } from "../../../agents/definitions/definition.ts";
import { loadGuidance } from "../../../agents/guidance.ts";
import { loadAgentDefinition } from "../../../agents/definitions/store.ts";
import {
  recipientLabel,
  type Destination,
} from "../../../interaction/delivery.ts";
import { quotedField } from "../../../interaction/quote.ts";
import { SnapshotFrame } from "../../../agents/delegation/snapshot.ts";
import { exactSecondaryPath } from "../../../agents/delegation/artifact.ts";
import { authorizeSecondaryEffect } from "../../../agents/delegation/authorization.ts";
import {
  authorizeSecondaryInputs,
  secondaryAuthority,
} from "../../../agents/delegation/authority.ts";
import {
  secondaryEndpoint,
  selectSecondary,
  type Selection,
} from "../../../agents/delegation/config.ts";
import {
  sameSecondaryRun,
  secondaryRun,
  secondaryThinkingLabel,
  type SecondaryInheritance,
} from "../../../agents/delegation/generation.ts";
import {
  SecondaryJob,
  type Intent,
  type Snapshot,
} from "../../../agents/delegation/job.ts";
import { verifiedSecondaryFor } from "../../../agents/delegation/provider.ts";
import {
  delegationWorkspace,
  sameWorkspace,
} from "../../../agents/delegation/workspace.ts";
import { request } from "../../../transport/request.ts";
import { parsePolicyDecision } from "../../../permissions/schema.ts";
import { boundedPatchSyntax } from "../../../patch/syntax-receipt.ts";
import type { SecondaryStep } from "./secondary-composition.ts";

const askModel = verifiedSecondaryFor("code-model");
const askWorker = verifiedSecondaryFor("code-worker");

type Admit = (bytes: number) => void;
export interface PreparedSecondaryStep {
  recipient: string;
  authorize(signal: AbortSignal): Promise<void>;
  verifyEvidence(signal: AbortSignal): Promise<void>;
  review(task: string): string[];
  execute(
    task: string,
    active: AbortSignal,
    authorize: (signal: AbortSignal) => Promise<void>,
    admit?: Admit,
  ): Promise<string>;
}

interface Preparation {
  ctx: ExtensionToolContext;
  primary: Destination;
  generationDefaults: SecondaryInheritance;
  input: SecondaryStep;
  selection: Selection;
  home: string;
  signal: AbortSignal;
  check(): void;
  scoped<T>(call: () => T): T;
  maxCalls?: number;
}

export async function prepareSecondaryStep(
  options: Preparation,
): Promise<PreparedSecondaryStep> {
  const { ctx, primary, input, selection, home, signal, check, scoped } =
    options;
  if (
    !input.task.trim() ||
    Buffer.byteLength(input.task) > 2048 ||
    input.task.includes("\0")
  ) {
    throw new Error("Code Mode delegation requires a bounded task.");
  }
  const grammar = input.kind === "agent" && input.patch_syntax === true;
  let grammarUsed = false;
  const paths = input.kind === "agent" ? [...(input.files ?? [])] : [];
  if (!paths.every(exactSecondaryPath))
    throw new Error("Use only exact relative snapshot paths.");
  const chosen = selectSecondary(selection, input.agent, paths);
  check();
  const definition = requireSecondary(
    await loadAgentDefinition(chosen.id, home),
  );
  const policy = secondaryAuthority(
    ctx,
    definition,
    chosen.permission_profile,
    home,
  );
  const resolveRun = () =>
    secondaryRun(
      secondaryEndpoint(process.env, true),
      definition.generation,
      ctx.modelRegistry,
      options.generationDefaults,
    );
  const run = resolveRun();
  const controls = {
    ...run.controls,
    maxSteps: Math.min(
      run.controls.maxSteps,
      input.kind === "model" ? 1 : (options.maxCalls ?? 6),
    ),
  };
  if (paths.length + (grammar ? 1 : 0) >= controls.maxSteps) {
    throw new Error(
      "The secondary profile does not have enough model calls for its snapshots, requested checks and final answer.",
    );
  }
  const guidance =
    input.kind === "agent" ? await loadGuidance("secondary", home) : undefined;
  check();
  const workspace = await scoped(() => delegationWorkspace(ctx.cwd, signal));
  const intent: Intent = { kind: "analysis" };
  const authorize = (active: AbortSignal): Promise<void> =>
    scoped(async () => {
      active.throwIfAborted();
      check();
      if (!sameWorkspace(workspace, await delegationWorkspace(ctx.cwd, active)))
        throw new Error("The delegation workspace changed.");
      await policy.verify(active);
      await authorizeSecondaryEffect(
        policy,
        chosen.id,
        intent,
        active,
        workspace,
      );
      await authorizeSecondaryInputs(policy, workspace, paths, active);
      if (grammar) {
        const parent = parsePolicyDecision(
          await request("permissions.check", ctx.cwd, active, {
            params: { action: "patch.syntax", resources: ["patch"] },
          }),
        );
        if (
          parent.effect !== "allow" ||
          (await policy.check("patch.syntax", ["patch"], active)) !== "allow"
        ) {
          throw new Error(
            "Code Mode Patch Syntax requires Allow from both primary and secondary policy.",
          );
        }
      }
      if (
        guidance &&
        (await loadGuidance("secondary", home)).revision !== guidance.revision
      ) {
        throw new Error("The approved secondary instructions changed.");
      }
      await policy.verify(active);
      check();
      active.throwIfAborted();
      if (!sameSecondaryRun(run, resolveRun())) {
        throw new Error("The approved secondary recipient changed.");
      }
    });

  await authorize(signal);
  const snapshot = async (
    path: string,
    active: AbortSignal,
  ): Promise<Snapshot> => {
    active.throwIfAborted();
    check();
    const result = await scoped(() =>
      request("read.delegated", ctx.cwd, active, {
        params: { path, agent: chosen.id, secondary: policy.limits },
      }),
    );
    if (
      !Value.Check(SnapshotFrame, result) ||
      result.path !== path ||
      Buffer.byteLength(result.text) > 4096
    ) {
      throw new Error(
        "The returned snapshot does not match the approved scope.",
      );
    }
    return result;
  };
  const files: Snapshot[] = [];
  for (const path of paths) files.push(await snapshot(path, signal));

  const recipient = run.endpoint.label + " / " + run.endpoint.model;
  return {
    recipient,
    authorize,
    async verifyEvidence(active) {
      await authorize(active);
      for (const file of files) {
        const latest = await snapshot(file.path, active);
        if (latest.text !== file.text)
          throw new Error(
            "The worker snapshot has changed. Start with a new approval.",
          );
      }
      await authorize(active);
    },
    review(task) {
      return [
        "Profile: " + quotedField(chosen.id),
        "Recipient: " +
          quotedField(run.endpoint.label + " / " + run.endpoint.model),
        "Result recipient: " + quotedField(recipientLabel(primary)),
        "Workspace: " + quotedField(workspace.cwd),
        "Maximum model calls: " + controls.maxSteps,
        "Temperature: " + (run.controls.temperature ?? "provider default"),
        "Top P: " + (run.controls.topP ?? "provider default"),
        "Thinking: " +
          secondaryThinkingLabel(
            run.controls,
            definition.generation?.thinking === undefined,
          ),
        "Task (exact text): " + quotedField(task),
        ...(input.kind === "agent"
          ? [
              "Secondary instructions: " + quotedField(definition.instructions),
              ...(guidance?.layers ?? []).map(
                (layer) => layer.file + ": " + quotedField(layer.content),
              ),
            ]
          : []),
        ...files.flatMap((file) => [
          "Snapshot: " + quotedField(file.path),
          quotedField(file.text),
        ]),
        ...(files.length ? [] : ["No project files are shared."]),
        "No inherited chat, shell, writes, network tools, operator questions or agent delegation.",
        ...(grammar
          ? [
              "One Harmony Patch Syntax grammar check for model-supplied text. No project files are opened or changed.",
            ]
          : []),
      ];
    },
    async execute(task, active, authorizeRun, admit) {
      await authorizeRun(active);
      if (input.kind === "model") {
        const reply = await askModel(
          run.endpoint,
          [{ role: "user", content: task }],
          active,
          { read: false, question: false },
          controls,
          admit,
        );
        if (reply.kind !== "answer")
          throw new Error("Expected a final text result.");
        await authorizeRun(active);
        return reply.text;
      }
      const job = new SecondaryJob(
        randomUUID(),
        { manager: ctx.sessionManager, cwd: ctx.cwd, model: primary },
        run.endpoint,
        definition,
        task,
        [...files],
        false,
        intent,
        workspace,
        [],
        guidance,
        controls,
      );
      try {
        const result = await job.wait(
          active,
          async (endpoint, messages, active, available, settings) => {
            const { patchSyntax, ...other } = available;
            const reply = await askWorker(
              endpoint,
              messages,
              active,
              patchSyntax && !grammarUsed ? available : other,
              settings,
              admit,
            );
            if (
              reply.kind === "patch-syntax" ||
              reply.kind === "patch-syntax-limit"
            )
              grammarUsed = true;
            return reply;
          },
          authorizeRun,
          undefined,
          undefined,
          grammar
            ? {
                async checkPatchSyntax(text, active) {
                  await authorizeRun(active);
                  const receipt = await scoped(() =>
                    boundedPatchSyntax(ctx.cwd, text, active),
                  );
                  await authorizeRun(active);
                  return receipt;
                },
              }
            : undefined,
        );
        if (result.kind !== "completed")
          throw new Error("This pilot cannot ask operator questions.");
        await authorizeRun(active);
        return result.text;
      } finally {
        job.close();
      }
    },
  };
}
