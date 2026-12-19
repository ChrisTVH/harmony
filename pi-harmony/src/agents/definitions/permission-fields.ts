import { Type, type Static } from "typebox";

export const PermissionProfile = Type.String({
  pattern: "^[a-z0-9_-]{1,48}(?![\\s\\S])",
});
const DelegatedAction = Type.Union([
  Type.Literal("delegate"),
  Type.Literal("delegate.propose"),
  Type.Literal("delegate.review"),
  Type.Literal("delegate.check"),
  Type.Literal("patch.syntax"),
  Type.Literal("read"),
  Type.Literal("view"),
  Type.Literal("discover"),
  Type.Literal("question"),
  Type.Literal("knowledge.read"),
  Type.Literal("knowledge.write"),
  Type.Literal("code.execute"),
  Type.Literal("mcp.resource.read"),
  Type.Literal("mcp.resource.list"),
  Type.Literal("skill"),
  Type.Literal("web.fetch"),
  Type.Literal("web.search"),
  Type.Literal("patch.apply"),
  Type.Literal("terminal.exec"),
  Type.Literal("terminal.observe"),
]);
export type DelegatedAction = Static<typeof DelegatedAction>;

export const Denials = Type.Array(
  Type.Object(
    {
      action: Type.Union([DelegatedAction, Type.Literal("*")]),
      resource: Type.String({
        minLength: 1,
        maxLength: 512,
        pattern: "^[^\\x00-\\x1f\\x7f-\\x9f]+(?![\\s\\S])",
      }),
    },
    { additionalProperties: false },
  ),
  { maxItems: 16 },
);
export type AgentDenials = Static<typeof Denials>;
