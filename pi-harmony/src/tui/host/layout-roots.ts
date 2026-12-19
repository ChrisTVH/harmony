import type { Component } from "@earendil-works/pi-tui";

// Harmony layers may wrap the same native root without hiding each other's
// identity. Never search an unrelated extension's component tree.
const contents = new WeakMap<Component, Component>();

export function registerLayoutLayer(
  wrapper: Component,
  child: Component,
): void {
  contents.set(wrapper, child);
}

export function nativeLayoutRoot(root: Component): Component {
  for (let depth = 0; depth < 8; depth++) {
    const child = contents.get(root);
    if (!child) break;
    root = child;
  }
  return root;
}

export function containsLayoutLayer(root: unknown, target: Component): boolean {
  for (let depth = 0; depth < 8 && root && typeof root === "object"; depth++) {
    if (root === target) return true;
    root = contents.get(root as Component);
  }
  return false;
}
