// Private project preference commands. None are exposed to the primary model.
import { isAbsolute } from "node:path";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { CommandRoute } from "../commands/router.ts";
import { quotedField } from "../interaction/quote.ts";
import { reviewChoice } from "../interaction/review.ts";
import { notifyOperator } from "../tui/host/operator.ts";
import {
  choices,
  requestMemoryBroker,
  type ProjectMemoryLaunch,
} from "./client.ts";

const closed = { additionalProperties: false };
export const projectSlots = [
  "test-scope",
  "review-order",
  "reference-order",
] as const;
export type ProjectSlot = (typeof projectSlots)[number];
export const defaultProjectSlot: ProjectSlot = "test-scope";
export const isProjectSlot = (input: string): input is ProjectSlot =>
  projectSlots.some((slot) => slot === input);
const Preference = Type.Union([
  Type.Literal("targeted-tests"),
  Type.Literal("full-suite"),
  Type.Literal("blocking-first"),
  Type.Literal("file-by-file"),
  Type.Literal("local-first"),
  Type.Literal("official-first"),
]);
const accepts = (slot: ProjectSlot, value: string) =>
  choices[slot].some((choice) => choice === value);
export const projectSlotArgument = {
  usage: "[test-scope | review-order | reference-order]",
  required: false,
  valid: isProjectSlot,
  choices: () => projectSlots.map((value) => ({ value, label: value })),
};
const Inspect = Type.Object(
  {
    override: Type.Union([
      Type.Null(),
      Type.Object(
        {
          value: Preference,
          revision: Type.String({ pattern: "^[a-f0-9]{32}(?![\\s\\S])" }),
          updated_utc: Type.String({ pattern: "^[0-9]{4}-[0-9]{2}-[0-9]{2}$" }),
        },
        closed,
      ),
    ]),
    global_default: Type.Union([Type.Null(), Preference]),
  },
  closed,
);
const Summary = Type.Object(
  {
    entries: Type.Array(
      Type.Object(
        {
          slot: Type.Union([
            Type.Literal("test-scope"),
            Type.Literal("review-order"),
            Type.Literal("reference-order"),
          ]),
          value: Preference,
          updated_utc: Type.String({ pattern: "^[0-9]{4}-[0-9]{2}-[0-9]{2}$" }),
        },
        closed,
      ),
      { maxItems: projectSlots.length },
    ),
  },
  closed,
);
const Recovery = Type.Object(
  {
    revisions: Type.Array(
      Type.String({ pattern: "^[a-f0-9]{32}(?![\\s\\S])" }),
      { minItems: 1, maxItems: 1 },
    ),
  },
  closed,
);
const OverrideStatus = Type.Union([
  Type.Literal("current"),
  Type.Literal("changed"),
  Type.Literal("unavailable"),
]);
const OverrideChecks = Type.Object(
  {
    results: Type.Array(
      Type.Object(
        {
          slot: Type.Union([
            Type.Literal("test-scope"),
            Type.Literal("review-order"),
            Type.Literal("reference-order"),
          ]),
          status: OverrideStatus,
        },
        closed,
      ),
      { minItems: 1, maxItems: projectSlots.length },
    ),
  },
  closed,
);
const Verified = Type.Object({ verified: Type.Literal(true) }, closed);
const Saved = Type.Object({ saved: Type.Literal(true) }, closed);
const Forgotten = Type.Object({ forgotten: Type.Literal(true) }, closed);
const values = projectSlots.flatMap((slot) =>
  choices[slot].map((value) => `${slot}=${value}`),
);

export type ProjectMemoryState = import("typebox").Static<typeof Inspect>;
export type ProjectOverride = NonNullable<ProjectMemoryState["override"]>;

