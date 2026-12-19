import {
  parseFrontmatter,
  type ExtensionAPI,
  type SlashCommandInfo,
} from "@earendil-works/pi-coding-agent";
import { checkPolicy } from "../permissions/policy.ts";
import { skillsAutocomplete } from "../tui/editor/autocomplete.ts";
import {
  addAutocomplete,
  notifyOperator,
  selectOption,
} from "../tui/host/operator.ts";
import { listSkillIds, loadSkill } from "./store.ts";

type Origin = "Global" | "Project" | "Harmony" | "Temporary";
interface SkillChoice {
  id: string;
  label: string;
  description?: string;
  origin: Origin;
}

const SKILL_PREFIX = "skill:";
const HARMONY_TOOL = "harmony_skill";
const safeText = (value: string | undefined): string | undefined =>
  value?.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").trim() || undefined;

function nativeChoices(commands: SlashCommandInfo[]): SkillChoice[] {
  return commands.flatMap((command) => {
    if (command.source !== "skill" || !command.name.startsWith(SKILL_PREFIX))
      return [];
    const id = command.name.slice(SKILL_PREFIX.length);
    if (!id || id.length > 128 || /[\s\p{C}]/u.test(id)) return [];
    const origin =
      command.sourceInfo.scope === "project"
        ? "Project"
        : command.sourceInfo.scope === "user"
          ? "Global"
          : "Temporary";
    const selection = /^(harmony|pi):/u.test(id) ? "pi:" + id : id;
    return [
      {
        id: selection,
        label: id,
        description: safeText(command.description),
        origin,
      },
    ];
  });
}

async function catalog(
  pi: ExtensionAPI,
  query = "",
  exact = false,
): Promise<SkillChoice[]> {
  const prefix = exact ? query : query.toLowerCase();
  const harmonyOnly = prefix.startsWith("harmony:");
  const nativeOnly = prefix.startsWith("pi:");
  const matches = (id: string, label: string): boolean =>
    exact
      ? id === query
      : id.toLowerCase().startsWith(prefix) ||
        label.toLowerCase().startsWith(prefix);
  const skills = harmonyOnly
    ? []
    : nativeChoices(pi.getCommands()).filter((skill) =>
        matches(skill.id, skill.label),
      );
  if (
    !nativeOnly &&
    (!exact || harmonyOnly) &&
    pi.getAllTools().some((tool) => tool.name === HARMONY_TOOL)
  ) {
    for (const id of await listSkillIds()) {
      const selection = "harmony:" + id;
      if (!matches(selection, id)) continue;
      try {
        const text = await loadSkill(id);
        let description: string | undefined;
        try {
          const { frontmatter } = parseFrontmatter(text);
          if (typeof frontmatter.description === "string")
            description = safeText(frontmatter.description);
        } catch {
          /* A plain-text Harmony skill need not have valid YAML. */
        }
        skills.push({
          id: selection,
          label: id,
          description,
          origin: "Harmony",
        });
      } catch {
        /* Unsafe or missing files are not listed. */
      }
    }
  }
  return skills.sort(
    (a, b) => a.label.localeCompare(b.label) || a.id.localeCompare(b.id),
  );
}

function optionLabel(skill: SkillChoice): string {
  return `[${skill.origin}] ${skill.label}`;
}

export function registerSkillCommand(pi: ExtensionAPI): void {
  pi.on("session_start", (_event, ctx) => {
    if (ctx.hasUI) addAutocomplete(ctx.ui, skillsAutocomplete);
  });
  pi.registerCommand("skills", {
    description:
      "Choose a skill. Press Tab to see names, origins and descriptions.",
    async getArgumentCompletions(prefix) {
      if (prefix.length > 136 || /\s/u.test(prefix)) return null;
      const choices = await catalog(pi, prefix);
      return choices.length
        ? choices.map((skill) => ({
            value: skill.id,
            label: optionLabel(skill),
            description: skill.description,
          }))
        : null;
    },
    async handler(input, ctx) {
      if (!ctx.hasUI) return;
      if (!ctx.isIdle() || /[\r\n]/u.test(input) || input.length > 4096) {
        notifyOperator(
          ctx.ui,
          "Use /skills on one line, while the agent is idle.",
          "warning",
        );
        return;
      }
      let [id = "", task = ""] =
        input
          .trim()
          .match(/^(\S+)(?:\s+(.*))?$/u)
          ?.slice(1) ?? [];
      const choices = await catalog(pi, id, !!id);
      if (!id) {
        if (!choices.length) {
          notifyOperator(
            ctx.ui,
            "No skills are available in this session.",
            "info",
          );
          return;
        }
        const labels = choices.map(
          (skill) =>
            optionLabel(skill) +
            (skill.description ? "  " + skill.description : ""),
        );
        const picked = await selectOption(ctx.ui, "Choose a skill", labels);
        if (picked === undefined) return;
        id = choices[labels.indexOf(picked)]?.id ?? "";
        task = "";
      }
      const skill = choices.find((candidate) => candidate.id === id);
      if (!skill || !ctx.isIdle()) {
        notifyOperator(
          ctx.ui,
          "Skill unavailable. Use /skills to see available skills.",
          "warning",
        );
        return;
      }
      if (skill.origin === "Harmony") {
        if (!pi.getActiveTools().includes(HARMONY_TOOL)) {
          notifyOperator(
            ctx.ui,
            "Harmony Skill is not active in this session.",
            "warning",
          );
          return;
        }
        const rules = process.env.HARMONY_PERMISSION_RULES;
        try {
          if (
            (await checkPolicy(ctx, "skill", [skill.label], ctx.signal)) ===
              "deny" ||
            !ctx.isIdle() ||
            rules !== process.env.HARMONY_PERMISSION_RULES ||
            !pi.getActiveTools().includes(HARMONY_TOOL)
          ) {
            notifyOperator(
              ctx.ui,
              "Harmony Skill is blocked in this session.",
              "warning",
            );
            return;
          }
        } catch {
          notifyOperator(
            ctx.ui,
            "Could not verify the Harmony skill permission.",
            "warning",
          );
          return;
        }
        // Do not inject the skill here. The tool owns review, freshness
        // checks, and protected model delivery.
        pi.sendUserMessage(
          `Load the Harmony skill ${JSON.stringify(skill.label)} with harmony_skill before continuing.` +
            (task ? "\n\n" + task : ""),
        );
        return;
      }
      const command = SKILL_PREFIX + skill.label;
      const matches = pi
        .getCommands()
        .filter((entry) => entry.name === command);
      if (matches.length !== 1 || matches[0]?.source !== "skill") {
        notifyOperator(
          ctx.ui,
          "Pi's skill catalog changed. Select the skill again.",
          "warning",
        );
        return;
      }
      pi.sendUserMessage(`/${command}${task ? " " + task : ""}`, {
        expandPromptTemplates: true,
      });
    },
  });
}
