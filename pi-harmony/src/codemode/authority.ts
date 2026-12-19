import { AsyncLocalStorage } from "node:async_hooks";
import { Type } from "typebox";
import { Value } from "typebox/value";

interface Scope {
  owner: object;
  parent: string;
}
const scope = new AsyncLocalStorage<Scope>();
const Settings = Type.Object({
  saved: Type.Optional(Type.Array(Type.Unknown())),
});

export function withScriptScope<T>(
  owner: object,
  parent: string,
  run: () => T,
): T {
  return scope.run({ owner, parent }, run);
}

export function isScriptChild(
  owner: object,
  parent: string | undefined,
): boolean {
  const current = scope.getStore();
  return (
    current !== undefined &&
    current.owner === owner &&
    current.parent === parent
  );
}

export function rulesWithoutSavedGrants(value: string | undefined): string {
  const parsed: unknown = value === undefined ? undefined : JSON.parse(value);
  if (!Value.Check(Settings, parsed))
    throw new Error("Code Mode requires a valid Harmony permission profile.");
  return JSON.stringify({ ...parsed, saved: [] });
}

export function backendRules(value: string | undefined): string | undefined {
  return scope.getStore() ? rulesWithoutSavedGrants(value) : value;
}
