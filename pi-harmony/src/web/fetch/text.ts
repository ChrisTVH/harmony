import { MAX_PRESENTED_BYTES } from "../shared/evidence.ts";

const basicEntities: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

function decode(text: string): string {
  return text.replace(
    /&(#(?:[0-9]{1,7}|x[0-9a-f]{1,6})|amp|lt|gt|quot|apos|nbsp);/giu,
    (full, key: string) => {
      const lower = key.toLowerCase();
      if (!lower.startsWith("#")) return basicEntities[lower] ?? full;
      const hexadecimal = lower.startsWith("#x");
      const scalar = Number.parseInt(
        lower.slice(hexadecimal ? 2 : 1),
        hexadecimal ? 16 : 10,
      );
      return scalar > 0 &&
        scalar <= 0x10ffff &&
        !(scalar >= 0xd800 && scalar <= 0xdfff)
        ? String.fromCodePoint(scalar)
        : "\uFFFD";
    },
  );
}

export type FetchFormat = "text" | "markdown" | "html";

interface Extracted {
  text: string;
  truncated?: true;
}

/** Collect the normalized prefix without retaining a growing rewritten document. */
function boundedText() {
  const parts: string[] = [];
  let bytes = 0,
    pending = "",
    truncated = false;
  return {
    get full() {
      return truncated;
    },
    append(value: string) {
      if (truncated) return;
      for (const char of value) {
        if (/\s/u.test(char)) {
          if (bytes > 0)
            pending = char === "\n" || pending === "\n" ? "\n" : " ";
          continue;
        }
        const length = pending.length + Buffer.byteLength(char, "utf8");
        if (bytes + length > MAX_PRESENTED_BYTES) {
          truncated = true;
          break;
        }
        parts.push(pending + char);
        bytes += length;
        pending = "";
      }
    },
    result(): Extracted {
      return {
        text: parts.join(""),
        ...(truncated && { truncated: true as const }),
      };
    },
  };
}

function convertHtml(source: string, markdownBase?: string): Extracted {
  if (typeof HTMLRewriter !== "function")
    throw new Error(
      "Reading HTML requires Pi running on Bun. Raw HTML was not returned.",
    );
  try {
    const cleaned = new HTMLRewriter()
      .on(
        "title,script,style,template,noscript,iframe,object,embed,svg,[hidden],[aria-hidden=true]",
        {
          element(node) {
            node.remove();
          },
        },
      )
      .on("[style]", {
        element(node) {
          const style = node.getAttribute("style") ?? "";
          if (
            /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*(?:hidden|collapse)|opacity\s*:\s*0(?:\.0+)?)\s*(?:!\s*important\s*)?(?:;|$)/iu.test(
              style,
            )
          )
            node.remove();
        },
      })
      .on("h1,h2,h3,h4,h5,h6,p,li,br,pre,section,article,main,div,tr,td,th", {
        element(node) {
          node.before("\n");
          node.after("\n");
        },
      })
      .transform(source);
    const output = boundedText();
    const collector = new HTMLRewriter();
    if (markdownBase) {
      collector
        .on("h1,h2,h3,h4,h5,h6", {
          element(node) {
            output.append("#".repeat(Number(node.tagName[1])) + " ");
          },
        })
        .on("li", {
          element() {
            output.append("- ");
          },
        })
        .on("a[href]", {
          element(node) {
            const raw = node.getAttribute("href");
            if (!raw || raw.startsWith("#") || raw.length > 2048 || output.full)
              return;
            node.onEndTag(() => {
              if (output.full) return;
              try {
                const url = new URL(decode(raw), markdownBase);
                if (
                  !["http:", "https:"].includes(url.protocol) ||
                  url.username ||
                  url.password ||
                  url.href.length > 2048
                )
                  return;
                output.append(" <" + url.href + ">");
              } catch {
                /* Malformed links leave only their visible label. */
              }
            });
          },
        });
    }
    let nodeText = "";
    collector
      .onDocument({
        text(chunk) {
          if (output.full) return;
          // Entities can span text chunks; decode a complete text node once.
          nodeText += chunk.text;
          if (!chunk.lastInTextNode) return;
          output.append(decode(nodeText));
          nodeText = "";
        },
      })
      .transform(cleaned);
    return output.result();
  } catch {
    throw new Error(
      "Could not extract readable HTML. Raw HTML was not returned.",
    );
  }
}

export function readableText(
  contentType: string,
  source: string,
): Extracted & { mode: "text" } {
  return {
    ...(isHtml(contentType) ? convertHtml(source) : { text: source }),
    mode: "text",
  };
}

function isHtml(contentType: string): boolean {
  return contentType === "text/html" || contentType === "application/xhtml+xml";
}

export function formatFetched(
  contentType: string,
  source: string,
  format: FetchFormat,
  url: string,
): Extracted & { mode: FetchFormat } {
  if (format === "text") return readableText(contentType, source);
  if (isHtml(contentType))
    return {
      ...(format === "html" ? { text: source } : convertHtml(source, url)),
      mode: format,
    };
  return {
    text: source,
    mode:
      contentType === "text/markdown" && format === "markdown"
        ? "markdown"
        : "text",
  };
}
