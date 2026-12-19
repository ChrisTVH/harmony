import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerHarmonyThemeDefault } from "./src/tui/themes/default.ts";
import { installUserPromptMarkdown } from "./src/tui/host/user-prompt-markdown.ts";
import { installStartupPresentation } from "./src/tui/host/startup-presentation.ts";
import { registerSkillCommand } from "./src/skills/command.ts";
import { bindSkillsAside } from "./src/skills/aside.ts";
import type { SessionChromeHost } from "./src/tui/host/welcome-banner.ts";
import { registerHarmonyFooter } from "./extensions/host/footer.ts";
import { registerHarmonyResultRenderers } from "./extensions/host/tool-results.ts";
import { registerSessionTitles } from "./extensions/host/session-titles.ts";
import { registerHarmonyStartupHeader } from "./extensions/host/startup-header.ts";
import { registerHarmonyWelcome } from "./extensions/host/welcome.ts";
import authorizedSources from "./extensions/host/authorized-sources.ts";
import codemode from "./extensions/host/codemode.ts";
import discovery from "./extensions/tools/discovery.ts";
import guidance from "./extensions/agents/guidance.ts";
import { registerHarmonySessionExit } from "./extensions/host/session-exit.ts";
import { registerSessionDashboard } from "./extensions/host/session-dashboard.ts";
import { registerSessionRetention } from "./extensions/host/session-retention.ts";
import { registerInteraction } from "./extensions/host/interaction.ts";
import { registerProjectKnowledge } from "./extensions/tools/knowledge.ts";
import { registerMemory } from "./extensions/tools/memory.ts";
import { registerOrchestration } from "./extensions/agents/orchestration.ts";
import patch from "./extensions/tools/patch.ts";
import { planCommands } from "./extensions/tools/plan.ts";
import question from "./extensions/tools/question.ts";
import read from "./extensions/tools/read.ts";
import type { ScratchQuery } from "./src/scratch/runtime.ts";
import registerScratch from "./extensions/tools/scratch.ts";
import { registerSecret } from "./extensions/tools/secret.ts";
import secondary from "./extensions/agents/secondary.ts";
import status from "./extensions/tools/status.ts";
import { registerTerminal } from "./extensions/tools/terminal.ts";
import webProvenance from "./extensions/tools/web/web-provenance.ts";
import webfetch from "./extensions/tools/web/webfetch.ts";
import websearch from "./extensions/tools/web/websearch.ts";
import { scriptBroker } from "./src/codemode/broker.ts";
import {
  registerHarmonyCommands,
  type CommandRoute,
} from "./src/commands/router.ts";
import {
  registerPreferences,
  sidebarEnabled,
} from "./src/preferences/operator.ts";
import { registerHarmonyAside } from "./extensions/host/aside.ts";
import { createAsideData } from "./src/tui/aside/data.ts";
import { setAsideVisible } from "./src/tui/aside/sources.ts";
import { workspaceQueryGroup } from "./src/interaction/workspace-query-group.ts";
import { registerSessionUndo } from "./src/sessions/undo.ts";
import { bindSecondarySessionsAside } from "./src/sessions/children/aside.ts";
import { registerGoals } from "./src/goals/operator.ts";
import { registerHarmonyAttachments } from "./extensions/host/attachments.ts";

export default async function (pi: ExtensionAPI): Promise<void> {
  const asideData = createAsideData(pi);
  registerHarmonyThemeDefault(pi);
  registerHarmonySessionExit(pi);
  const sessionChrome: SessionChromeHost = {};
  const welcomeVisible = registerHarmonyWelcome(pi, sessionChrome);
  registerHarmonyStartupHeader(pi, welcomeVisible, sessionChrome);
  registerSessionTitles(pi);
  registerHarmonyFooter(pi, welcomeVisible, sessionChrome);
  registerHarmonyResultRenderers(pi);
  const preferences = registerPreferences(pi, welcomeVisible);
  const retention = registerSessionRetention(pi);
  const sessions = await registerSessionDashboard(pi, retention.restore);
  registerSessionUndo(pi);
  const broker = scriptBroker(pi);
  const sources = authorizedSources(pi);
  registerSkillCommand(pi);
  bindSkillsAside(pi);
  bindSecondarySessionsAside(pi);
  const scratchQuery: ScratchQuery = (...args) => scratch.query(...args);
  const queries = workspaceQueryGroup();
  discovery(broker.host, scratchQuery, queries);
  registerGoals(pi);
  guidance(pi);
  const memory = registerMemory(pi);
  const code: CommandRoute[] = [];
  const permissions = registerInteraction(
    pi,
    (permits) => code.push(...codemode(pi, permits, broker)),
    queries,
  );
  patch(broker.host, scratchQuery);
  const plan = planCommands(pi);
  const knowledge = registerProjectKnowledge(pi);
  question(pi);
  const ssh = registerSecret(pi);
  read(broker.host, scratchQuery, queries, {
    readAttachment: (...args) => scratch.readAttachment(...args),
    viewAttachment: (...args) => scratch.viewAttachment(...args),
  });
  const scratch = registerScratch(pi);
  const delegation = secondary(pi);
  status(broker.host);
  const terminal = registerTerminal(pi, scratch);
  const orchestration = registerOrchestration(pi);
  webProvenance(pi);
  webfetch(pi);
  websearch(pi);
  const aside = registerHarmonyAside(
    pi,
    asideData.read,
    sidebarEnabled,
    (ctx, visible) => setAsideVisible(pi, ctx, visible),
  );
  registerHarmonyCommands(pi, [
    ...preferences,
    ...permissions,
    ...sources,
    ...retention.routes,
    ...sessions,
    ...plan,
    ...terminal,
    ...code,
    ...delegation,
    ...orchestration,
    ...ssh,
    ...memory,
    ...knowledge,
    ...aside.routes,
  ]);
  await Promise.all([
    asideData.ready,
    registerHarmonyAttachments(pi, welcomeVisible, scratch),
    installUserPromptMarkdown(),
  ]);
  await installStartupPresentation();
}
