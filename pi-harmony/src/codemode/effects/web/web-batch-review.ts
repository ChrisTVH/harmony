import { selectOption } from "../../../tui/host/operator.ts";
import {
  recipientLabel,
  type Destination,
} from "../../../interaction/delivery.ts";
import {
  interact,
  type InteractionContext,
} from "../../../interaction/lifecycle.ts";
import { quotedField } from "../../../interaction/quote.ts";
import type { WebPlan } from "../../../web/request-plan.ts";

function reviewRows(plan: WebPlan): string[][] {
  const fields =
    plan.kind === "fetch"
      ? ["Fetch: " + quotedField(plan.url)]
      : [
          "Search: " + quotedField(plan.query),
          "Possible providers: " + plan.providers.join(", "),
        ];
  const lines = fields.flatMap((field) => {
    const chars = Array.from(field);
    return Array.from({ length: Math.ceil(chars.length / 64) }, (_, index) =>
      chars.slice(index * 64, (index + 1) * 64).join(""),
    );
  });
  return Array.from({ length: Math.ceil(lines.length / 6) }, (_, index) =>
    lines.slice(index * 6, (index + 1) * 6),
  );
}

export async function reviewWebBatch(
  ctx: InteractionContext,
  model: Destination,
  plans: readonly WebPlan[],
  signal: AbortSignal,
  check: () => void,
): Promise<readonly boolean[] | undefined> {
  return interact(ctx, signal, async (active) => {
    const choices: boolean[] = [];
    for (const [index, plan] of plans.entries()) {
      const pages = reviewRows(plan);
      let page = 0;
      for (;;) {
        check();
        active.throwIfAborted();
        const last = page === pages.length - 1;
        const choice = await selectOption(
          ctx.ui,
          `Web batch item ${index + 1}/${plans.length} (${page + 1}/${pages.length})\n` +
            (pages[page] ?? []).join("\n"),
          [
            "Cancel batch",
            ...(page ? ["Previous page"] : []),
            ...(last ? ["Skip item", "Select item"] : ["Next page"]),
          ],
          { signal: active, blockedKind: "permission" },
        );
        check();
        if (active.aborted) return;
        if (choice === "Next page" && !last) page++;
        else if (choice === "Previous page" && page > 0) page--;
        else if (last && (choice === "Skip item" || choice === "Select item")) {
          choices.push(choice === "Select item");
          break;
        } else return;
      }
    }
    const selected = choices.flatMap((selected, index) =>
      selected ? [index + 1] : [],
    );
    if (!selected.length) return choices;
    const accept = `Send ${selected.length} selected request${selected.length === 1 ? "" : "s"}`;
    const answer = await selectOption(
      ctx.ui,
      `Send web batch items ${selected.join(", ")}?\nOne-time result recipient: ${recipientLabel(model)}`,
      ["Cancel batch", accept],
      { signal: active, blockedKind: "permission" },
    );
    check();
    if (!active.aborted && answer === accept) return choices;
  });
}
