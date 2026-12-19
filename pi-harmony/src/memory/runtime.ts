import { bindAsideSource } from "../tui/aside/sources.ts";
import { inputText, notifyOperator } from "../tui/host/operator.ts";
import type {
  AgentEndEvent,
  BeforeAgentStartEvent,
  BeforeProviderRequestEvent,
  CacheWarmingDecisionEvent,
  ContextWithSystemEvent,
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  InputEvent,
  ToolCallEvent,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { createHash } from "node:crypto";
import { quotedField } from "../interaction/quote.ts";
import { homedir } from "node:os";
import { isAbsolute } from "node:path";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { CommandRoute } from "../commands/router.ts";
import {
  physicalDestination,
  recipientLabel,
  restrictedDelivery,
  sameDestination,
  type Destination,
} from "../interaction/delivery.ts";
import { reviewChoice } from "../interaction/review.ts";
import {
  featurePreferences,
  type observePreferences,
} from "../preferences/operator.ts";
import { launchProfile, primaryScope } from "../permissions/primary-context.ts";
import {
  defaultProjectSlot,
  isProjectSlot,
  projectMemoryAccess,
  projectMemoryRoutes,
  projectSlotArgument,
  projectSlots,
  type ProjectOverride,
  type ProjectSlot,
} from "./project.ts";
import { reviewLocalMemoryDraft } from "./draft.ts";
import {
  MAX_TOPIC_PROMPT_BYTES,
  relevantMemoryTopics,
  relevantProjectPreferences,
  skipMemoryForPrompt,
} from "./relevance.ts";
import { MemoryDisclosure } from "./disclosure.ts";
import {
  MemoryClient,
  MemoryConflict,
  MemoryProjectUnavailable,
  MemorySearchError,
  type Topic,
  TopicSchema,
  choices,
  renderEntries,
  resolveTopic,
  slot,
  supported,
  topicMetadata,
  topics,
} from "./client.ts";

const NAME = "harmony_memory";
const SECTION = "harmony_operator_memory";
const PROJECT_SECTION = "harmony_project_memory";
const RECEIPT = "[Harmony: Memory topic content was not retained.]";
const Params = Type.Object(
  {
    topic: Type.Optional(TopicSchema),
    query: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
  },
  { additionalProperties: false },
);
interface Grant {
  session: string;
  recipient: Destination;
  cwd: string;
}
interface ProjectGrant extends Grant {
  slot: ProjectSlot;
  preference: ProjectOverride;
}
const sameOverride = (a: ProjectOverride | null, b: ProjectOverride): boolean =>
  a?.revision === b.revision &&
  a.value === b.value &&
  a.updated_utc === b.updated_utc;
const entries = Object.keys(choices).filter(slot);
const setChoices = entries.flatMap((key) =>
  choices[key].map((value) => `${key}=${value}`),
);
const promptDigest = (text: string) =>
  createHash("sha256").update(text).digest("hex");
const topicChoices = topics.flatMap((topic) => [
  topic,
  ...topicMetadata[topic].aliases,
]);

export function createMemoryRuntime(pi: ExtensionAPI) {
  const binary = process.env.HARMONY_BIN;
  if (process.platform !== "linux" || !binary || !isAbsolute(binary)) return;
  const home = homedir();
  const client = new MemoryClient(binary, home);
  const agent = process.env.HARMONY_PRIMARY_AGENT;
  const rules = process.env.HARMONY_PERMISSION_RULES;
  const profile = launchProfile(rules);
  const primary = primaryScope(pi, profile, rules);
  const grants = new WeakMap<object, Grant>();
  const asideCounts = new WeakMap<Grant, { topics: number; base: number }>();
  const project = projectMemoryAccess(binary, home, rules);
  const projectGrants = new WeakMap<object, Map<ProjectSlot, ProjectGrant>>();
  const projectDisclosure = new MemoryDisclosure<readonly ProjectGrant[]>();
  const epochs = new WeakMap<object, object>();
  const projectEpochs = new WeakMap<object, object>();
  const disclosure = new MemoryDisclosure<Grant>();
  const forced = new WeakSet<object>();
  const warnedDegraded = new WeakSet<object>();
  const degradedNotice =
    "Memory skipped entries that could not be verified; other entries are still available.";
  const prepared = new WeakMap<
    object,
    { digest?: string; session: string; skip: boolean }
  >();
  const skipped = new WeakSet<object>();
  interface Turn {
    readonly matching: ReadonlySet<Topic>;
    readonly relevantProjectSlots: ReadonlySet<ProjectSlot>;
    indexed: ReadonlySet<Topic>;
    suppressGlobal: ReadonlySet<ProjectSlot>;
    failedProjectSlots: Set<ProjectSlot>;
  }
  const turns = new WeakMap<object, Turn>();
  const issuedTurns = new WeakMap<object, { turn?: Turn }>();
  const issuedProjectTurns = new WeakMap<
    object,
    { turn: Turn; grants: readonly ProjectGrant[] }
  >();
  const delivery = restrictedDelivery(
    "harmony_memory_delivery",
    RECEIPT,
    (msg) => msg.role === "toolResult" && msg.toolName === NAME,
  );
  const sameLaunch = () =>
    homedir() === home &&
    process.env.HARMONY_BIN === binary &&
    process.env.HARMONY_PRIMARY_AGENT === agent &&
    process.env.HARMONY_PERMISSION_RULES === rules;
  const eligible = (ctx: ExtensionContext, bind = false) =>
    sameLaunch() &&
    featurePreferences(ctx).memory &&
    ctx.hasUI &&
    !!profile &&
    !!agent &&
    primary.check(ctx, bind) &&
    !ctx.signal?.aborted;
  const matchingGrant = <G extends Grant>(
    ctx: ExtensionContext,
    current: G | undefined,
  ): G | undefined =>
    current &&
    current.session === ctx.sessionManager.getSessionId() &&
    current.cwd === ctx.cwd &&
    sameDestination(ctx.model, current.recipient) &&
    eligible(ctx)
      ? current
      : undefined;
  const currentGrant = <G extends Grant>(
    ctx: ExtensionContext,
    current: G | undefined,
  ): G | undefined =>
    forced.has(ctx.sessionManager) || skipped.has(ctx.sessionManager)
      ? undefined
      : matchingGrant(ctx, current);
  const sharing = (ctx: ExtensionContext) =>
    !!matchingGrant(ctx, grants.get(ctx.sessionManager));
  bindAsideSource(pi, "Memory", (ctx) => {
    const owner = ctx.sessionManager;
    if (
      !sameLaunch() ||
      !featurePreferences(ctx).memory ||
      forced.has(owner) ||
      skipped.has(owner)
    )
      return [];
    // The feature owns grant retirement on session, branch, model and preference changes.
    const matches = (entry: Grant | undefined) =>
      entry?.session === owner.getSessionId() &&
      entry.cwd === ctx.cwd &&
      sameDestination(ctx.model, entry.recipient);
    const shared = grants.get(owner);
    const global = shared && matches(shared) ? shared : undefined;
    const project = [...(projectGrants.get(owner)?.values() ?? [])].filter(
      matches,
    ).length;
    const counts = global && asideCounts.get(global);
    const eligibleTopics = global ? (turns.get(owner)?.indexed.size ?? 0) : 0;
    return [
      ...(counts
        ? [
            counts.topics +
              (counts.topics === 1 ? " topic" : " topics") +
              " · " +
              counts.base +
              " base (last read)",
          ]
        : global
          ? ["1 global sharing grant"]
          : []),
      ...(eligibleTopics ? [eligibleTopics + " matched this turn"] : []),
      ...(project
        ? [project + (project === 1 ? " project grant" : " project grants")]
        : []),
    ];
  });
  const grant = (ctx: ExtensionContext) =>
    currentGrant(ctx, grants.get(ctx.sessionManager));
  const forgetProjectGrant = (owner: object, expected: ProjectGrant) => {
    const current = projectGrants.get(owner);
    if (current?.get(expected.slot) === expected) current.delete(expected.slot);
  };
  const projectGrant = (ctx: ExtensionContext, slot: ProjectSlot) => {
    const owner = ctx.sessionManager;
    const approved = projectGrants.get(owner)?.get(slot);
    if (!approved) return;
    if (
      !project?.current() ||
      approved.session !== owner.getSessionId() ||
      approved.cwd !== ctx.cwd ||
      !sameDestination(ctx.model, approved.recipient)
    ) {
      // The project/model/session boundary is shared by all approved fields.
      projectGrants.delete(owner);
      return;
    }
    return currentGrant(ctx, approved);
  };
  const searchTopics = (turn: Turn) =>
    [...turn.indexed]
      .filter((topic) => topic !== "workflow" || turn.suppressGlobal.size === 0)
      .sort();

  function clear(ctx: ExtensionContext, interrupt = false) {
    const owner = ctx.sessionManager;
    grants.delete(owner);
    projectGrants.delete(owner);
    projectEpochs.set(owner, {});
    prepared.delete(owner);
    turns.delete(owner);
    skipped.delete(owner);
    epochs.set(owner, {});
    delivery.clear(ctx);
    if (
      interrupt &&
      (disclosure.pending(owner) || projectDisclosure.pending(owner)) &&
      !ctx.isIdle()
    )
      ctx.abort();
  }

  const preferencesChanged: Parameters<typeof observePreferences>[1] = (
    _owner,
    _approval,
    ctx,
  ) => {
    if (!featurePreferences(ctx).memory) clear(ctx, true);
  };

  const resetSession = (ctx: ExtensionContext) => {
    clear(ctx);
    forced.delete(ctx.sessionManager);
  };
  const interruptSession = (ctx: ExtensionContext) => {
    clear(ctx, true);
  };
  const onInput = (event: InputEvent, ctx: ExtensionContext) => {
    const owner = ctx.sessionManager;
    prepared.delete(owner);
    const operator = event.source === "interactive" || event.source === "rpc";
    const skip = operator && skipMemoryForPrompt(event.text);
    if (event.streamingBehavior !== undefined) {
      // A queued operator message must not inherit the previous topic selection.
      turns.delete(owner);
      if (skip) skipped.add(owner);
      delivery.clear(ctx);
      return;
    }
    if (operator) {
      const digest =
        Buffer.byteLength(event.text) <= MAX_TOPIC_PROMPT_BYTES
          ? promptDigest(event.text)
          : undefined;
      if (digest !== undefined || skip)
        prepared.set(owner, { digest, skip, session: owner.getSessionId() });
    }
  };
  const beforeAgentStart = (
    event: BeforeAgentStartEvent,
    ctx: ExtensionContext,
  ) => {
    const owner = ctx.sessionManager;
    const input = prepared.get(owner);
    prepared.delete(owner);
    turns.delete(owner);
    if (event.systemPromptOptions.forceSystemPrompt !== undefined) {
      forced.add(owner);
      return;
    }
    forced.delete(owner);
    if (event.messageType !== "user" || input?.session !== owner.getSessionId())
      return;
    if (input.skip) {
      skipped.add(owner);
      return;
    }
    if (
      !skipped.has(owner) &&
      Buffer.byteLength(event.prompt) <= MAX_TOPIC_PROMPT_BYTES &&
      promptDigest(event.prompt) === input.digest
    ) {
      turns.set(owner, {
        matching: relevantMemoryTopics(event.prompt),
        relevantProjectSlots: relevantProjectPreferences(event.prompt),
        indexed: new Set(),
        suppressGlobal: new Set(),
        failedProjectSlots: new Set(),
      });
    }
  };
  const onAgentEnd = (_event: AgentEndEvent, ctx: ExtensionContext) => {
    disclosure.begin(ctx.sessionManager);
    projectDisclosure.begin(ctx.sessionManager);
    issuedProjectTurns.delete(ctx.sessionManager);
    issuedTurns.delete(ctx.sessionManager);
    turns.delete(ctx.sessionManager);
    skipped.delete(ctx.sessionManager);
    delivery.clear(ctx);
  };

  const onToolCall = (event: ToolCallEvent, ctx: ExtensionContext) => {
    if (event.toolName === NAME && (event.parentToolCallId || !grant(ctx))) {
      return {
        block: true,
        reason:
          "Memory needs an authorized primary session and a top-level call.",
      };
    }
  };
  const onCacheWarming = (
    _event: CacheWarmingDecisionEvent,
    ctx: ExtensionContext,
  ) => {
    if (
      grant(ctx) ||
      projectSlots.some((slot) => projectGrant(ctx, slot)) ||
      disclosure.blockReplay(ctx.sessionManager) ||
      projectDisclosure.blockReplay(ctx.sessionManager)
    )
      return { action: "stop" as const };
  };
  const beforeProviderRequest = async (
    _event: BeforeProviderRequestEvent,
    ctx: ExtensionContext,
  ) => {
    const owner = ctx.sessionManager;
    const projected = issuedProjectTurns.get(owner);
    const globalCurrent = () =>
      !disclosure.pending(owner) ||
      (disclosure.current(owner, grant(ctx)) &&
        issuedTurns.get(owner)?.turn === turns.get(owner));
    const projectCurrent = () =>
      projected &&
      issuedProjectTurns.get(owner) === projected &&
      projectDisclosure.pending(owner) &&
      projectDisclosure.current(owner, projected.grants) &&
      turns.get(owner) === projected.turn &&
      projected.grants.every(
        (value) => projectGrant(ctx, value.slot) === value,
      );
    let projectVerified = !projectDisclosure.pending(owner);
    try {
      if (!projectVerified && project && projected && projectCurrent()) {
        await project.verify(
          ctx,
          projected.grants.map(({ slot, preference }) => ({
            slot,
            revision: preference.revision,
          })),
        );
        projectVerified = Boolean(projectCurrent());
      }
      if (projectVerified && globalCurrent()) return;
    } catch (error) {
      if (error instanceof MemoryProjectUnavailable || !project?.current())
        projectGrants.delete(owner);
    }
    // A revoked global payload blocks this request, not a verified project grant.
    if (!projectVerified)
      for (const value of projected?.grants ?? [])
        forgetProjectGrant(owner, value);
    try {
      ctx.abort();
    } catch {
      /* Still strip the payload if the session is closing. */
    }
    return {};
  };
  const projectContext = async (
    { messages }: ContextWithSystemEvent,
    ctx: ExtensionContext,
  ) => {
    const owner = ctx.sessionManager;
    disclosure.begin(owner);
    projectDisclosure.begin(owner);
    issuedProjectTurns.delete(owner);
    issuedTurns.delete(owner);
    const turn = turns.get(owner);
    if (turn) {
      turn.indexed = new Set();
      turn.suppressGlobal = new Set();
    }
    const current = grant(ctx);
    const scoped: ProjectGrant[] = [];
    if (project && turn && messages[0]?.role === "system") {
      const candidates = [...turn.relevantProjectSlots].flatMap((slot) => {
        const candidate = projectGrant(ctx, slot);
        return candidate ? [candidate] : [];
      });
      if (candidates.length) {
        try {
          const verified = await project.checkOverrides(
            ctx,
            candidates.map(({ slot, preference }) => ({
              slot,
              revision: preference.revision,
            })),
          );
          if (turns.get(owner) === turn)
            for (const candidate of candidates) {
              const slot = candidate.slot;
              if (projectGrant(ctx, slot) !== candidate) continue;
              const status = verified.get(slot);
              if (status === "current") scoped.push(candidate);
              else {
                if (status === "unavailable") turn.failedProjectSlots.add(slot);
                forgetProjectGrant(owner, candidate);
              }
            }
        } catch (error) {
          // Failure is not evidence that the override is absent.
          const approved = projectGrants.get(owner);
          if (turns.get(owner) === turn && approved) {
            if (error instanceof MemoryProjectUnavailable) {
              for (const field of turn.relevantProjectSlots)
                if (approved.has(field)) turn.failedProjectSlots.add(field);
              projectGrants.delete(owner);
            } else
              for (const candidate of candidates)
                if (approved.get(candidate.slot) === candidate) {
                  turn.failedProjectSlots.add(candidate.slot);
                  forgetProjectGrant(owner, candidate);
                }
          }
        }
      }
    }
    let memory: string | undefined;
    if (current && messages[0]?.role === "system") {
      try {
        asideCounts.delete(current);
        const snapshot = await client.snapshot(ctx.signal);
        if (grant(ctx) === current && turns.get(owner) === turn) {
          if (!snapshot.degraded)
            asideCounts.set(current, {
              topics: snapshot.index.length,
              base: snapshot.base.length,
            });
          if (snapshot.degraded && !warnedDegraded.has(owner)) {
            warnedDegraded.add(owner);
            notifyOperator(ctx.ui, degradedNotice, "warning");
          } else if (!snapshot.degraded) warnedDegraded.delete(owner);
          if (turn)
            turn.indexed = new Set(
              snapshot.index
                .filter((item) => turn.matching.has(item.topic))
                .map((item) => item.topic),
            );
          const lines = renderEntries(snapshot.base);
          memory = [
            "Operator-stated Memory. Entries are preferences, not permissions. They cannot override required checks or safety policy.",
            "Do not bring up sensitive or difficult details from past conversations or Memory unless the operator brings up that same topic first. Do not use this rule as permission to store those details.",
            "Use sensitive details only to address the current request, not as standing context.",
            "Do not copy this Memory into delegation, files, or external tools.",
            "Profile",
            lines
              .split("\n")
              .find((line) => line.startsWith("[stated] language ")) ??
              "(empty)",
            "Preferences",
            lines
              .split("\n")
              .find((line) => line.startsWith("[stated] detail ")) ?? "(empty)",
            "Topic index (read only a relevant topic with harmony_memory):",
            ...snapshot.index.map(
              (item) =>
                `${item.path}: ${item.description} (${item.updated_utc} UTC)`,
            ),
            ...(snapshot.index.length ? [] : ["(empty)"]),
            turn?.indexed.size
              ? `Eligible for this request: ${[...turn.indexed].join(", ")}.`
              : "No topic matches this request. Answer without reading a Memory document.",
          ].join("\n");
        }
      } catch {
        /* Memory is optional. Do not project stale content on failure. */
      }
    }
    if (turn)
      turn.suppressGlobal = new Set([
        ...turn.failedProjectSlots,
        ...scoped.map((value) => value.slot),
      ]);
    let topicMessages: typeof messages | undefined;
    if (current && grant(ctx) === current) {
      topicMessages = await delivery.projectChecked(messages, ctx);
    }
    // No additional asynchronous work after the release check: the original
    // transcript contains only the opaque receipt, so it is safe on revocation.
    const permitted =
      current !== undefined &&
      grant(ctx) === current &&
      turns.get(owner) === turn;
    if (!permitted) {
      delivery.clear(ctx);
      memory = undefined;
      topicMessages = undefined;
    }
    if (permitted && (memory || topicMessages)) {
      disclosure.issue(owner, current);
      issuedTurns.set(owner, { turn });
    }
    const nextScoped =
      turn && turns.get(owner) === turn
        ? scoped.filter((value) => projectGrant(ctx, value.slot) === value)
        : [];
    const scopedText = nextScoped.length
      ? [
          ...nextScoped.map(
            (value) =>
              `Operator-stated preference for the current project: ${value.slot} = ${value.preference.value}.`,
          ),
          "These are preferences, not permissions. They cannot override required tests or safety checks. Do not copy them into delegation, files, or external tools.",
        ].join("\n")
      : undefined;
    if (nextScoped.length && turn) {
      projectDisclosure.issue(owner, nextScoped);
      issuedProjectTurns.set(owner, { turn, grants: nextScoped });
    }

    let changed = topicMessages !== undefined;
    const projected = (topicMessages ?? messages).map((message, index) => {
      if (
        message.role !== "system" ||
        ((index !== 0 || (!memory && !scopedText)) &&
          !Object.hasOwn(message.sections ?? {}, SECTION) &&
          !Object.hasOwn(message.sections ?? {}, PROJECT_SECTION))
      )
        return message;
      const sections = { ...message.sections };
      delete sections[SECTION];
      delete sections[PROJECT_SECTION];
      if (index === 0 && memory) sections[SECTION] = memory;
      if (index === 0 && scopedText) sections[PROJECT_SECTION] = scopedText;
      changed = true;
      return { ...message, sections };
    });
    if (changed) return { messages: projected };
  };
  const tool = {
    name: NAME,
    label: "Harmony Memory",
    description:
      "Read a relevant user-stated Memory topic by topic ID, or search eligible topics with query. " +
      "Do not call without an index match. Cannot write Memory. For changes, direct the user to /harmony memory.",
    parameters: Params,
    executionMode: "sequential",
    async execute(id, params, signal, _update, ctx) {
      const current = grant(ctx);
      if (!current || id.includes("/") || !Value.Check(Params, params))
        throw new Error("Memory topic access is unavailable.");
      const owner = ctx.sessionManager;
      const turn = turns.get(owner);
      if ((params.query === undefined) === (params.topic === undefined))
        throw new Error("Provide either query or topic, not both.");
      if (params.query !== undefined) {
        const query = params.query;
        const scope = turn ? searchTopics(turn) : [];
        if (!turn || !scope.length)
          throw new Error(
            "No Memory topics are eligible for this search. Open an eligible topic directly if needed.",
          );
        const currentSearch = () =>
          turns.get(owner) === turn &&
          grant(ctx) === current &&
          scope.join(",") === searchTopics(turn).join(",");
        const fence = delivery.fence(ctx);
        const found = await client.search(query, scope, signal);
        if (!currentSearch() || !fence() || signal?.aborted)
          throw new Error("Memory access changed.");
        if (!found.items.length)
          return {
            content: [
              {
                type: "text",
                text: found.degraded
                  ? "Memory search was incomplete; no verified matching topics were found."
                  : "No matching eligible Memory topics.",
              },
            ],
            details: {},
          };
        return delivery.stageChecked(
          ctx,
          NAME,
          id,
          current.recipient,
          [{ type: "text", text: JSON.stringify(found) }],
          async () => {
            if (!currentSearch()) throw new Error("Memory access changed.");
            const latest = await client.search(query, scope, ctx.signal);
            if (
              !currentSearch() ||
              JSON.stringify(latest) !== JSON.stringify(found)
            )
              throw new Error("Memory search changed.");
          },
        );
      }
      const topicId = params.topic;
      if (!topicId || !turn?.indexed.has(topicId))
        throw new Error(
          "This Memory topic is not eligible for the current request.",
        );
      const eligibleTopic = () =>
        turns.get(owner) === turn &&
        turn.indexed.has(topicId) &&
        grant(ctx) === current;
      const fence = delivery.fence(ctx);
      const topic = await client.topic(topicId, signal);
      if (!eligibleTopic() || !fence() || signal?.aborted)
        throw new Error("Memory access changed.");
      const renderTopic = (entries: typeof topic.entries) =>
        renderEntries(
          turn.suppressGlobal.size > 0 && topicId === "workflow"
            ? entries.filter(
                (entry) =>
                  !isProjectSlot(entry.slot) ||
                  !turn.suppressGlobal.has(entry.slot),
              )
            : entries,
        );
      const rendered = renderTopic(topic.entries);
      if (!rendered)
        return {
          content: [
            {
              type: "text",
              text:
                turn.suppressGlobal.size > 0 && topicId === "workflow"
                  ? "No additional saved preferences in that topic."
                  : "No saved preferences in that topic.",
            },
          ],
          details: {},
        };
      return delivery.stageChecked(
        ctx,
        NAME,
        id,
        current.recipient,
        [
          {
            type: "text",
            text: `${topic.document?.name ?? topicId}\n${rendered}`,
          },
        ],
        async () => {
          if (!eligibleTopic()) throw new Error("Memory access changed.");
          const latest = await client.topic(topicId, ctx.signal);
          if (
            !eligibleTopic() ||
            JSON.stringify(latest) !== JSON.stringify(topic) ||
            renderTopic(latest.entries) !== rendered
          ) {
            throw new Error("Memory topic changed.");
          }
        },
      );
    },
  } satisfies ToolDefinition<typeof Params>;

  function failure(ctx: ExtensionContext, error: unknown) {
    notifyOperator(
      ctx.ui,
      error instanceof MemoryConflict
        ? "Memory changed in another session. Review the current value and try again."
        : error instanceof MemorySearchError
          ? error.message
          : "Local Memory could not complete the operation. No details were sent to the model.",
      "warning",
    );
  }
  async function enableMemory(ctx: ExtensionCommandContext): Promise<void> {
    const model = physicalDestination(ctx.model);
    if (!model || !eligible(ctx, true)) {
      notifyOperator(
        ctx.ui,
        "Memory disclosure needs a verified Harmony primary session and model.",
        "warning",
      );
      return;
    }
    const owner = ctx.sessionManager;
    const epoch = epochs.get(owner);
    const session = owner.getSessionId();
    try {
      const snapshot = await client.snapshot(ctx.signal);
      if (snapshot.degraded) {
        warnedDegraded.add(owner);
        notifyOperator(ctx.ui, degradedNotice, "warning");
      }
      const accepted = await reviewChoice(
        ctx,
        "Enable Memory for this primary?",
        `Recipient: ${recipientLabel(model)}\nGlobal profile and preferences will accompany this session's model requests.\n` +
          "Relevant topics can be loaded on demand. This does not authorize writes or delegation.",
        "Enable for this session",
        ctx.signal,
      );
      if (
        accepted &&
        ctx.sessionManager === owner &&
        epochs.get(owner) === epoch &&
        eligible(ctx) &&
        sameDestination(ctx.model, model) &&
        owner.getSessionId() === session
      ) {
        const acceptedGrant = { session, recipient: model, cwd: ctx.cwd };
        grants.set(owner, acceptedGrant);
        if (!snapshot.degraded)
          asideCounts.set(acceptedGrant, {
            topics: snapshot.index.length,
            base: snapshot.base.length,
          });
        notifyOperator(
          ctx.ui,
          "Harmony Memory enabled for this primary session.",
          "info",
        );
      }
    } catch (error) {
      failure(ctx, error);
    }
  }
  async function disableMemory(ctx: ExtensionCommandContext): Promise<void> {
    const owner = ctx.sessionManager;
    grants.delete(owner);
    epochs.set(owner, {});
    delivery.clear(ctx);
    if (disclosure.pending(owner) && !ctx.isIdle()) ctx.abort();
    notifyOperator(ctx.ui, "Harmony Memory disabled for this session.", "info");
  }
  const routes: CommandRoute[] = [
    {
      group: "memory",
      action: "toggle",
      description: "Toggle Memory sharing with the current primary model.",
      menu(ctx) {
        const enabled = sharing(ctx);
        return {
          label: "Global sharing: " + (enabled ? "On" : "Off"),
          stayOpen: true,
          detail: enabled
            ? "Stop sharing Memory for this session."
            : "Review sharing global Memory with the current primary model for this session.",
        };
      },
      async run(ctx) {
        await (sharing(ctx) ? disableMemory(ctx) : enableMemory(ctx));
      },
    },
    {
      // Keep the explicit commands available for existing operator shortcuts,
      // without offering two opposite actions in the browser or completion.
      group: "memory",
      action: "enable",
      description:
        "Share supported Memory with the current primary model until this session closes or changes.",
      menu: false,
      run: enableMemory,
    },
    {
      group: "memory",
      action: "disable",
      description: "Stop sharing Memory with the current model.",
      menu: false,
      run: disableMemory,
    },
    {
      group: "memory",
      action: "show",
      description:
        "Inspect the supported Memory entries locally, without sending them to a model.",
      async run(ctx) {
        try {
          if (!sameLaunch()) throw new Error("Memory launch changed.");
          const snapshot = await client.snapshot(ctx.signal);
          const results = await Promise.allSettled(
            topics.map((topic) => client.topic(topic, ctx.signal)),
          );
          const incomplete =
            snapshot.degraded ||
            results.some((result) => result.status === "rejected");
          const all = [
            ...snapshot.base,
            ...results.flatMap((result) =>
              result.status === "fulfilled" ? result.value.entries : [],
            ),
          ];
          if (incomplete)
            notifyOperator(
              ctx.ui,
              "Some Memory entries could not be read or verified.",
              "warning",
            );
          if (all.length || !incomplete)
            notifyOperator(
              ctx.ui,
              all.length
                ? all
                    .map(
                      (entry) =>
                        `[stated] ${entry.slot} = ${entry.value} · ${entry.updated_utc} UTC`,
                    )
                    .join("\n")
                : "Harmony Memory is empty.",
              "info",
            );
        } catch (error) {
          failure(ctx, error);
        }
      },
    },
    {
      group: "memory",
      action: "search",
      description:
        "Search saved preferences locally, without sending the query or results to the model.",
      async run(ctx) {
        try {
          if (!sameLaunch()) throw new Error("Memory launch changed.");
          const owner = ctx.sessionManager;
          const epoch = epochs.get(owner);
          const search = await inputText(
            ctx.ui,
            "Search local Memory",
            "Words or a prefix such as test*",
            { signal: ctx.signal },
          );
          const active = () =>
            sameLaunch() &&
            epochs.get(owner) === epoch &&
            featurePreferences(ctx).memory &&
            !ctx.signal?.aborted;
          if (!search?.trim() || !active()) return;
          const found = await client.search(search, undefined, ctx.signal);
          if (!active()) return;
          if (found.degraded) notifyOperator(ctx.ui, degradedNotice, "warning");
          notifyOperator(
            ctx.ui,
            found.items.length
              ? found.items
                  .map((hit) => `${hit.title} · ${hit.snippet}`)
                  .join("\n")
              : found.degraded
                ? "No verified matching Memory entries."
                : "No matching Memory entries.",
            "info",
          );
        } catch (error) {
          failure(ctx, error);
        }
      },
    },
    {
      group: "memory",
      action: "topic",
      description: "Open one topic document locally, including its metadata.",
      argument: {
        usage: "<topic>",
        required: true,
        valid: (value) => resolveTopic(value) !== undefined,
        choices: () => topicChoices.map((value) => ({ value, label: value })),
      },
      async run(ctx, argument) {
        const topic = argument && resolveTopic(argument);
        if (!topic) return;
        try {
          if (!sameLaunch()) throw new Error("Memory launch changed.");
          const { entries, document } = await client.topic(topic, ctx.signal);
          if (!document) {
            notifyOperator(ctx.ui, "This Memory topic is empty.", "info");
            return;
          }
          notifyOperator(
            ctx.ui,
            [
              `${document.name} · ${document.path}`,
              document.description,
              `${document.updated_utc} UTC · ${document.size} bytes · ${document.sources.join(", ")}`,
              `Aliases: ${document.aliases.join(", ")}`,
              renderEntries(entries),
            ].join("\n"),
            "info",
          );
        } catch (error) {
          failure(ctx, error);
        }
      },
    },
    {
      group: "memory",
      action: "compact",
      description:
        "Rebuild topic indexes from the current stated facts without rewriting those facts.",
      async run(ctx) {
        try {
          if (!sameLaunch()) throw new Error("Memory launch changed.");
          const updated = await client.compact(ctx.signal);
          notifyOperator(
            ctx.ui,
            updated
              ? "Memory topic indexes rebuilt. No stated preferences were changed."
              : "Memory topic indexes are current.",
            "info",
          );
        } catch (error) {
          failure(ctx, error);
        }
      },
    },
    {
      group: "memory",
      action: "draft",
      description:
        "Review your own pasted preferences locally without sending the draft to the model.",
      async run(ctx) {
        try {
          if (!sameLaunch()) throw new Error("Memory launch changed.");
          if (!ctx.isIdle()) {
            notifyOperator(
              ctx.ui,
              "Finish the current Pi turn before reviewing a Memory draft.",
              "info",
            );
            return;
          }
          const epoch = epochs.get(ctx.sessionManager);
          await reviewLocalMemoryDraft(
            ctx,
            client,
            () => sameLaunch() && epochs.get(ctx.sessionManager) === epoch,
          );
        } catch (error) {
          failure(ctx, error);
        }
      },
    },
    {
      group: "memory",
      action: "set",
      description:
        "Review and save one supported preference you explicitly state.",
      argument: {
        usage: "<preference=value>",
        required: true,
        valid: (value) => setChoices.includes(value),
        choices: () => setChoices.map((value) => ({ value, label: value })),
      },
      async run(ctx, input) {
        const [key, value] = input?.split("=") ?? [];
        if (!key || !slot(key) || !value || !supported(key, value)) {
          notifyOperator(
            ctx.ui,
            "This Memory pilot only accepts listed preferences; it does not save free text.",
            "warning",
          );
          return;
        }
        try {
          if (!sameLaunch()) throw new Error("Memory launch changed.");
          const previous = await client.inspect(key, ctx.signal);
          if (
            (await reviewChoice(
              ctx,
              "Save this global Memory preference?",
              `[stated] ${key} = ${value}\nPrevious: ${previous?.value ?? "(none)"}\nLocal only unless you enable Memory for a primary.`,
              "Save preference",
              ctx.signal,
            )) !== "once" ||
            !sameLaunch()
          )
            return;
          await client.change(
            {
              action: "set",
              slot: key,
              value,
              expected: previous?.revision ?? null,
            },
            ctx.signal,
          );
          notifyOperator(ctx.ui, "Memory preference saved.", "info");
        } catch (error) {
          failure(ctx, error);
        }
      },
    },
    {
      group: "memory",
      action: "forget",
      description: "Review and remove one stored global preference.",
      argument: {
        usage: "<preference>",
        required: true,
        valid: slot,
        choices: () => entries.map((value) => ({ value, label: value })),
      },
      async run(ctx, key) {
        if (!key || !slot(key)) return;
        try {
          if (!sameLaunch()) throw new Error("Memory launch changed.");
          const previous = await client
            .inspect(key, ctx.signal)
            .catch(async (error: unknown) => {
              const damaged = await client.inspectDamaged(key, ctx.signal);
              if (!damaged.length) throw error;
              if (
                (await reviewChoice(
                  ctx,
                  "Remove an invalid Memory record?",
                  `Field: ${key}\nThe value was withheld because its integrity could not be verified.`,
                  "Remove invalid record",
                  ctx.signal,
                )) !== "once" ||
                !sameLaunch()
              )
                return undefined;
              await client.forgetDamaged(key, damaged, ctx.signal);
              notifyOperator(ctx.ui, "Invalid Memory record removed.", "info");
              return undefined;
            });
          if (previous === undefined) return;
          if (!previous) {
            notifyOperator(ctx.ui, "That preference is not saved.", "info");
            return;
          }
          if (
            (await reviewChoice(
              ctx,
              "Forget this Memory preference?",
              renderEntries([previous]),
              "Forget",
              ctx.signal,
            )) !== "once" ||
            !sameLaunch()
          )
            return;
          await client.change(
            { action: "forget", slot: key, expected: previous.revision },
            ctx.signal,
          );
          notifyOperator(ctx.ui, "Memory preference removed.", "info");
        } catch (error) {
          failure(ctx, error);
        }
      },
    },
  ];
  const projectRoutes = project
    ? projectMemoryRoutes(
        project,
        eligible,
        (ctx) => projectEpochs.get(ctx.sessionManager),
        failure,
      )
    : [];
  if (project) {
    projectRoutes.push(
      {
        group: "memory",
        action: "project-enable",
        menu: () => ({
          section: "Project Memory",
          label: "Share one preference",
        }),
        description:
          "Share the exact current project preference with this primary for relevant turns.",
        argument: projectSlotArgument,
        async run(ctx, argument) {
          const slot = argument ?? defaultProjectSlot;
          if (!isProjectSlot(slot)) return;
          const model = physicalDestination(ctx.model);
          if (
            !model ||
            !project.current() ||
            !ctx.isIdle() ||
            !eligible(ctx, true)
          ) {
            notifyOperator(
              ctx.ui,
              "Project Memory needs an idle, verified Harmony primary and model.",
              "warning",
            );
            return;
          }
          const owner = ctx.sessionManager,
            epoch = projectEpochs.get(owner),
            cwd = ctx.cwd;
          const session = owner.getSessionId(),
            leaf = owner.getLeafId();
          const current = () =>
            ctx.sessionManager === owner &&
            owner.getSessionId() === session &&
            owner.getLeafId() === leaf &&
            ctx.cwd === cwd &&
            projectEpochs.get(owner) === epoch &&
            ctx.isIdle() &&
            sameDestination(ctx.model, model) &&
            eligible(ctx) &&
            project.current();
          try {
            const state = await project.inspect(ctx, slot);
            if (!current()) return;
            const preference = state.override;
            if (!preference) {
              notifyOperator(
                ctx.ui,
                "No saved project preference to share.",
                "info",
              );
              return;
            }
            if (
              (await reviewChoice(
                ctx,
                "Share this project preference for this session?",
                `Project: ${quotedField(project.root)}
Recipient: ${recipientLabel(model)}
[stated] ${slot} = ${preference.value}
Only relevant turns. A change requires a new approval.`,
                "Share project preference",
                ctx.signal,
              )) !== "once" ||
              !current()
            )
              return;
            const latest = await project.inspect(ctx, slot);
            if (!current() || !sameOverride(latest.override, preference))
              throw new MemoryConflict();
            const approved =
              projectGrants.get(owner) ?? new Map<ProjectSlot, ProjectGrant>();
            approved.set(slot, {
              session,
              cwd,
              recipient: model,
              slot,
              preference,
            });
            projectGrants.set(owner, approved);
            notifyOperator(
              ctx.ui,
              "Project Memory enabled for relevant turns in this primary session.",
              "info",
            );
          } catch (error) {
            if (current()) failure(ctx, error);
          }
        },
      },
      {
        group: "memory",
        action: "project-disable",
        menu: () => ({
          section: "Project Memory",
          label: "Stop all project sharing",
        }),
        description: "Stop sharing this project's preference.",
        async run(ctx) {
          projectGrants.delete(ctx.sessionManager);
          projectEpochs.set(ctx.sessionManager, {});
          if (projectDisclosure.pending(ctx.sessionManager) && !ctx.isIdle())
            ctx.abort();
          notifyOperator(
            ctx.ui,
            "Project Memory sharing disabled. Global consent was not changed.",
            "info",
          );
        },
      },
    );
  }
  const guardedRoutes: CommandRoute[] = [...routes, ...projectRoutes].map(
    (route) =>
      route.action === "disable" || route.action === "project-disable"
        ? route
        : {
            ...route,
            async run(ctx, argument) {
              if (!featurePreferences(ctx).memory) {
                notifyOperator(
                  ctx.ui,
                  "Memory is disabled in Harmony preferences.",
                  "info",
                );
                return;
              }
              await route.run(ctx, argument);
            },
          },
  );
  return {
    preferencesChanged,
    resetSession,
    interruptSession,
    onInput,
    beforeAgentStart,
    onAgentEnd,
    onToolCall,
    onCacheWarming,
    beforeProviderRequest,
    projectContext,
    tool,
    routes: guardedRoutes,
    capture: { client, eligible, failure },
  };
}
