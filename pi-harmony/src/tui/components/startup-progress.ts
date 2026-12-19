import { centerWelcomeLine } from "./welcome.ts";

const segment = 3;

/** A moving segment, not a prediction of how long initialization will take. */
export function startupProgressLine(
  columns: number,
  frame: number,
  label = "Iniciando Harmony…",
): string {
  if (columns < 1) return "";
  const width = Math.min(18, columns - label.length - 3);
  if (width < 5) return centerWelcomeLine(label, columns);
  const span = width - segment;
  const step = frame % (2 * span);
  const start = step <= span ? step : 2 * span - step;
  const bar =
    "░".repeat(start) + "━".repeat(segment) + "░".repeat(span - start);
  return centerWelcomeLine(label + "  " + bar, columns);
}
