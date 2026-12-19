type ReviewAuthority = (signal: AbortSignal) => Promise<boolean>;

interface PendingReview {
  body: string;
  signal: AbortSignal;
  authorize: ReviewAuthority;
  decide(approved: boolean): void;
  visible: boolean;
}

export class ChildReviews {
  private readonly requests = new Map<string, PendingReview>();

  public request(
    id: string,
    body: string,
    signal: AbortSignal,
    authorize: ReviewAuthority,
  ): Promise<boolean> {
    if (signal.aborted || this.requests.has(id)) return Promise.resolve(false);
    const response = Promise.withResolvers<boolean>();
    const stop = (): void => response.resolve(false);
    const pending: PendingReview = {
      body,
      signal,
      authorize,
      decide: response.resolve,
      visible: false,
    };
    this.requests.set(id, pending);
    signal.addEventListener("abort", stop, { once: true });
    return response.promise.finally(() => {
      signal.removeEventListener("abort", stop);
      if (this.requests.get(id) === pending) this.requests.delete(id);
    });
  }

  public async show(
    id: string,
    review: (body: string, signal: AbortSignal) => Promise<boolean>,
  ): Promise<boolean> {
    const pending = this.requests.get(id);
    if (!pending || pending.visible || pending.signal.aborted) return false;
    pending.visible = true;
    const current = async (): Promise<boolean> =>
      this.requests.get(id) === pending &&
      !pending.signal.aborted &&
      (await pending.authorize(pending.signal)) &&
      this.requests.get(id) === pending &&
      !pending.signal.aborted;
    try {
      pending.decide(
        (await current()) &&
          (await review(pending.body, pending.signal)) &&
          (await current()),
      );
    } catch {
      pending.decide(false);
    }
    return true;
  }
}
