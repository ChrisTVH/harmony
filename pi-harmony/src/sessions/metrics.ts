import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export function sessionMetrics(
  session: Pick<ExtensionContext["sessionManager"], "getEntries">,
) {
  let messages = 0,
    user = 0,
    assistant = 0,
    toolCalls = 0,
    toolResults = 0;
  let input = 0,
    output = 0,
    cached = 0,
    written = 0,
    cost = 0;
  for (const entry of session.getEntries()) {
    if (entry.type === "message") {
      messages++;
      if (entry.message.role === "user") user++;
      if (entry.message.role === "assistant") {
        assistant++;
        toolCalls += entry.message.content.filter(
          (item) => item.type === "toolCall",
        ).length;
      }
      if (entry.message.role === "toolResult") toolResults++;
    }
    const usage =
      entry.type === "usage" ||
      entry.type === "branch_summary" ||
      entry.type === "compaction"
        ? entry.usage
        : entry.type === "message" &&
            (entry.message.role === "assistant" ||
              entry.message.role === "toolResult")
          ? entry.message.usage
          : undefined;
    if (!usage) continue;
    input += usage.input + usage.cacheRead + usage.cacheWrite;
    output += usage.output;
    cached += usage.cacheRead;
    written += usage.cacheWrite;
    cost += usage.cost.total;
  }
  return {
    messages,
    user,
    assistant,
    toolCalls,
    toolResults,
    input,
    output,
    cached,
    written,
    cost,
  };
}
