import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  readMaskedInput,
  type MaskedInput,
} from "../tui/components/masked-input.ts";
import { SAMPLE } from "./contract.ts";

export function enterSecret(
  ctx: Pick<ExtensionContext, "ui">,
  signal: AbortSignal,
  dialog: Omit<MaskedInput, "section">,
): Promise<Uint8Array | undefined> {
  return readMaskedInput(ctx, signal, { ...dialog, section: "Secret" });
}

export function enterProbe(
  ctx: Pick<ExtensionContext, "ui">,
  signal: AbortSignal,
): Promise<Uint8Array | undefined> {
  return enterSecret(ctx, signal, {
    title: "Harmony Secret: local probe",
    lines: ["Offline test · No credentials"],
    placeholder: "Paste the public fixture",
    limit: SAMPLE.length,
    submitLabel: "Run check",
  });
}
