import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { skillReloads } from "../../src/agents/primary/reload-notice.ts";
import {
  SKILL_TOOL as SKILL,
  SkillParameters as SkillParams,
} from "../../src/skills/contract.ts";
import {
  physicalDestination,
  recipientLabel,
  restrictedDelivery,
  sameDestination,
  type Transcript,
} from "../../src/interaction/delivery.ts";
import { quotedField as quote } from "../../src/interaction/quote.ts";
import {
  approvalEnded,
  directReview,
  reviewActions,
} from "../../src/interaction/review.ts";
import {
  decideStanding,
  saveStanding,
  standingEnabled,
  useStanding,
} from "../../src/permissions/operator.ts";
import { exactGrant } from "../../src/permissions/store.ts";
import {
  StandingScopeSchema,
  type GrantEntry,
} from "../../src/permissions/schema.ts";
import { READ_INTERRUPTED } from "../../src/read/external-diagnostics.ts";
import { checkPolicy, type Action } from "../../src/permissions/policy.ts";
import {
  launchProfile,
  primaryScope,
} from "../../src/permissions/primary-context.ts";
import { loadSkill } from "../../src/skills/store.ts";
import { noteAsideSkillUse } from "../../src/skills/aside.ts";
import type { CommandRoute } from "../../src/commands/router.ts";
import {
  EXTERNAL_TERMINAL_TOOL,
  registerExternalEffects,
} from "../../src/permissions/external-effects.ts";
import {
  ExternalDirectoryConsent,
  directoryKey,
} from "../../src/permissions/external-directory.ts";
import { notifyOperator } from "../../src/tui/host/operator.ts";
import { JsonlSessionClient } from "../../src/transport/session.ts";

