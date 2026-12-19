import { bindAsideSource } from "../../src/tui/aside/sources.ts";
import { WEB_BATCH_GUIDANCE } from "../../src/codemode/effects/web/batch-guidance.ts";
import { validateWebScriptSyntax } from "../../src/codemode/effects/web/web-script-syntax.ts";
import { CODEMODE_SOURCE_GRAMMAR } from "@earendil-works/pi-codemode";
import type {
  ExtensionAPI,
  ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { withScriptScope } from "../../src/codemode/authority.ts";
import { registerContinuationDiscoveryDelivery } from "../../src/codemode/continuations/continuation-discovery-delivery.ts";
import {
  mediatedWebDelivery,
  mediatedWebEnabled,
  registerMediatedWebDelivery,
  runMediatedWeb,
  webProjection,
} from "../../src/codemode/effects/web/mediated-web.ts";
import {
  APPLY_PATCH_TOOL,
  mediatedPatchEnabled,
  runMediatedPatch,
} from "../../src/codemode/effects/patch/mediated-patch.ts";
import {
  mediatedTerminalEnabled,
  registerMediatedTerminalDelivery,
  runMediatedTerminal,
  TERMINAL_TOOL,
} from "../../src/codemode/effects/terminal/mediated-terminal.ts";
import {
  openPatchStatusJournal,
  patchStatusCommand,
  patchStatusEnabled,
} from "../../src/codemode/effects/patch/patch-status.ts";
import { workerEnabled } from "../../src/codemode/effects/secondary/secondary-worker.ts";
import { compositionEnabled } from "../../src/codemode/effects/secondary/secondary-composition.ts";
import {
  DELEGATE_TOOL,
  mediatedSecondaryEnabled,
  registerMediatedSecondary,
  runMediatedSecondary,
} from "../../src/codemode/effects/secondary/mediated-secondary.ts";
import { runContinuationTool } from "../../src/codemode/continuations/pi-tool.ts";
import { runReplTool } from "../../src/codemode/repl/pi-tool.ts";
import { executeScript } from "../../src/codemode/runtime.ts";
import {
  CODE_TOOL,
  codeModeEnabled,
  scriptTool,
} from "../../src/codemode/policy.ts";
import { boundedScript } from "../../src/codemode/source.ts";
import {
  physicalDestination,
  sameDestination,
} from "../../src/interaction/delivery.ts";
import {
  launchProfile,
  primaryScope,
} from "../../src/permissions/primary-context.ts";
import { readAuthority } from "../../src/read/delivery.ts";
import type { CommandRoute } from "../../src/commands/router.ts";
import type { ScriptBroker } from "../../src/codemode/broker.ts";
import { CodeModeJobs, JOB_TOOL } from "../../src/codemode/jobs/jobs.ts";

import {
  jobCommands,
  registerCodeModeJobTool,
} from "../../src/codemode/jobs/pi-tool.ts";
import {
  checkpointJob,
  recoverJobs,
} from "../../src/codemode/jobs/recovery.ts";
export default function (
  pi: ExtensionAPI,
  permits: (tool: string) => boolean,
  broker: ScriptBroker,
): CommandRoute[] {
  if (!codeModeEnabled()) return [];
  const available = (tool: { name: string }): boolean =>
    scriptTool(tool.name) && broker.has(tool.name) && permits(tool.name);
  const rules = process.env.HARMONY_PERMISSION_RULES;
  const patchRecovery = mediatedPatchEnabled() && patchStatusEnabled();
  const continuationEnabled = process.env.HARMONY_CODEMODE_CONTINUATION === "1";
  if (continuationEnabled) registerContinuationDiscoveryDelivery(pi);
  registerMediatedWebDelivery(pi);
  registerMediatedTerminalDelivery(pi);
  const delegationEnabled = mediatedSecondaryEnabled();
  if (delegationEnabled) registerMediatedSecondary(pi);
  const replEnabled = process.env.HARMONY_CODEMODE_REPL === "1";
  const scope = primaryScope(pi, launchProfile(rules), rules);
  const jobs = new CodeModeJobs();
  bindAsideSource(pi, "Code Mode", (ctx) => {
    if (
      !codeModeEnabled() ||
      process.env.HARMONY_PERMISSION_RULES !== rules ||
      !permits(CODE_TOOL) ||
      !pi.getActiveTools().includes(CODE_TOOL)
    )
      return [];
    const { running, completed, failed, cancelled } = jobs.summary(
      ctx.sessionManager,
    );
    return [
      ...(running ? [running + " running"] : []),
      ...(completed ? [completed + " ready to retrieve"] : []),
      ...(failed || cancelled
        ? [
            [
              failed ? failed + " failed" : "",
              cancelled ? cancelled + " cancelled" : "",
            ]
              .filter(Boolean)
              .join(" · "),
          ]
        : []),
    ];
  });
  const invalidate = (): void => jobs.clear();
  pi.on("session_start", invalidate);
  pi.on("session_shutdown", invalidate);
  pi.on("session_tree", invalidate);
  pi.on("model_select", invalidate);

  registerCodeModeJobTool(
    pi,
    jobs,
    (ctx) => permits(JOB_TOOL) && scope.check(ctx),
  );

  pi.registerTool({
    name: CODE_TOOL,
    label: "Harmony Code Mode",
    parameters: Type.Object(
      {
        code: Type.String({
          description:
            'JavaScript. Read text inside scripts with return await tools.harmony_script_read({path: "README.md"}).',
        }),
      },
      { additionalProperties: false },
    ),
    constrainedSampling: {
      type: "grammar",
      variants: { openai_lark: CODEMODE_SOURCE_GRAMMAR },
    },
    exposure: "model-only",
    description:
      'Inside harmony_execute, read text with return await tools.harmony_script_read({path: "README.md"}). List directories with tools.harmony_script_list; search by filename with tools.harmony_find. The top-level names harmony_read and harmony_ls are not callable inside scripts. ' +
      "Discovery is optional: await api(name) or await describeTool(name) returns signature text, not tool results. Then invoke the documented tools.<name> function. " +
      "If any call can be denied or fail, use await Promise.allSettled([...]) or catch it separately so one rejection does not discard successful results. Use return or text() to emit results; a bare expression does not display them. " +
      "Normal scripts cannot use network, shell, writes, or operator approvals. If an ordinary read requires approval, leave it to a separate top-level Harmony call; never work around a denial. " +
      "Put any options on the first line as // @options: {JSON}, then put the code on the next line. Choose only one special mode. " +
      'For a read-only job, use {"background":true} or a foreground wait in ms via timeout. Wait for the completion notice, then use harmony_code_job once.' +
      (mediatedWebEnabled()
        ? ' Web: declare {"web":{"kind":"fetch","url":"https://example.org/"}} or {"web":{"kind":"search","query":"public terms"}}; use return await webResult(). For a fixed array of up to three, use return await webResults(). Requires configured Web access and operator review; the VM has no callable tools.'
        : "") +
      (mediatedPatchEnabled()
        ? ' Patch: declare {"patch":"exact patch text"} and use a lone semicolon as the body. Pi reviews the diff before any write.'
        : "") +
      (mediatedTerminalEnabled()
        ? ' Terminal: declare {"terminal":"literal command"} with a lone semicolon body. An isolated foreground command requires operator review; no stdin or background.'
        : "") +
      (delegationEnabled
        ? ' Delegate: declare {"delegate":{"kind":"agent","agent":"eligible-id","task":"literal task"}} with a lone semicolon body. Agent accepts up to four eligible files; kind "model" sends one text-only request without files or tools.'
        : "") +
      (delegationEnabled && compositionEnabled()
        ? ' Delegate kind "compose" takes analysis and synthesis objects with agent and task (only analysis can list files). Each stage needs separate review.'
        : "") +
      (delegationEnabled && workerEnabled()
        ? ' Delegate kind "worker" takes agent, task, followup and up to two eligible files. Pi reviews each task separately and closes the worker at the end.'
        : "") +
      (continuationEnabled
        ? ' Continuation: {"continuation":"start"} saves a generator that yields "harmony_status" once. "async" supports eligible sequential calls. Resume with {"continuation":"checkpoint-id"} and a lone semicolon body; do not redispatch confirmed calls.'
        : "") +
      (replEnabled
        ? ' REPL has no tools. For {"repl":true}, use store(key,value) and return load(key) to display data. A {"repl":"lexical"} cell displays its final expression and preserves its bindings within the verified session.'
        : ""),
    promptSnippet:
      "Compose tools in JavaScript (use tools.harmony_script_read for text and tools.harmony_script_list for directories).",
    promptGuidelines: [
      "In harmony_execute, call tools.harmony_script_read for text and tools.harmony_script_list for directories. Never put the top-level harmony_read or harmony_ls inside the script.",
      "api() only returns signatures. Use await tools.<name>(args) and return evidence. For parallel permission checks, use Promise.allSettled so allowed results survive a rejection.",
      ...(mediatedWebEnabled() ? [WEB_BATCH_GUIDANCE] : []),
    ],
    defaultActive: true,
    executionMode: "sequential",
    async execute(id, input, signal, _update, ctx) {
      const model = physicalDestination(ctx.model);
      const leaf = ctx.sessionManager.getLeafId();
      const verifyWorkspace = readAuthority(ctx);
      const turn = AbortSignal.any([
        ...(signal ? [signal] : []),
        ...(ctx.signal ? [ctx.signal] : []),
      ]);
      const session = ctx.sessionManager.getSessionId();
      const check = (): void => {
        if (
          !codeModeEnabled() ||
          !permits(CODE_TOOL) ||
          process.env.HARMONY_PERMISSION_RULES !== rules ||
          !scope.check(ctx) ||
          !model ||
          !sameDestination(ctx.model, model) ||
          ctx.sessionManager.getSessionId() !== session ||
          !leaf ||
          !ctx.sessionManager.getBranch().some((entry) => entry.id === leaf)
        )
          throw new Error(
            "Code Mode no longer belongs to the approved session scope.",
          );
        verifyWorkspace();
      };
      check();
      const source = boundedScript(input);
      if (source.delegate) {
        if (!delegationEnabled || !model)
          throw new Error(
            "Code Mode delegation is disabled or the recipient cannot be verified.",
          );
        return runMediatedSecondary(
          ctx,
          id,
          model,
          source.delegate,
          turn,
          pi.getThinkingLevel(),
          () => {
            check();
            if (
              !permits(DELEGATE_TOOL) ||
              !ctx.tools.some((tool) => tool.name === DELEGATE_TOOL)
            ) {
              throw new Error(
                "Delegation is outside the active primary profile.",
              );
            }
          },
        );
      }
      if (source.terminal !== undefined) {
        if (!model)
          throw new Error(
            "Code Mode Terminal requires a verified model recipient.",
          );
        return runMediatedTerminal(
          ctx,
          id,
          model,
          source.terminal,
          turn,
          () => {
            check();
            if (
              !permits(TERMINAL_TOOL) ||
              !ctx.tools.some((tool) => tool.name === TERMINAL_TOOL)
            ) {
              throw new Error(
                "Terminal is outside the active primary profile.",
              );
            }
          },
        );
      }
      if (source.patch !== undefined) {
        const journal = patchRecovery
          ? openPatchStatusJournal(pi, ctx)
          : undefined;
        return runMediatedPatch(
          ctx,
          id,
          source.patch,
          turn,
          () => {
            check();
            if (
              !permits(APPLY_PATCH_TOOL) ||
              !ctx.tools.some((tool) => tool.name === APPLY_PATCH_TOOL)
            ) {
              throw new Error(
                "The patch is outside the active primary profile.",
              );
            }
          },
          journal,
        );
      }
      if (source.web) {
        if (!model || !ctx.hasUI)
          throw new Error(
            "Mediated web access requires an interactive operator and a verified model.",
          );
        await validateWebScriptSyntax(source.code, turn);
        const { output, authorize } = await runMediatedWeb(
          ctx,
          id,
          model,
          source.web,
          turn,
          (name) => {
            check();
            if (
              !permits(name) ||
              !ctx.tools.some((tool) => tool.name === name)
            ) {
              throw new Error(
                "The web operation is outside the active profile.",
              );
            }
          },
        );
        await authorize();
        const result = await executeScript({
          source,
          tools: [],
          signal: turn,
          webEvidence: output,
          async call() {
            throw new Error("Mediated web scripts cannot call tools.");
          },
        });
        await authorize();
        return {
          ...mediatedWebDelivery.stageChecked(
            ctx,
            CODE_TOOL,
            id,
            model,
            [
              {
                type: "text",
                text: webProjection(
                  result.content
                    .flatMap((part) =>
                      part.type === "text" ? [part.text] : [],
                    )
                    .join("\n"),
                ),
              },
            ],
            authorize,
          ),
          ...(result.isError ? { isError: true } : {}),
        };
      }
      if (source.continuation)
        return runContinuationTool(
          pi,
          ctx,
          id,
          model,
          rules,
          source,
          check,
          turn,
          available,
          continuationEnabled,
        );
      if (source.repl)
        return runReplTool(pi, ctx, rules, source, check, turn, replEnabled);
      const tools = ctx.tools.filter(available);
      const names = new Set(tools.map((tool) => tool.name));
      const admission = await jobs.start({
        owner: ctx.sessionManager,
        waitMs: source.waitMs,
        background: source.background,
        turn,
        check,
        checkpoint: (job) => checkpointJob(pi, ctx, job, check),
        notice(job) {
          // Only a status crosses the turn boundary automatically.
          pi.sendMessage(
            {
              customType: "harmony-codemode-completion",
              display: true,
              content:
                "Harmony Code Mode " +
                job.id +
                " " +
                job.state +
                (job.state === "completed" || job.state === "failed"
                  ? ". Retrieve its result with harmony_code_job."
                  : "."),
              details: job,
            },
            { triggerTurn: job.state !== "cancelled", deliverAs: "followUp" },
          );
        },
        async run(active, foreground) {
          let count = 0;
          const restricted: ExtensionToolContext = {
            ...ctx,
            tools,
            signal: active,
          };
          return executeScript({
            source,
            tools,
            signal: active,
            async call(name, args, workerSignal) {
              check();
              const callSignal = AbortSignal.any([active, workerSignal]);
              callSignal.throwIfAborted();
              if (!names.has(name) || !permits(name) || count >= 16)
                throw new Error(
                  "Unavailable tool or Code Mode call budget exhausted.",
                );
              const child = id + "/" + ++count;
              const outcome = await withScriptScope(
                ctx.sessionManager,
                id,
                () =>
                  foreground()
                    ? ctx.executeTool(name, args, { signal: callSignal })
                    : broker.execute(name, child, args, callSignal, restricted),
              );
              callSignal.throwIfAborted();
              check();
              return outcome;
            },
          });
        },
      });
      if (admission.kind === "foreground") return admission.result;
      return {
        content: [{ type: "text", text: JSON.stringify(admission.job) }],
        details: admission.job,
      };
    },
  });
  const routes = jobCommands(jobs, async (ctx) =>
    permits(JOB_TOOL) && scope.check(ctx)
      ? recoverJobs(ctx)
      : { kind: "unavailable" },
  );
  if (patchRecovery)
    routes.push(
      patchStatusCommand((ctx) => {
        if (
          !mediatedPatchEnabled() ||
          !permits(APPLY_PATCH_TOOL) ||
          !scope.check(ctx)
        )
          throw new Error("Patch status is outside the active scope.");
      }),
    );
  return routes;
}
