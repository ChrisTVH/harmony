import type { Container } from "@earendil-works/pi-tui";

type Chat = Pick<Container, "render" | "handleMouse">;
type Release = () => void;

/** Wrap writable host methods only. Do not invoke setters or overwrite a
 * subsequent extension's replacement, and restore inherited methods as such. */
export function replaceMethod<T extends object, K extends keyof T>(
  host: T,
  key: K,
  method: T[K],
): Release | undefined {
  try {
    const own = Object.getOwnPropertyDescriptor(host, key);
    let descriptor = own;
    for (
      let base = Object.getPrototypeOf(host);
      !descriptor && base;
      base = Object.getPrototypeOf(base)
    ) {
      descriptor = Object.getOwnPropertyDescriptor(base, key);
    }
    if (!descriptor?.writable || typeof descriptor.value !== "function") return;
    if (
      !Reflect.defineProperty(
        host,
        key,
        own
          ? { ...own, value: method }
          : { configurable: true, writable: true, value: method },
      )
    )
      return;
    return () => {
      if (Object.getOwnPropertyDescriptor(host, key)?.value !== method) return;
      if (own) Reflect.defineProperty(host, key, own);
      else Reflect.deleteProperty(host, key);
    };
  } catch {
    // Pi may expose a read-only host. Leave its native presentation intact.
    return;
  }
}

/** Never project rows without the corresponding mouse coordinate mapping. */
export function bindTranscript(
  chat: Chat,
  render: Chat["render"],
  mouse: Chat["handleMouse"],
): Release | undefined {
  const restoreRender = replaceMethod(chat, "render", render);
  if (!restoreRender) return;
  const restoreMouse = replaceMethod(chat, "handleMouse", mouse);
  if (!restoreMouse) {
    restoreRender();
    return;
  }
  return () => {
    restoreMouse();
    restoreRender();
  };
}
