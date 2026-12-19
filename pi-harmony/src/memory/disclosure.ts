// Scope-bound authorization for a prepared provider request. Replay history
// lives longer than the active grant because Pi may retain an old context.
export class MemoryDisclosure<Grant extends object> {
  private readonly outbound = new WeakMap<object, Grant>();
  private readonly used = new WeakSet<object>();

  begin(owner: object): void {
    this.outbound.delete(owner);
  }
  issue(owner: object, grant: Grant): void {
    this.outbound.set(owner, grant);
    this.used.add(owner);
  }
  pending(owner: object): boolean {
    return this.outbound.has(owner);
  }
  current(owner: object, grant: Grant | undefined): boolean {
    const issued = this.outbound.get(owner);
    return issued === undefined || issued === grant;
  }
  blockReplay(owner: object): boolean {
    return this.used.has(owner);
  }
}
