/** A bounded grid of three-cell continuation columns, then a branch joint. */
export function splitAsideBranch(
  value: string,
): { prefix: string; label: string; depth: number } | undefined {
  const match = /^((?:│ {2}| {3})*)([├└]─ )([\s\S]*)/u.exec(
    value.slice(0, 512),
  );
  if (!match) return;
  return {
    prefix: match[1]! + match[2]!,
    label: match[3]!,
    depth: match[1]!.length / 3,
  };
}
