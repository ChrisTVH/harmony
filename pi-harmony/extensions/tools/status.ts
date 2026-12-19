import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { request } from "../../src/transport/request.ts";

const Status = Type.Object(
  { ready: Type.Boolean(), protocol_version: Type.Literal(1) },
  { additionalProperties: false },
);

export default function (pi: ExtensionAPI): void {
  pi.registerTool({
    name: "harmony_status",
    label: "Harmony Status",
    description: "Check whether the local Harmony backend is responding.",
    parameters: Type.Object({}),
    async execute(_id, _params, signal, _onUpdate, ctx) {
      const result = await request("status", ctx.cwd, signal);
      if (!Value.Check(Status, result))
        throw new Error("Invalid Harmony status.");
      return {
        content: [{ type: "text", text: JSON.stringify(result) }],
        details: result,
      };
    },
  });
}
