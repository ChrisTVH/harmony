import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

const Event = Type.Object({
	type: Type.String(),
	id: Type.Optional(Type.String()),
	success: Type.Optional(Type.Boolean()),
	error: Type.Optional(Type.String()),
	method: Type.Optional(Type.String()),
	options: Type.Optional(Type.Array(Type.String())),
	timeout: Type.Optional(Type.Unknown()),
	widgetKey: Type.Optional(Type.String()),
	widgetLines: Type.Optional(Type.Union([Type.Array(Type.String()), Type.Null()])),
});

export function parseRpcEvent(line: string): Static<typeof Event> | undefined {
	let value: unknown;
	try { value = JSON.parse(line); } catch { return undefined; }
	return Value.Check(Event, value) ? value : undefined;
}
