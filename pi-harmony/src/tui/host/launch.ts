/** Native Pi does not opt into Harmony's launcher presentation. */
export function hasHarmonyLauncherPresentation(): boolean {
  return (
    process.env.HARMONY_REQUIRE_READ_ROOT === "1" &&
    Boolean(process.env.HARMONY_PRIMARY_AGENT)
  );
}
