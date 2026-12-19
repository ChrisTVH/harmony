import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

type Manager = ExtensionContext["sessionManager"];

export function requireLinearBranch(manager: Manager, anchor: string): void {
  const branch = manager.getBranch();
  const index = branch.findIndex((entry) => entry.id === anchor);
  if (index < 0)
    throw new Error(
      "This secondary session belongs to another primary branch.",
    );
  const active = new Set(branch.slice(index).map((entry) => entry.id));
  if (
    manager
      .getEntries()
      .some(
        (entry) =>
          entry.parentId !== null &&
          active.has(entry.parentId) &&
          !active.has(entry.id),
      )
  ) {
    throw new Error(
      "This secondary session cannot continue across a branch fork.",
    );
  }
}