const EXTERNAL = "harmony_read_external";
const Marker = "harmony_source_delivery";
const Withheld = "[Harmony: reviewed source was not retained.]";
const ExternalParams = Type.Object(
  { path: Type.String({ minLength: 1, maxLength: 4096 }) },
  { additionalProperties: false },
);
const FileIdentity = Type.String({ pattern: "^[0-9]+:[0-9]+$" });
const Prepared = Type.Object(
  {
    root: Type.String({ minLength: 1, maxLength: 2048 }),
    path: Type.String({ minLength: 1, maxLength: 6145 }),
    approval: Type.String({ pattern: "^[0-9a-f]{32}$" }),
    standing: Type.Optional(StandingScopeSchema),
    root_identity: Type.Optional(FileIdentity),
    directory_scope: Type.Optional(
      Type.Object(
        {
          project: Type.String({ minLength: 1, maxLength: 4096 }),
          project_identity: FileIdentity,
          root_identity: FileIdentity,
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);
const ExternalText = Type.Object(
  { path: Type.String(), text: Type.String({ maxLength: 8192 }) },
  { additionalProperties: false },
);

export default function (pi: ExtensionAPI): CommandRoute[] {
  const rules = process.env.HARMONY_PERMISSION_RULES;
  const skillsEnabled = process.env.HARMONY_SKILLS_ENABLED === "1";
  const externalRoot = process.env.HARMONY_EXTERNAL_READ_ROOT;
  const pilot =
    Boolean(externalRoot) &&
    process.env.HARMONY_EXTERNAL_DIRECTORY_PILOT === "1";
  const patch = pilot && process.env.HARMONY_EXTERNAL_PATCH_TRUSTED === "1";
  const terminal = pilot && process.env.HARMONY_EXTERNAL_TERMINAL === "1";
  const directoryConsent = new ExternalDirectoryConsent();
  const binary = process.env.HARMONY_BIN;
  const project = process.env.HARMONY_READ_ROOT;
  const home = process.env.HOME;
  const profile = launchProfile(rules);
  if (
    process.platform !== "linux" ||
    !profile ||
    (!skillsEnabled && !externalRoot)
  )
    return [];
  const primary = primaryScope(pi, profile, rules);
  const recordSkillReload = skillReloads(pi);
  const sameLaunch = (): boolean =>
    rules === process.env.HARMONY_PERMISSION_RULES &&
    externalRoot === process.env.HARMONY_EXTERNAL_READ_ROOT &&
    project === process.env.HARMONY_READ_ROOT &&
    binary === process.env.HARMONY_BIN &&
    home === process.env.HOME &&
    skillsEnabled === (process.env.HARMONY_SKILLS_ENABLED === "1") &&
    pilot ===
      (Boolean(externalRoot) &&
        process.env.HARMONY_EXTERNAL_DIRECTORY_PILOT === "1") &&
    patch === (pilot && process.env.HARMONY_EXTERNAL_PATCH_TRUSTED === "1") &&
    terminal === (pilot && process.env.HARMONY_EXTERNAL_TERMINAL === "1");

  const isSource = (msg: Transcript): boolean =>
    msg.role === "toolResult" &&
    (msg.toolName === SKILL ||
      msg.toolName === EXTERNAL ||
      msg.toolName === EXTERNAL_TERMINAL_TOOL);
  const delivery = restrictedDelivery(Marker, Withheld, isSource);
  pi.on("context", async (event, ctx) => {
    if (!sameLaunch() || !primary.check(ctx)) delivery.clear(ctx);
    const messages = await delivery.projectChecked(event.messages, ctx);
    if (messages) return { messages };
  });
  pi.on("cache_warming_decision", (_event, ctx) => {
    if (delivery.used(ctx)) return { action: "stop" };
  });
  pi.on("agent_end", (_event, ctx) => {
    delivery.clear(ctx);
  });
  pi.on("session_start", () => {
    directoryConsent.clear();
  });
  pi.on("model_select", (_event, ctx) => {
    delivery.clear(ctx);
    directoryConsent.clear();
  });
  pi.on("session_tree", (_event, ctx) => {
    delivery.clear(ctx);
    directoryConsent.clear();
  });
  pi.on("session_shutdown", (_event, ctx) => {
    delivery.clear(ctx);
    directoryConsent.clear();
  });

  function scope(ctx: ExtensionContext, signal?: AbortSignal) {
    const model = physicalDestination(ctx.model);
    if (!model) throw new Error("Harmony requires a verified model recipient.");
    const branch = delivery.fence(ctx);
    const current = (): void => {
      signal?.throwIfAborted();
      ctx.signal?.throwIfAborted();
      if (
        !branch() ||
        !sameDestination(ctx.model, model) ||
        !sameLaunch() ||
        !primary.check(ctx)
      ) {
        throw new Error("The Harmony permission or recipient scope changed.");
      }
    };
    current();
    return { model, current };
  }

  async function requirePolicy(
    ctx: ExtensionContext,
    action: Action,
    resource: string,
    signal?: AbortSignal,
  ) {
    const effect = await checkPolicy(ctx, action, [resource], signal);
    if (effect === "deny")
      throw new Error("Operation blocked by the local permission policy.");
    return effect;
  }

  if (skillsEnabled)
    pi.registerTool({
      name: SKILL,
      label: "Harmony Skill",
      description:
        "Load only the named, authorized local Harmony SKILL.md. Does not run instructions or authorize any other tool.",
      parameters: SkillParams,
      executionMode: "sequential",
      async execute(id, params, signal, _update, ctx) {
        if (!Value.Check(SkillParams, params))
          throw new Error("Invalid Harmony skill request.");
        const approved = scope(ctx, signal);
        const effect = await requirePolicy(ctx, "skill", params.id, signal);
        approved.current();
        const instructions = await loadSkill(params.id);
        approved.current();
        if (
          effect === "ask" &&
          !(await directReview(
            "Skill review was interrupted. No skill instructions were shared.",
          )(
            ctx,
            "Load this skill?",
            [
              "Skill: " + quote(params.id),
              "Recipient: " + quote(recipientLabel(approved.model)),
              "Exact instructions (JSON-escaped):",
              quote(instructions),
            ].join("\n"),
            "Load skill once",
            signal,
            { action: "skill", resources: [params.id] },
          ))
        ) {
          throw approvalEnded(
            signal,
            ctx,
            "Skill load declined: the operator cancelled the review. No skill instructions were shared. Do not load the skill through another tool.",
            "Skill review was interrupted. No skill instructions were shared.",
          );
        }
        const latest = await requirePolicy(ctx, "skill", params.id, signal);
        if (latest === "ask" && effect === "allow")
          throw new Error("The skill now requires an operator review.");
        approved.current();
        return delivery.stageChecked(
          ctx,
          SKILL,
          id,
          approved.model,
          [{ type: "text", text: instructions }],
          async () => {
            const effectNow = await requirePolicy(
              ctx,
              "skill",
              params.id,
              ctx.signal,
            );
            if (
              (effectNow === "ask" && effect === "allow") ||
              (await loadSkill(params.id)) !== instructions ||
              !sameLaunch() ||
              !primary.check(ctx)
            ) {
              throw new Error(
                "The skill or its permission scope changed; request it again.",
              );
            }
          },
          undefined,
          () => {
            recordSkillReload(ctx, params.id, instructions);
            noteAsideSkillUse(pi, ctx, params.id);
          },
        );
      },
    });

  if (externalRoot)
    pi.registerTool({
      name: EXTERNAL,
      label: "Harmony External Read",
      description:
        "Request one reviewed, bounded plain-text file under the separate launcher-authorized external directory. Supply a path relative to that directory.",
      parameters: ExternalParams,
      executionMode: "sequential",
      async execute(id, params, signal, _update, ctx) {
        if (!Value.Check(ExternalParams, params))
          throw new Error("Invalid external read request.");
        const approved = scope(ctx, signal);
        const client = new JsonlSessionClient(
          ctx.cwd,
          {},
          "Harmony external read",
          true,
        );
        let result: string;
        let remember: GrantEntry | undefined;
        let saved: GrantEntry | undefined;
        let directory: string | undefined;
        let reusedDirectory = false;
        let rememberDirectory = false;
        let revision = directoryConsent.revision();
        const requireDirectory = () => {
          if (
            (reusedDirectory || rememberDirectory) &&
            (revision !== directoryConsent.revision() ||
              (reusedDirectory && !directoryConsent.has(directory)))
          ) {
            throw new Error(
              "The external directory permission changed. Review the request again.",
            );
          }
        };
        const requireSavedGrant = () => {
          if (
            saved &&
            (!sameLaunch() ||
              !primary.check(ctx) ||
              !useStanding(ctx, "external_read", saved))
          ) {
            throw new Error(
              "The saved external read permission changed; request a fresh review.",
            );
          }
        };
        try {
          const preview = await client.request(
            "external.prepare",
            params,
            signal,
          );
          if (!Value.Check(Prepared, preview) || preview.root !== externalRoot)
            throw new Error("Invalid external read preview.");
          approved.current();
          const grant =
            preview.root_identity && standingEnabled(ctx, "external_read")
              ? exactGrant(
                  preview.standing,
                  ctx.cwd,
                  "external.read",
                  [
                    preview.root,
                    preview.root_identity,
                    preview.path,
                    approved.model,
                    rules,
                  ],
                  JSON.stringify([
                    preview.path,
                    recipientLabel(approved.model),
                  ]),
                )
              : undefined;
          directory =
            pilot && preview.directory_scope
              ? directoryKey(
                  ctx,
                  preview.root,
                  preview.directory_scope,
                  rules,
                  approved.model,
                )
              : undefined;
          const directoryAvailable = directoryConsent.has(directory);
          revision = directoryConsent.revision();
          const details = [
            "Directory: " + quote(preview.root),
            "File: " + quote(preview.path),
            "Recipient: " + quote(recipientLabel(approved.model)),
            "Read only; at most 8192 UTF-8 bytes.",
            grant
              ? "Saved permission covers this exact file, including later updates. No other path is covered."
              : "No permission is saved.",
          ];
          let choice: "once" | "remember" | "saved" | "directory" | undefined;
          if (!pilot) {
            choice = await decideStanding(
              ctx,
              "Read outside this project?",
              details.join("\n"),
              "Read this file once",
              "external_read",
              signal,
              grant,
            );
          } else if (useStanding(ctx, "external_read", grant)) {
            // A previously saved exact file read never seeds a folder decision.
            choice = "saved";
          } else {
            reusedDirectory = directoryAvailable;
            details.push(
              reusedDirectory
                ? "Directory already approved for this session; this file still requires review."
                : directory
                  ? "You can remember only this directory for this session. Future files still require review."
                  : "Directory permission cannot be remembered for this request.",
            );
            const choices: {
              key: "once" | "remember" | "directory";
              label: string;
            }[] = [{ key: "once", label: "Read this file once" }];
            if (grant)
              choices.push({
                key: "remember",
                label: "Always allow this exact scope",
              });
            if (directory && !reusedDirectory)
              choices.push({
                key: "directory",
                label: "Read once and remember this directory for this session",
              });
            choice = await reviewActions(
              ctx,
              "Read outside this project?",
              details.join("\n"),
              choices,
              signal,
            );
          }
          if (!choice) {
            throw new Error(
              signal?.aborted || ctx.signal?.aborted
                ? READ_INTERRUPTED
                : "External read declined: the operator cancelled the review. No file content was read or shared. Do not retry or proceed without this source.",
            );
          }
          if (choice === "saved" && !grant)
            throw new Error(
              "The saved approval is no longer valid. No file content was shared.",
            );
          if (choice === "remember") remember = grant;
          if (choice === "saved") saved = grant;
          rememberDirectory = choice === "directory";
          const authorize = () => {
            approved.current();
            requireSavedGrant();
            requireDirectory();
          };
          const text = await client.request(
            "external.read",
            { ...params, approval: preview.approval },
            signal,
            authorize,
          );
          if (
            !Value.Check(ExternalText, text) ||
            text.path !== preview.path ||
            Buffer.byteLength(text.text) > 8192
          )
            throw new Error("Invalid external text result.");
          result = text.text;
        } finally {
          await client.close();
        }
        approved.current();
        requireSavedGrant();
        requireDirectory();
        // Delivery owns the projection fence: appending the receipt advances the original leaf.
        const content = [{ type: "text" as const, text: result }];
        const staged =
          saved || reusedDirectory || rememberDirectory
            ? delivery.stageChecked(
                ctx,
                EXTERNAL,
                id,
                approved.model,
                content,
                async () => {
                  requireSavedGrant();
                  if (!reusedDirectory && !rememberDirectory) return;
                  requireDirectory();
                  const verify = new JsonlSessionClient(
                    ctx.cwd,
                    {},
                    "Harmony external directory",
                    true,
                  );
                  try {
                    const latest = await verify.request(
                      "external.prepare",
                      params,
                      ctx.signal,
                    );
                    // A failed lookup withholds this result, but does not prove the
                    // directory changed. Revoke only on a verified scope mismatch.
                    if (!Value.Check(Prepared, latest))
                      throw new Error("Invalid external directory recheck.");
                    if (
                      latest.root !== externalRoot ||
                      !latest.directory_scope ||
                      directoryKey(
                        ctx,
                        latest.root,
                        latest.directory_scope,
                        rules,
                        approved.model,
                      ) !== directory ||
                      !sameLaunch() ||
                      !primary.check(ctx) ||
                      !sameDestination(ctx.model, approved.model)
                    ) {
                      directoryConsent.clear();
                      throw new Error(
                        "The external directory no longer matches the review.",
                      );
                    }
                    requireDirectory();
                  } finally {
                    await verify.close();
                  }
                  requireDirectory();
                },
                undefined,
                () => {
                  if (rememberDirectory && directory && !ctx.signal?.aborted)
                    directoryConsent.remember(directory, revision);
                },
              )
            : delivery.stage(ctx, EXTERNAL, id, approved.model, content);
        if (remember) saveStanding(ctx, "external_read", remember);
        return staged;
      },
    });
  if (externalRoot && (patch || terminal))
    registerExternalEffects(pi, {
      patch,
      terminal,
      externalRoot,
      rules,
      consent: directoryConsent,
      delivery,
      scope,
      deliveryScope: (ctx, model) =>
        sameLaunch() &&
        primary.check(ctx) &&
        sameDestination(ctx.model, model) &&
        !ctx.signal?.aborted,
    });
  return pilot
    ? [
        {
          group: "permissions",
          action: "revoke-directory",
          description:
            "Forget the external directory approved for this session.",
          async run(ctx) {
            notifyOperator(
              ctx.ui,
              directoryConsent.clear()
                ? "External directory approval revoked."
                : "No external directory is remembered for this session.",
              "info",
            );
          },
        },
      ]
    : [];
}
