import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { ScratchError } from "./errors.ts";
import { FILE_BYTES, type ScratchStore } from "./store.ts";

const Path = Type.String({ minLength: 1, maxLength: 240 });
export const ScratchParameters = Type.Object(
  {
    action: Type.Union([
      Type.Literal("list"),
      Type.Literal("read"),
      Type.Literal("write"),
      Type.Literal("remove"),
    ]),
    path: Type.Optional(Path),
    text: Type.Optional(Type.String({ maxLength: FILE_BYTES })),
  },
  { additionalProperties: false },
);
export type ScratchInput = Static<typeof ScratchParameters>;

export function isScratchInput(value: unknown): value is ScratchInput {
  return (
    Value.Check(ScratchParameters, value) &&
    (value.action === "list") === (value.path === undefined) &&
    (value.action === "write") === (value.text !== undefined)
  );
}

export async function useScratch(
  store: ScratchStore,
  input: unknown,
  assertCurrent: () => void,
): Promise<object> {
  assertCurrent();
  if (!isScratchInput(input)) throw new ScratchError("invalid");
  const { action, path, text } = input;
  let result;
  if (action === "list")
    result = { items: await store.list(), ...(await store.capacity()) };
  else if (path !== undefined && action === "read")
    result = {
      kind: "untrusted_scratch_text",
      path,
      text: await store.read(path),
    };
  else if (path !== undefined && action === "write" && text !== undefined) {
    await store.write(path, text, assertCurrent);
    result = { written: path, ...(await store.capacity()) };
  } else if (path !== undefined && action === "remove") {
    result = {
      removed: await store.remove(path, assertCurrent),
      ...(await store.capacity()),
    };
  } else throw new ScratchError("invalid");
  assertCurrent();
  return result;
}
