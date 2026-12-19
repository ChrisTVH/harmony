import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { PATCH_STATUS_ENTRY } from "../../../src/codemode/effects/patch/patch-status.ts";
import roles from "../agents/roles-pi.ts";

const Intent = Type.Object({ state: Type.Literal("intent") });
const Applied = Type.Object({ state: Type.Literal("applied") });

export default function (pi: ExtensionAPI): void {
  const cut = process.env.HARMONY_PATCH_FIXTURE_CUT;
  roles({
    ...pi,
    appendEntry(kind, data) {
      if (kind === PATCH_STATUS_ENTRY && Value.Check(Applied, data)) {
        if (cut === "before-receipt") process.kill(process.pid, "SIGKILL");
        if (cut === "unverified-receipt")
          throw new Error("Synthetic receipt write failure.");
      }
      pi.appendEntry(kind, data);
      if (
        kind === PATCH_STATUS_ENTRY &&
        cut === "before-dispatch" &&
        Value.Check(Intent, data)
      ) {
        process.kill(process.pid, "SIGKILL");
      }
    },
  });
}
