import type { JSValueHandle } from "quickjs-wasi";

type Preview = string | number | boolean | null | Preview[];

export function lexicalPreview(value: JSValueHandle, maxBytes: number): string {
  let nodes = 32;
  let textLeft = maxBytes;

  function preview(handle: JSValueHandle, depth: number): Preview {
    if (--nodes < 0) return "[Preview limit]";
    if (handle.isUndefined) return depth === 0 ? "" : "[undefined]";
    if (handle.isNull) return null;
    if (handle.isBool) return handle.toBoolean();
    if (handle.isNumber) {
      const n = handle.toNumber();
      return Number.isFinite(n) ? n : String(n);
    }
    if (handle.isString || handle.isBigInt) {
      const raw = handle.isString
        ? handle.toString()
        : String(handle.toBigInt()) + "n";
      const text = raw.slice(0, textLeft);
      textLeft -= text.length;
      return text;
    }
    if (handle.isSymbol) return "[Symbol]";
    if (handle.isProxy) return "[Proxy]";
    if (handle.isFunction) return "[Function]";
    if (!handle.isArray) return "[Object]";
    if (depth >= 3) return "[Array]";
    const length = handle.getOwnPropertyDescriptor("length")?.value;
    if (!length) return "[Array]";
    using size = length;
    const items: Preview[] = [];
    const count = size.toNumber();
    for (let index = 0; index < count && nodes > 0 && textLeft > 0; index++) {
      const property = handle.getOwnPropertyDescriptor(String(index));
      if (property?.value) {
        using element = property.value;
        items.push(preview(element, depth + 1));
      } else {
        property?.get?.dispose();
        property?.set?.dispose();
        items.push(property ? "[Accessor]" : "[Empty]");
        nodes--;
      }
    }
    if (items.length < count) items.push("[Preview limit]");
    return items;
  }

  try {
    const result = preview(value, 0);
    const text = typeof result === "string" ? result : JSON.stringify(result);
    return new TextDecoder().decode(Buffer.from(text).subarray(0, maxBytes), {
      stream: true,
    });
  } catch {
    return "[No preview available]";
  }
}
