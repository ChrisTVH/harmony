/** A projected Knowledge result is only for a newly authorized provider request. */
export class KnowledgeOutbound<Context> {
  private readonly current = new WeakMap<
    object,
    (ctx: Context) => Promise<void>
  >();
  // Pi can replay the projected context after it drops out of this map.
  private readonly projected = new WeakSet<object>();

  begin(owner: object): void {
    this.current.delete(owner);
  }

  issue(owner: object, authorize: (ctx: Context) => Promise<void>): void {
    this.projected.add(owner);
    this.current.set(owner, authorize);
  }

  blocksWarming(owner: object): boolean {
    return this.projected.has(owner);
  }

  async allowsRequest(owner: object, ctx: Context): Promise<boolean> {
    const check = this.current.get(owner);
    if (!check) return true;
    try {
      await check(ctx);
      return this.current.get(owner) === check;
    } catch {
      return false;
    }
  }
}
