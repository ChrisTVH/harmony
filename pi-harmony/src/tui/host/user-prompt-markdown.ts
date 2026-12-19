import { readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { hasHarmonyLauncherPresentation } from "./launch.ts";
import { replaceMethod } from "./presentation-binding.ts";

type Token = { type: string; depth?: number };
type Markdown = { renderToken(token: Token, ...args: unknown[]): string[] };
type UserMessage = { children?: Markdown[]; rebuild(): void };
const installed = Symbol.for("harmony.tui.user-prompt-headings");

/** Keep Pi's Markdown parser, links and inline styles. Only user headings
 * use the native clean heading style (no underline or visible hash prefix). */
export async function installUserPromptMarkdown(
  entry = process.argv[1],
): Promise<void> {
  if (
    !entry ||
    !hasHarmonyLauncherPresentation() ||
    process.env.HARMONY_MCP_ONLY === "1"
  )
    return;
  try {
    const dist = dirname(realpathSync(entry));
    const pkg = JSON.parse(
      readFileSync(join(dirname(dist), "package.json"), "utf8"),
    );
    if (
      pkg.name !== "@earendil-works/pi-coding-agent" ||
      pkg.version !== "1.10.0"
    )
      return;
    const { UserMessageComponent } = await import(
      pathToFileURL(join(dist, "modes/interactive/components/user-message.js"))
        .href
    );
    const prototype: UserMessage = UserMessageComponent.prototype;
    const rebuild = prototype.rebuild;
    if (typeof rebuild !== "function" || Reflect.get(rebuild, installed))
      return;
    function rebuildWithCleanHeadings(this: UserMessage): void {
      rebuild.call(this);
      const markdown =
        this.children?.length === 1 ? this.children[0] : undefined;
      const render = markdown?.renderToken;
      if (!markdown || typeof render !== "function") return;
      replaceMethod(
        markdown,
        "renderToken",
        function (this: Markdown, token, ...args) {
          return render.call(
            this,
            token.type === "heading" && token.depth !== 2
              ? { ...token, depth: 2 }
              : token,
            ...args,
          );
        },
      );
    }
    Reflect.set(rebuildWithCleanHeadings, installed, true);
    replaceMethod(prototype, "rebuild", rebuildWithCleanHeadings);
  } catch {
    // Unsupported Pi builds keep their native Markdown presentation.
  }
}
