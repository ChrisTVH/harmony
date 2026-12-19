import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Destination } from "../interaction/delivery.ts";

export interface DirectoryScope {
  project: string;
  project_identity: string;
  root_identity: string;
}

export function directoryKey(
  ctx: Pick<ExtensionContext, "sessionManager" | "cwd">,
  root: string,
  scope: DirectoryScope,
  rules: string | undefined,
  model: Destination,
): string {
  return JSON.stringify([
    ctx.sessionManager.getSessionId(),
    ctx.cwd,
    root,
    scope.root_identity,
    scope.project,
    scope.project_identity,
    rules,
    model,
  ]);
}

/** One launcher-selected directory per live primary. Never hydrated from disk. */
export class ExternalDirectoryConsent {
  private grant?: string;
  private generation = 0;

  public revision(): number {
    return this.generation;
  }

  /** Observing a different identity invalidates the old decision for good. */
  public has(key: string | undefined): boolean {
    if (this.grant !== undefined && this.grant !== key) this.clear();
    return key !== undefined && this.grant === key;
  }

  public remember(key: string, revision: number): void {
    if (revision === this.generation) this.grant = key;
  }

  public clear(): boolean {
    const existed = this.grant !== undefined;
    this.grant = undefined;
    this.generation++;
    return existed;
  }
}
