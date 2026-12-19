import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { CommandChoice, CommandRoute } from "../../commands/router.ts";
import type { SessionMenu, SessionMenuRow } from "./session-library.ts";

export interface HarmonyMenuSelection {
  route: CommandRoute;
  argument?: string;
  typeArgument?: true;
  stayOpen?: true;
  returnToRoot?: true;
}

const groupNames: ReadonlyMap<string, string> = new Map([
  ["api", "API credentials"],
  ["codemode", "Code Mode"],
  ["permissions", "Permissions"],
  ["preferences", "Preferences"],
  ["primary", "Primary agents"],
  ["secondary", "Secondary agents"],
  ["sessions", "Session maintenance"],
  ["ssh", "SSH"],
]);

const label = (slug: string): string =>
  slug.charAt(0).toUpperCase() + slug.slice(1).replaceAll("-", " ");

function argumentMenu(
  route: CommandRoute,
  routeLabel: string,
  choices: readonly CommandChoice[] = [],
): SessionMenu<HarmonyMenuSelection> {
  const argument = route.argument!;
  const rows: SessionMenuRow<HarmonyMenuSelection>[] = [];
  if (!argument.required)
    rows.push({ label: "Continue without a value", value: { route } });
  const seen = new Set<string>();
  for (const item of choices.slice(0, 128)) {
    if (
      seen.has(item.value) ||
      !argument.valid(item.value) ||
      /[\s\p{Cc}\p{Cf}]/u.test(item.value)
    )
      continue;
    if (item.value.length > (argument.maxLength ?? 256)) continue;
    seen.add(item.value);
    rows.push({
      label: item.label,
      detail: item.description,
      search: item.value,
      value: { route, argument: item.value },
    });
  }
  rows.push({
    label: "Enter a value",
    detail: argument.usage,
    value: { route, typeArgument: true },
  });
  return { title: routeLabel, rows };
}

/** A section with one dedicated editor can open the editor, not a one-item menu. */
export function directHarmonyGroup(
  routes: readonly CommandRoute[],
  ctx: ExtensionCommandContext,
): CommandRoute | undefined {
  const visible = routes.filter((route) => route.menu !== false);
  const route = visible[0];
  return visible.length === 1 &&
    route &&
    !route.argument &&
    typeof route.menu === "function" &&
    route.menu(ctx).directGroup
    ? route
    : undefined;
}

export function harmonyCommandMenu(
  routes: readonly CommandRoute[],
  ctx: ExtensionCommandContext,
  selectedGroup?: string,
): SessionMenu<HarmonyMenuSelection> & {
  initialBranch?: SessionMenu<HarmonyMenuSelection>;
} {
  const groups = new Map<string, CommandRoute[]>();
  for (const route of routes) {
    if (route.menu === false) continue;
    const current = groups.get(route.group) ?? [];
    if (!groups.has(route.group)) groups.set(route.group, current);
    if (!current.some((item) => item.action === route.action))
      current.push(route);
  }
  const buildGroup = (
    name: string,
    commands: readonly CommandRoute[],
  ): SessionMenu<HarmonyMenuSelection> => {
    const rows: SessionMenuRow<HarmonyMenuSelection>[] = [];
    const sections = new Map<string, SessionMenuRow<HarmonyMenuSelection>[]>();
    for (const route of commands) {
      const presentation =
        typeof route.menu === "function" ? route.menu(ctx) : undefined;
      const routeLabel = presentation?.label ?? label(route.action);
      const row = {
        label: routeLabel,
        detail: presentation?.detail ?? route.description,
        search: route.action,
      };
      let target = rows;
      if (presentation?.section) {
        const title = presentation.section;
        let children = sections.get(title);
        if (!children) {
          children = [];
          sections.set(title, children);
          rows.push({ label: title, branch: { title, rows: children } });
        }
        target = children;
      }
      if (!route.argument) {
        target.push({
          ...row,
          value: presentation?.stayOpen ? { route, stayOpen: true } : { route },
        });
        continue;
      }
      const options = route.argument.choices;
      if (!options) {
        target.push({ ...row, branch: argumentMenu(route, routeLabel) });
        continue;
      }
      target.push({
        ...row,
        async load(signal) {
          // An unavailable live catalog doesn't prevent validated manual entry.
          const choices = await Promise.resolve()
            .then(options)
            .catch(() => []);
          signal.throwIfAborted();
          return argumentMenu(route, routeLabel, choices);
        },
      });
    }
    return { title: groupNames.get(name) ?? label(name), rows };
  };
  let initialBranch: SessionMenu<HarmonyMenuSelection> | undefined;
  const rows = [...groups].map(([name, commands]) => {
    const row = {
      label: groupNames.get(name) ?? label(name),
      search: [name, ...commands.map((item) => item.action)].join(" "),
    };
    const direct = directHarmonyGroup(commands, ctx);
    if (direct)
      return { ...row, value: { route: direct, returnToRoot: true as const } };
    const branch = buildGroup(name, commands);
    if (selectedGroup === name) initialBranch = branch;
    return { ...row, branch };
  });
  return { title: "Harmony", rows, initialBranch };
}
