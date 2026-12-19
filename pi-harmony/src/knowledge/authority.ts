import { loadPrimaryDefinition } from "../agents/definitions/store.ts";

/** The launcher supplies the identity; a secondary definition cannot act as the interactive primary. */
export async function requireKnowledgePrimary(
  actor: string | undefined,
  home: string,
): Promise<void> {
  const definition = await loadPrimaryDefinition(actor ?? "harmony", home);
  if (definition.role !== "primary")
    throw new Error(
      "Project Knowledge requires a verified interactive primary.",
    );
}
