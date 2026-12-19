export const PROJECT_PLAN_TOOL = "harmony_plan";
export const PROJECT_TOOLS = [
  "harmony_notepad",
  "harmony_todo",
  "harmony_knowledge_search",
  PROJECT_PLAN_TOOL,
] as const;

export function projectKnowledgeEnabled(): boolean {
  return process.env.HARMONY_PROJECT_KNOWLEDGE === "1";
}
