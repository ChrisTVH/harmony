import {
  addAutocomplete,
  inputText,
  notifyOperator,
} from "../tui/host/operator.ts";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import { harmonyAutocomplete } from "../tui/editor/autocomplete.ts";
import { interact } from "../interaction/lifecycle.ts";
import {
  harmonyCommandMenu,
  directHarmonyGroup,
} from "../tui/screens/harmony-commands.ts";
import { showSessionLibrary as showBranchMenu } from "../tui/screens/session-library.ts";

export interface CommandChoice {
  value: string;
  label: string;
  description?: string;
}

export interface CommandArgument {
  usage: string;
  required?: boolean;
  maxLength?: number;
  valid(value: string): boolean;
  acceptsPrefix?(value: string): boolean;
  choices?(): readonly CommandChoice[] | Promise<readonly CommandChoice[]>;
}

export interface CommandRoute {
  group: string;
  action: string;
  description: string;
  menu?:
    | false
    | ((ctx: ExtensionCommandContext) => {
        label: string;
        detail?: string;
        section?: string;
        stayOpen?: boolean;
        directGroup?: boolean;
      });
  argument?: CommandArgument;
  run(ctx: ExtensionCommandContext, argument?: string): Promise<void>;
}

const NAME = "harmony";
const MAX_INPUT = 256;

function retiredCommand(text: string): string | undefined {
  const name =
    /^\s*\/harmony-(goal|permissions|plan|terminal-stop)(?=\s|$)/u.exec(
      text,
    )?.[1];
  switch (name) {
    case "goal":
      return "/goal";
    case "permissions":
      return "/harmony permissions list";
    case "plan":
      return "/harmony plan show";
    case "terminal-stop":
      return "/harmony terminal stop";
    default:
      return undefined;
  }
}

function words(input: string): string[] {
  return input.match(/[^\s]+/gu) ?? [];
}

function inputLimit(route: CommandRoute | undefined): number {
  if (!route?.argument?.maxLength) return MAX_INPUT;
  return Math.max(
    MAX_INPUT,
    route.group.length + route.action.length + 2 + route.argument.maxLength,
  );
}

function nonempty(items: CommandChoice[]): CommandChoice[] | null {
  return items.length === 0 ? null : items;
}

function usage(route: CommandRoute): string {
  return [`/${NAME}`, route.group, route.action, route.argument?.usage]
    .filter(Boolean)
    .join(" ");
}

export function positiveId(value: string): boolean {
  return /^[1-9][0-9]*$/u.test(value) && Number.isSafeInteger(Number(value));
}

export async function completeCommands(
  routes: readonly CommandRoute[],
  input: string,
): Promise<CommandChoice[] | null> {
  routes = routes.filter((route) => route.menu !== false);
  if (
    input.length > Math.max(MAX_INPUT, ...routes.map(inputLimit)) ||
    /[\r\n]/u.test(input)
  )
    return null;
  const chunks = words(input);
  const prefix = /\s$/u.test(input) ? "" : (chunks.pop() ?? "");
  const [group, action] = chunks;
  const matches = (value: string): boolean => value.startsWith(prefix);
  if (group === undefined) {
    const groups = [...new Set(routes.map((route) => route.group))];
    if (groups.includes(prefix)) return null;
    return nonempty(
      groups
        .filter(matches)
        .map((value) => ({ value: value + " ", label: value })),
    );
  }
  if (action === undefined) {
    const commands = routes.filter((route) => route.group === group);
    if (commands.some((route) => route.action === prefix)) return null;
    return nonempty(
      commands
        .filter((route) => matches(route.action))
        .map((route) => ({
          value: `${group} ${route.action}${route.argument ? " " : ""}`,
          label: route.action,
          description: route.description,
        })),
    );
  }
  if (chunks.length !== 2) return null;
  const route = routes.find(
    (route) => route.group === group && route.action === action,
  );
  if (input.length > inputLimit(route)) return null;
  const argument = route?.argument;
  if (
    !route ||
    !argument?.choices ||
    (argument.maxLength !== undefined && prefix.length > argument.maxLength) ||
    (prefix && argument.acceptsPrefix && !argument.acceptsPrefix(prefix))
  )
    return null;
  try {
    const options = (await argument.choices()).filter((item) =>
      validArgument(route, item.value),
    );
    if (options.some((item) => item.value === prefix)) return null;
    return nonempty(
      options
        .filter((item) => matches(item.value))
        .map((item) => ({
          ...item,
          value: `${group} ${action} ${item.value}`,
        })),
    );
  } catch {
    return null;
  }
}

function relocatedRoute(group?: string, action?: string): string | undefined {
  if (group === "goal") return "/goal";
  if (group !== "sessions") return;
  switch (action) {
    case "manage":
      return "/session";
    case "children":
      return "/session children";
    case "delete":
      return "/session delete";
    case "archive":
      return "/session archive";
    case "restore":
    case "restore-id":
      return "/session restore";
  }
}

function validArgument(
  route: CommandRoute,
  argument: string | undefined,
): boolean {
  return argument === undefined
    ? !route.argument?.required
    : !!route.argument &&
        argument.length > 0 &&
        !/[\s\p{Cc}\p{Cf}]/u.test(argument) &&
        argument.length <= (route.argument.maxLength ?? MAX_INPUT) &&
        route.argument.valid(argument);
}