export function projectMemoryAccess(
  binary: string,
  home: string,
  rules: string | undefined,
) {
  const root = process.env.HARMONY_READ_ROOT;
  const binding = process.env.HARMONY_MEMORY_PROJECT_BINDING;
  if (
    process.env.HARMONY_MEMORY_PROJECT_PROBE !== "1" ||
    process.env.HARMONY_MCP_ONLY !== "0" ||
    !root ||
    !isAbsolute(root) ||
    !rules ||
    !binding ||
    !/^[a-f0-9]{64}(?![\s\S])/u.test(binding)
  )
    return;
  const current = () =>
    process.env.HARMONY_READ_ROOT === root &&
    process.env.HARMONY_MEMORY_PROJECT_BINDING === binding &&
    process.env.HARMONY_MEMORY_PROJECT_PROBE === "1" &&
    process.env.HARMONY_MCP_ONLY === "0" &&
    process.env.HARMONY_REQUIRE_READ_ROOT === "1";
  const request = (ctx: ExtensionContext, input: object) => {
    if (!current()) throw new Error("Project Memory scope changed.");
    const launch: ProjectMemoryLaunch = { root, binding, rules, cwd: ctx.cwd };
    return requestMemoryBroker(binary, home, input, ctx.signal, launch);
  };
  const inspect = async (
    ctx: ExtensionContext,
    slot = defaultProjectSlot,
  ): Promise<ProjectMemoryState> => {
    const state = await request(ctx, { action: "inspect", slot });
    if (
      !current() ||
      !Value.Check(Inspect, state) ||
      (state.override &&
        (state.global_default !== null ||
          !accepts(slot, state.override.value))) ||
      (state.global_default !== null && !accepts(slot, state.global_default))
    ) {
      throw new Error("Invalid project Memory response.");
    }
    return state;
  };
  type Check = { slot: ProjectSlot; revision: string };
  const checkOverrides = async (
    ctx: ExtensionContext,
    checks: readonly Check[],
  ) => {
    const state = await request(ctx, { action: "check_overrides", checks });
    if (
      !current() ||
      !Value.Check(OverrideChecks, state) ||
      state.results.length !== checks.length ||
      !state.results.every((entry, index) => entry.slot === checks[index]?.slot)
    ) {
      throw new Error("Invalid project Memory verification.");
    }
    return new Map(state.results.map(({ slot, status }) => [slot, status]));
  };
  const verify = async (ctx: ExtensionContext, checks: readonly Check[]) => {
    const state = await request(ctx, { action: "verify", checks });
    if (!current() || !Value.Check(Verified, state))
      throw new Error("Invalid project Memory verification.");
  };
  const summary = async (ctx: ExtensionContext) => {
    const state = await request(ctx, { action: "summary" });
    if (
      !current() ||
      !Value.Check(Summary, state) ||
      new Set(state.entries.map((entry) => entry.slot)).size !==
        state.entries.length ||
      state.entries.some((entry) => !accepts(entry.slot, entry.value))
    ) {
      throw new Error("Invalid project Memory summary.");
    }
    return state.entries;
  };
  return { root, current, request, inspect, checkOverrides, verify, summary };
}

export type ProjectMemoryAccess = NonNullable<
  ReturnType<typeof projectMemoryAccess>
>;

