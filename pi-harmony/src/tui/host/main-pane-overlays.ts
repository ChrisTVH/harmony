import type { TuiAltScreen } from "@earendil-works/pi-tui";
import { replaceMethod } from "./presentation-binding.ts";

/** Let Pi keep its overlay focus and hit-testing, but reserve the sidebar when
 * resolving horizontally centered overlays. Explicit placement stays native. */
export function bindMainPaneOverlays(
  host: TuiAltScreen,
  rightInset: (surface: TuiAltScreen) => number,
): (() => void) | undefined {
  const show = host.showOverlay;
  return replaceMethod(
    host,
    "showOverlay",
    function (this: TuiAltScreen, component, options) {
      const anchor = options?.anchor ?? "center";
      if (
        options?.col !== undefined ||
        !["center", "top-center", "bottom-center"].includes(anchor)
      ) {
        return show.call(this, component, options);
      }
      const insetForLayout = () => rightInset(this);
      // Pi retains the options object and reads its margins on each layout.
      // Do not mutate the caller's options or cache the opening width.
      return show.call(this, component, {
        ...options,
        get margin() {
          const margin = options?.margin;
          const inset = insetForLayout();
          if (!inset) return margin;
          const edges =
            typeof margin === "number"
              ? { top: margin, bottom: margin, left: margin, right: margin }
              : margin;
          return { ...edges, right: Math.max(0, edges?.right ?? 0) + inset };
        },
      });
    },
  );
}