async function browseCommands(
  ctx: ExtensionCommandContext,
  routes: readonly CommandRoute[],
  group?: string,
): Promise<void> {
  const owner = ctx.sessionManager;
  const id = owner.getSessionId();
  const leaf = owner.getLeafId();
  const cwd = ctx.cwd;
  const current = () =>
    !ctx.signal?.aborted &&
    ctx.sessionManager === owner &&
    owner.getSessionId() === id &&
    owner.getLeafId() === leaf &&
    ctx.cwd === cwd;
  if (group !== undefined) {
    const direct = directHarmonyGroup(
      routes.filter((route) => route.group === group),
      ctx,
    );
    if (direct && current()) {
      await direct.run(ctx);
      return;
    }
  }
  let section = group;
  while (current()) {
    let selected;
    try {
      selected = await interact(ctx, ctx.signal, async (signal) => {
        const menu = harmonyCommandMenu(routes, ctx, section);
        const selected = await showBranchMenu(
          ctx.ui,
          menu,
          signal,
          menu.initialBranch,
        );
        if (!selected || signal.aborted || !current()) return;
        if (!selected.typeArgument) return selected;
        const value = await inputText(
          ctx.ui,
          usage(selected.route),
          selected.route.argument?.usage,
          { signal },
        );
        if (value === undefined || signal.aborted || !current()) return;
        return { ...selected, argument: value.trim() || undefined };
      });
    } catch {
      if (current())
        notifyOperator(
          ctx.ui,
          "The Harmony menu could not open in this session.",
          "warning",
        );
      return;
    }
    if (!selected || !current()) return;
    if (!validArgument(selected.route, selected.argument)) {
      notifyOperator(ctx.ui, "Usage: " + usage(selected.route), "warning");
      return;
    }
    // Release the selector's interaction slot before a control opens its
    // own consent dialog. Stateful controls then redraw their own section.
    await selected.route.run(ctx, selected.argument);
    if (selected.returnToRoot) section = undefined;
    else if (selected.stayOpen) section = selected.route.group;
    else return;
  }
}

/** Normal Pi slash dispatch precedes input hooks; a missed local command is never a model prompt. */
export function protectLocalCommand(
  pi: ExtensionAPI,
  name: "harmony" | "goal" | "undo",
): void {
  const prefix = new RegExp("^\\s*/" + name + "(?=\\s|$)", "iu");
  pi.on("input", ({ text }, ctx) => {
    if (!prefix.test(text)) return;
    if (ctx.hasUI) {
      try {
        notifyOperator(
          ctx.ui,
          "The local command was not run. Start the line with the lowercase command and use a space before arguments.",
          "warning",
        );
      } catch {
        /* A broken notice must not turn this command into a prompt. */
      }
    }
    return { action: "handled" };
  });
}

export function registerHarmonyCommands(
  pi: ExtensionAPI,
  routes: readonly CommandRoute[],
): void {
  if (routes.length === 0) return;
  protectLocalCommand(pi, NAME);
  pi.on("session_start", (_event, ctx) => {
    if (ctx.hasUI) addAutocomplete(ctx.ui, harmonyAutocomplete);
  });
  pi.on("input", ({ text, source }, ctx) => {
    if (source === "extension") return;
    const replacement = retiredCommand(text);
    if (!replacement) return;
    // Removed operator commands must not fall through as model prompts.
    if (ctx.hasUI)
      notifyOperator(
        ctx.ui,
        `This Harmony command moved. Use ${replacement}.`,
        "warning",
      );
    return { action: "handled" };
  });
  pi.registerCommand(NAME, {
    description: "Browse Harmony operator commands.",
    getArgumentCompletions: (input) => completeCommands(routes, input),
    async handler(input, ctx) {
      if (!ctx.hasUI) return;
      if (
        input.length > Math.max(MAX_INPUT, ...routes.map(inputLimit)) ||
        /[\r\n]/u.test(input)
      ) {
        notifyOperator(
          ctx.ui,
          "Use a single Harmony command within its argument limit.",
          "warning",
        );
        return;
      }
      const [group, action, argument, ...extra] = words(input);
      const route = routes.find(
        (candidate) => candidate.group === group && candidate.action === action,
      );
      const fallback = route && group === "sessions" && action === "manage";
      const relocated = !fallback && relocatedRoute(group, action);
      if (relocated) {
        notifyOperator(
          ctx.ui,
          "This Harmony command moved. Use " + relocated + ".",
          "warning",
        );
        return;
      }
      if (
        ctx.mode === "tui" &&
        !action &&
        (group === undefined || routes.some((item) => item.group === group))
      ) {
        await browseCommands(ctx, routes, group);
        return;
      }
      if (!route) {
        const matchingGroup = routes.filter(
          (candidate) => candidate.group === group,
        );
        const available = (
          matchingGroup.length > 0 ? matchingGroup : routes
        ).filter((route) => route.menu !== false);
        notifyOperator(
          ctx.ui,
          available.map(usage).join("\n"),
          action === undefined ? "info" : "warning",
        );
        return;
      }
      if (
        input.length > inputLimit(route) ||
        extra.length ||
        !validArgument(route, argument)
      ) {
        notifyOperator(ctx.ui, `Usage: ${usage(route)}`, "warning");
        return;
      }
      await route.run(ctx, argument);
    },
  });
}
