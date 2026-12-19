import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
  if (process.env.TITLE_FIXTURE_SETUP_ONLY === "1") {
    pi.on("before_agent_start", () => {});
    return;
  }
  pi.on("before_provider_request", ({ payload }) =>
    JSON.parse(
      JSON.stringify(payload).replaceAll("SYNTHETIC_MARKER", "FILTERED"),
    ),
  );
}
