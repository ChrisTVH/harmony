import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI): void {
  pi.on("session_start", () => {
    const tools = pi
      .getAllTools()
      .map((tool) => tool.name)
      .filter((name) => name.startsWith("harmony_"));
    if (tools.length !== 1 || tools[0] !== "harmony_status") {
      console.error("Unexpected standalone tool loadout:", tools);
      process.exit(1);
    }
    console.log("standalone Harmony Status registered");
    process.exit(0);
  });
}