export function projectMemoryRoutes(
  access: ProjectMemoryAccess,
  eligible: (ctx: ExtensionContext, bind?: boolean) => boolean,
  epochFor: (ctx: ExtensionContext) => object | undefined,
  failure: (ctx: ExtensionContext, error: unknown) => void,
): CommandRoute[] {
  const { root, current: launchCurrent } = access;

  const route = (
    action: "show" | "set" | "forget" | "summary",
  ): CommandRoute => ({
    group: "memory",
    action: `project-${action}`,
    menu: () => ({
      section: "Project Memory",
      label: {
        summary: "Saved preferences",
        show: "Inspect a preference",
        set: "Set a preference",
        forget: "Remove a preference",
      }[action],
    }),
    description:
      action === "summary"
        ? "Show a read-only summary of this project's saved preferences."
        : action === "show"
          ? "Inspect a local preference for this project."
          : action === "set"
            ? "Review and save a preference for this project, without granting model access."
            : "Review and remove a preference for this project.",
    ...(action !== "summary" && {
      argument:
        action === "set"
          ? {
              usage: "<preference=value>",
              required: true,
              valid: (value: string) => values.includes(value),
              choices: () => values.map((value) => ({ value, label: value })),
            }
          : projectSlotArgument,
    }),
    async run(ctx, argument) {
      if (!launchCurrent() || !ctx.isIdle() || !eligible(ctx, true)) {
        notifyOperator(
          ctx.ui,
          "Project Memory needs an idle, verified Harmony primary in the launch project.",
          "warning",
        );
        return;
      }
      const owner = ctx.sessionManager;
      const epoch = epochFor(ctx);
      const session = owner.getSessionId();
      const leaf = owner.getLeafId();
      const cwd = ctx.cwd;
      const current = () =>
        launchCurrent() &&
        ctx.sessionManager === owner &&
        ctx.cwd === cwd &&
        owner.getSessionId() === session &&
        owner.getLeafId() === leaf &&
        epochFor(ctx) === epoch &&
        ctx.isIdle() &&
        eligible(ctx);
      const request = (input: object) => access.request(ctx, input);
      try {
        const label = `Project: ${quotedField(root)}`;
        if (action === "summary") {
          const entries = await access.summary(ctx);
          if (!current()) return;
          const lines = entries.map(
            (entry) =>
              `[stated] ${entry.slot} = ${entry.value} · ${entry.updated_utc} UTC`,
          );
          notifyOperator(
            ctx.ui,
            [
              label,
              "Project Memory · saved overrides only",
              ...(lines.length ? lines : ["No project overrides saved."]),
              "Local view only. This does not share or export Memory.",
            ].join("\n"),
            "info",
          );
          return;
        }
        const [slot, value] = (argument ?? defaultProjectSlot).split("=");
        if (
          !slot ||
          !isProjectSlot(slot) ||
          (action === "set" &&
            (!argument || !values.includes(argument) || value === undefined))
        )
          return;
        const state = await access
          .inspect(ctx, slot)
          .catch(async (error: unknown) => {
            if (action !== "forget" || !current()) throw error;
            const review = await request({ action: "inspect_damaged", slot });
            if (!current()) return;
            if (!Value.Check(Recovery, review)) throw error;
            if (
              (await reviewChoice(
                ctx,
                "Remove this invalid project preference?",
                `${label}\nField: ${slot}. The value could not be verified and was withheld. Global Memory will not change.`,
                "Remove invalid project preference",
                ctx.signal,
              )) !== "once" ||
              !current()
            )
              return;
            const receipt = await request({
              action: "forget_damaged",
              slot,
              expected: review.revisions,
            });
            if (!Value.Check(Forgotten, receipt))
              throw new Error("Invalid project Memory receipt.");
            if (current())
              notifyOperator(
                ctx.ui,
                "Invalid project preference removed. Global Memory was not changed.",
                "info",
              );
          });
        if (!state || !current()) return;
        if (action === "show") {
          const summary = state.override
            ? `[stated] ${slot} = ${state.override.value} · ${state.override.updated_utc} UTC`
            : `No project override. Global default: ${state.global_default ?? "(not set)"}`;
          notifyOperator(ctx.ui, `${label}\n${summary}`, "info");
          return;
        }
        if (action === "forget") {
          if (!state.override) {
            notifyOperator(
              ctx.ui,
              "There is no project override to remove.",
              "info",
            );
            return;
          }
          if (
            (await reviewChoice(
              ctx,
              "Forget this project's preference?",
              `${label}\nRemove ${slot} = ${state.override.value}. This returns to the current global default without changing it.`,
              "Forget project preference",
              ctx.signal,
            )) !== "once" ||
            !current()
          )
            return;
          if (
            !Value.Check(
              Forgotten,
              await request({
                action,
                slot,
                expected: state.override.revision,
              }),
            )
          ) {
            throw new Error("Invalid project Memory receipt.");
          }
          if (current())
            notifyOperator(
              ctx.ui,
              "Project preference removed. Global Memory was not changed.",
              "info",
            );
          return;
        }
        if (value === state.override?.value) {
          notifyOperator(
            ctx.ui,
            "This project already has that preference.",
            "info",
          );
          return;
        }
        if (
          (await reviewChoice(
            ctx,
            "Save this project's preference?",
            `${label}\n[stated] ${slot} = ${value}\nPrevious override: ${state.override?.value ?? "(none)"}\nSaving does not grant model access. Changing the revision invalidates existing project sharing.`,
            "Save project preference",
            ctx.signal,
          )) !== "once" ||
          !current()
        )
          return;
        if (
          !Value.Check(
            Saved,
            await request({
              action,
              slot,
              value,
              expected: state.override?.revision ?? null,
            }),
          )
        ) {
          throw new Error("Invalid project Memory receipt.");
        }
        if (current())
          notifyOperator(ctx.ui, "Project preference saved locally.", "info");
      } catch (error) {
        if (current()) failure(ctx, error);
      }
    },
  });
  return [route("show"), route("set"), route("forget"), route("summary")];
}
