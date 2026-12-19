import { Type } from "typebox";
import { AgentId } from "../agents/definitions/definition.ts";

export const SKILL_TOOL = "harmony_skill";
export const SkillParameters = Type.Object(
  { id: AgentId },
  { additionalProperties: false },
);
