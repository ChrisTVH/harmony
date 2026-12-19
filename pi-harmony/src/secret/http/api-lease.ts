import type { ApiPipe } from "./api-pipe.ts";

const MAX_LEASES = 8;

/** Holds only private native channel references, never credential bytes. */
export class ApiKeyLease {
  private readonly entries = new Map<
    string,
    { pipe: ApiPipe; approval?: string }
  >();
  private generation = 0;
  private approvalGeneration = 0;
  private authority: string | undefined;

  activeCount(): number {
    let count = 0;
    for (const entry of this.entries.values()) if (entry.pipe.isOpen()) count++;
    return count;
  }

  bindAuthority(authority: string): void {
    if (this.authority === authority) return;
    this.forget();
    this.authority = authority;
  }

  fence(scope?: string): () => boolean {
    const generation = this.generation;
    const entry = scope === undefined ? undefined : this.entries.get(scope);
    return () =>
      generation === this.generation &&
      (scope === undefined || this.entries.get(scope) === entry);
  }

  forget(scope?: string): boolean {
    if (scope !== undefined) return this.clear(scope);
    this.generation++;
    const hadKeys = this.entries.size > 0;
    for (const key of this.entries.keys()) this.clear(key);
    return hadKeys;
  }

  approvalFence(): () => boolean {
    const generation = this.approvalGeneration;
    return () => this.approvalGeneration === generation;
  }

  forgetApprovals(): boolean {
    this.approvalGeneration++;
    let any = false;
    for (const entry of this.entries.values()) {
      if (entry.approval !== undefined) {
        delete entry.approval;
        any = true;
      }
    }
    return any;
  }

  private clear(scope: string): boolean {
    const entry = this.entries.get(scope);
    if (!entry) return false;
    this.entries.delete(scope);
    entry.pipe.close();
    return true;
  }

  get(scope: string): ApiPipe | undefined {
    const entry = this.entries.get(scope);
    if (entry?.pipe.isOpen()) return entry.pipe;
    if (entry) this.clear(scope);
  }

  approved(scope: string, digest: string): boolean {
    return (
      this.get(scope) !== undefined &&
      this.entries.get(scope)?.approval === digest
    );
  }

  remember(scope: string, pipe: ApiPipe, approval?: string): boolean {
    if (!pipe.isOpen()) return false;
    this.clear(scope);
    if (this.entries.size >= MAX_LEASES) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.clear(oldest);
    }
    this.entries.set(scope, { pipe, approval });
    return true;
  }
}
