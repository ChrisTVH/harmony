import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { loadAgentDefinition } from "../definitions/store.ts";
import {
  requireSecondary,
  type SecondaryDefinition,
} from "../definitions/definition.ts";
import { checkPolicy } from "../../permissions/policy.ts";
import { secondaryAuthority } from "./authority.ts";
import type { Selection } from "./config.ts";

export interface SecondaryCatalogEntry {
  id: string;
  name: string;
  description: string;
}

interface SecondaryCatalog {
  entries: SecondaryCatalogEntry[];
  verify(): Promise<void>;
}

export async function secondaryCatalog(
  ctx: Pick<ExtensionContext, "cwd">,
  selection: Selection,
  home: string,
  signal: AbortSignal,
  assertCurrent: () => void,
  verifyGeneration: (definition: SecondaryDefinition) => () => void,
): Promise<SecondaryCatalog> {
  const candidates = selection.profiles;
  const entries: SecondaryCatalogEntry[] = [];
  const revalidate: Array<() => Promise<void>> = [];
  for (const { id, permission_profile } of candidates) {
    assertCurrent();
    if ((await checkPolicy(ctx, "delegate", [id], signal)) === "deny") continue;
    assertCurrent();
    let definition;
    let authority;
    let verifyRun;
    try {
      definition = requireSecondary(await loadAgentDefinition(id, home));
      authority = secondaryAuthority(ctx, definition, permission_profile, home);
      verifyRun = verifyGeneration(definition);
    } catch {
      // Missing, invalid, and unauthorized definitions are not advertised.
      continue;
    }
    if ((await authority.check("delegate", [id], signal)) !== "deny") {
      await authority.verify(signal);
      assertCurrent();
      entries.push({
        id,
        name: definition.name,
        description: definition.description,
      });
      revalidate.push(async () => {
        await authority.verify(signal);
        verifyRun();
      });
    }
  }
  assertCurrent();
  return {
    entries,
    async verify() {
      await Promise.all(revalidate.map((verify) => verify()));
    },
  };
}
