import type { ContextWithSystemEvent } from "@earendil-works/pi-coding-agent";

type Messages = ContextWithSystemEvent["messages"];

const keys = [
  "harmony_global_instructions",
  "harmony_primary_behavior",
  "harmony_primary_agent",
] as const;
type Sections = Partial<Record<(typeof keys)[number], string>>;

/** Replace only Harmony-owned sections in the outbound transcript; leave Pi's tool deltas and history intact. */
export function projectGuidance(
  messages: Messages,
  current: Sections,
): Messages | undefined {
  let changed = false;
  const projected = messages.map((message, index) => {
    if (message.role !== "system") return message;
    const sections = { ...message.sections };
    for (const key of keys) {
      if (Object.hasOwn(sections, key)) {
        delete sections[key];
        changed = true;
      }
    }
    if (index === 0 && Object.keys(current).length > 0) {
      Object.assign(sections, current);
      changed = true;
    }
    return { ...message, sections };
  });
  if (messages[0]?.role !== "system" && Object.keys(current).length > 0) {
    return [
      { role: "system", content: "", sections: current, timestamp: 0 },
      ...projected,
    ];
  }
  return changed ? projected : undefined;
}

/** Reserve the last model call for an answer without changing Pi's durable tool loadout. */
export function finalAnswerOnly(messages: Messages): Messages {
  const section =
    "<harmony_final_step>\nThis is the final model step. Do not call tools. Summarize the result and state any remaining work.\n</harmony_final_step>";
  const projected = messages.map((message, index) => {
    if (message.role !== "system") return message;
    const { toolsAdded: _added, toolsRemoved: _removed, ...rest } = message;
    return index === 0
      ? { ...rest, sections: { ...rest.sections, harmony_final_step: section } }
      : rest;
  });
  return projected[0]?.role === "system"
    ? projected
    : [{ role: "system", content: section, timestamp: 0 }, ...projected];
}
