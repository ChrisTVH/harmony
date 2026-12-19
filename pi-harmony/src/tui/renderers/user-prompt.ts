import { basename } from "node:path";

const JSON_STRING = String.raw`"[^"\\\n]*(?:\\.[^"\\\n]*)*"`;
const INLINE_CODE = /((?<!`)`+)(?!`).*?\1(?!`)/u.source;
const TOKENS = new RegExp(
  String.raw`(?<!\\)(?:${INLINE_CODE}|\[Harmony attachment: (${JSON_STRING})\]|\bReference: (${JSON_STRING})( \((?:lines \d+–\d+|page \d+)\))?)`,
  "gu",
);
const COPIES_HEADING =
  "\n\nTemporary copies for this session (use harmony_view for images or harmony_read for text):\n";
const COPY =
  /^- "\/tmp\/harmony\/operator-attachments\/[a-zA-Z0-9_-]+\/[a-zA-Z0-9_.-]+"$/u;

function codeLabel(text: string): string {
  const delimiter = "`".repeat(
    1 +
      Math.max(
        0,
        ...[...text.matchAll(/`+/gu)].map((match) => match[0].length),
      ),
  );
  return delimiter + " " + text + " " + delimiter;
}

/** Pi still parses the user message as Markdown. Only its presentation of
 * Harmony's attachment annotations changes; persisted and model text do not. */
export function formatUserPrompt(markdown: string): string {
  if (
    !markdown.includes("Reference: ") &&
    !markdown.includes("[Harmony attachment: ")
  )
    return markdown;
  let fence: { marker: string; size: number } | undefined;
  let hasAttachment = false;
  const rendered = markdown
    .split("\n")
    .map((line) => {
      const delimiter = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line);
      if (fence) {
        if (
          delimiter &&
          delimiter[1]![0] === fence.marker &&
          delimiter[1]!.length >= fence.size &&
          !delimiter[2]!.trim()
        )
          fence = undefined;
        return line;
      }
      if (delimiter) {
        fence = { marker: delimiter[1]![0]!, size: delimiter[1]!.length };
        return line;
      }
      if (/^(?: {4}|\t)/u.test(line)) return line;
      return line.replace(
        TOKENS,
        (whole, code, attached, reference, detail) => {
          if (code) return whole;
          try {
            const path: string = JSON.parse(attached ?? reference);
            if (!path || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(path)) return whole;
            const name = basename(path.replace(/\/+$/u, "")) || path;
            if (attached) hasAttachment = true;
            const suffix =
              detail
                ?.replace(/^ \(lines (\d+)–(\d+)\)$/u, " #L$1–$2")
                .replace(/^ \(page (\d+)\)$/u, " #P$1") ?? "";
            return codeLabel(
              "⟦" +
                (attached ? "$ " : "@ ") +
                [...name].slice(0, 120).join("") +
                suffix +
                "⟧",
            );
          } catch {
            return whole;
          }
        },
      );
    })
    .join("\n");
  if (!hasAttachment || fence) return rendered;
  const footer = rendered.lastIndexOf(COPIES_HEADING);
  if (footer === -1) return rendered;
  const paths = rendered.slice(footer + COPIES_HEADING.length).split("\n");
  return paths.length > 0 && paths.every((path) => COPY.test(path))
    ? rendered.slice(0, footer)
    : rendered;
}
