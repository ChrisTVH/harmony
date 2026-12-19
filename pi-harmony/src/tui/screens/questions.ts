import { inputText, notifyOperator, selectOption } from "../host/operator.ts";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { visible, type Answer, type Prompt } from "../../questions/form.ts";

interface Draft {
  prompt: Prompt;
  answer: Answer;
}
type View =
  | { kind: "review" }
  | { kind: "page"; index: number; returnTo: "sequence" | "review" };

export async function runForm(
  ctx: ExtensionContext,
  prompts: Prompt[],
  signal: AbortSignal,
): Promise<Answer[] | undefined> {
  const drafts: Draft[] = prompts.map((prompt) => ({
    prompt,
    answer: { questionId: prompt.id, optionIds: [] },
  }));
  const opts = { signal, blockedKind: "question" as const };
  const CANCEL = "Cancel questionnaire";
  const NEXT = "Next";
  const BACK = "Previous question";
  const OTHER = "Type your own answer";
  const CLEAR = "Remove typed answer";
  const SEND = "Send answers";
  let view: View = { kind: "page", index: 0, returnTo: "sequence" };
  while (!signal.aborted) {
    switch (view.kind) {
      case "review": {
        const rows = drafts.map(({ prompt, answer }, index) => {
          const labels = answer.optionIds.map(
            (id) => prompt.options?.find((o) => o.id === id)?.label,
          );
          return `${index + 1}. ${prompt.header}: ${[...labels, answer.text].filter(Boolean).join("; ")}`;
        });
        const edits = drafts.map(
          ({ prompt }, index) => `Edit ${index + 1}: ${prompt.header}`,
        );
        const value = await selectOption(
          ctx.ui,
          "Questions · Review answers\n" + rows.join("\n"),
          [CANCEL, ...edits, SEND],
          opts,
        );
        if (signal.aborted || value === undefined || value === CANCEL)
          return undefined;
        if (value === SEND) return drafts.map(({ answer }) => answer);
        const selected = edits.indexOf(value);
        if (selected < 0) return undefined;
        view = { kind: "page", index: selected, returnTo: "review" };
        break;
      }
      case "page": {
        const index: number = view.index;
        const returnTo: "sequence" | "review" = view.returnTo;
        const draft = drafts[index];
        if (!draft) return undefined;
        const { prompt, answer } = draft;
        const selected = new Set(answer.optionIds);
        const options = (prompt.options ?? []).map((option, index) => ({
          id: option.id,
          label: `${selected.has(option.id) ? "[x]" : "[ ]"} ${index + 1}. ${option.label}${option.description ? " · " + option.description : ""}`,
        }));
        const canAdvance = !!(answer.optionIds.length || answer.text);
        const result = await selectOption(
          ctx.ui,
          `Questions · ${index + 1}/${prompts.length} · ${prompt.header}\n${prompt.question}${answer.text ? "\nTyped: " + answer.text : ""}`,
          [
            CANCEL,
            ...options.map((item) => item.label),
            OTHER,
            ...(answer.text ? [CLEAR] : []),
            ...(returnTo === "sequence" && index > 0 ? [BACK] : []),
            ...(canAdvance ? [NEXT] : []),
          ],
          opts,
        );
        if (signal.aborted || result === undefined || result === CANCEL)
          return undefined;
        if (result === OTHER) {
          const text = await inputText(
            ctx.ui,
            prompt.question,
            answer.text ?? "Your answer",
            opts,
          );
          if (signal.aborted) return undefined;
          if (typeof text !== "string" || !text.trim()) continue;
          try {
            answer.text = visible(text, 256);
          } catch {
            notifyOperator(
              ctx.ui,
              "Use a visible answer of at most 256 UTF-8 bytes.",
              "warning",
            );
            continue;
          }
          if (!prompt.multiple) answer.optionIds = [];
        } else if (result === CLEAR && answer.text) {
          delete answer.text;
        } else if (result === BACK && returnTo === "sequence" && index > 0) {
          view = { kind: "page", index: index - 1, returnTo };
        } else if (result === NEXT && canAdvance) {
          view =
            returnTo === "review" || index + 1 === drafts.length
              ? { kind: "review" }
              : { kind: "page", index: index + 1, returnTo };
        } else {
          const option = options.find((item) => item.label === result);
          if (!option) return undefined;
          if (prompt.multiple) {
            if (selected.has(option.id)) selected.delete(option.id);
            else selected.add(option.id);
            answer.optionIds = options
              .map((item) => item.id)
              .filter((id) => selected.has(id));
          } else {
            answer.optionIds = [option.id];
            delete answer.text;
          }
        }
        break;
      }
    }
  }
}
