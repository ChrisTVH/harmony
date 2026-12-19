import type { Component } from "@earendil-works/pi-tui";

const zoneStart = "\x1b]133;A\x07";

/** Give native panels one cell of chrome without slicing their rendered text.
 * Forward mouse coordinates in the same reduced rectangle used for wrapping. */
export function withTranscriptRail(
  component: Component,
  rail: () => string,
): Component {
  const supported = (width: number) => width >= 12;
  return {
    render(width) {
      if (!supported(width)) return component.render(width);
      const rows = component.render(width - 1);
      const stripe = rail();
      return rows.map((row) => {
        // The terminal image protocol and the surrounding cursor movement must stay intact.
        if (
          !row.trim() ||
          row.includes("\x1b_G") ||
          row.includes("\x1b]1337;File=")
        )
          return row;
        return row.startsWith(zoneStart)
          ? zoneStart + stripe + row.slice(zoneStart.length)
          : stripe + row;
      });
    },
    handleMouse(event) {
      if (!supported(event.width)) return component.handleMouse?.(event);
      if (event.x < 1 || event.x >= event.width) return undefined;
      return component.handleMouse?.({
        ...event,
        x: event.x - 1,
        width: event.width - 1,
      });
    },
    invalidate: () => component.invalidate(),
  };
}
