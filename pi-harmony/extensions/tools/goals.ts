import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerGoals } from "../../src/goals/operator.ts";

export default function (pi: ExtensionAPI): void {
  registerGoals(pi);
}
