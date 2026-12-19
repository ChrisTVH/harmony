import { Type } from "typebox";

export const QUESTION_TOOL = "harmony_ask_question";
export const SECONDARY_QUESTION_TOOL = "ask_operator";
export const QUESTION_ACTION = "question";
export const QUESTION_RESOURCE = "operator";

// The secondary only gets one free-text question. The primary's form
// schema is deliberately not available on this route.
export const SecondaryQuestionParameters = Type.Object(
  {
    question: Type.String({ minLength: 1, maxLength: 400 }),
  },
  { additionalProperties: false },
);
