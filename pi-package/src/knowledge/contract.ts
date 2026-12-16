export const PROJECT_TOOLS = ["harmony_notepad", "harmony_todo", "harmony_knowledge_search", "harmony_plan"] as const;

export function projectKnowledgeEnabled(): boolean {
	return process.env.HARMONY_PROJECT_KNOWLEDGE === "1";
}
