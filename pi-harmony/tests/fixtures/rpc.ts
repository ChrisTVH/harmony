import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

const fields = {
  type: Type.String(),
  id: Type.Optional(Type.String()),
  success: Type.Optional(Type.Boolean()),
  error: Type.Optional(Type.String()),
  method: Type.Optional(Type.String()),
  options: Type.Optional(Type.Array(Type.String())),
  timeout: Type.Optional(Type.Unknown()),
  widgetKey: Type.Optional(Type.String()),
  widgetLines: Type.Optional(
    Type.Union([Type.Array(Type.String()), Type.Null()]),
  ),
};
const Event = Type.Object(fields);
const SessionEvent = Type.Object({
  ...fields,
  title: Type.Optional(Type.String()),
  message: Type.Optional(Type.String()),
  notifyType: Type.Optional(Type.String()),
  data: Type.Optional(
    Type.Object({
      sessionId: Type.Optional(Type.String()),
      sessionFile: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    }),
  ),
});
export type SessionRpcEvent = Static<typeof SessionEvent>;

function decode(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}

export function parseRpcEvent(line: string): Static<typeof Event> | undefined {
  const value = decode(line);
  return Value.Check(Event, value) ? value : undefined;
}

export function parseSessionRpcEvent(
  line: string,
): SessionRpcEvent | undefined {
  const value = decode(line);
  return Value.Check(SessionEvent, value) ? value : undefined;
}
