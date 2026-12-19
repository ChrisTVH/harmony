// Shared conservative extraction for operator-authored Memory text.
export function instructionLines(prompt: string, omitted = " "): string[] {
  let fence: string | undefined;
  let quote = false;
  const instructions: string[] = [];
  for (const line of prompt.split(/\r?\n/u)) {
    const delimiter = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line);
    if (fence) {
      if (
        delimiter?.[1] &&
        delimiter[1][0] === fence[0] &&
        delimiter[1].length >= fence.length &&
        !delimiter[2]?.trim()
      )
        fence = undefined;
      continue;
    }
    if (!line.trim()) {
      quote = false;
      instructions.push("");
      continue;
    }
    if (/^ {0,3}>/u.test(line)) {
      quote = true;
      continue;
    }
    // A block quote can continue on an unmarked line until a blank line.
    if (delimiter?.[1]) {
      fence = delimiter[1];
      quote = false;
      continue;
    }
    if (quote || /^(?: {4}|\t)/u.test(line)) continue;
    instructions.push(line);
  }
  // Paired quotes may span lines, but apostrophes in words do not.
  return instructions
    .join("\n")
    .replace(
      /(?<![\p{L}\p{N}])'(?:[^']|'(?=[\p{L}\p{N}]))*'(?![\p{L}\p{N}])|‘[^’]*’|“[^”]*”|"[^"]*"|«[^»]*»|`+[^`]*`+/gu,
      omitted,
    )
    .split("\n");
}
