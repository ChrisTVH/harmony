const TTL = 10 * 60_000;
const MAX_LEASES = 8;

interface HeldKey {
	bytes: Uint8Array;
	deadline: number;
	timer: ReturnType<typeof setTimeout>;
}

/** Private to one interactive Pi session; the keys have no public handles. */
export class ApiKeyLease {
	private readonly entries = new Map<string, HeldKey>();
	private generation = 0;

	fence(scope?: string): () => boolean {
		const generation = this.generation;
		const entry = scope === undefined ? undefined : this.current(scope);
		return () => generation === this.generation &&
			(scope === undefined || Boolean(entry && this.current(scope) === entry));
	}

	forget(scope?: string): boolean {
		if (scope !== undefined) return this.clear(scope);
		this.generation++;
		const hadKeys = this.entries.size > 0;
		for (const key of this.entries.keys()) this.clear(key);
		return hadKeys;
	}

	private clear(scope: string): boolean {
		const entry = this.entries.get(scope);
		if (!entry) return false;
		this.entries.delete(scope);
		clearTimeout(entry.timer);
		entry.bytes.fill(0);
		return true;
	}

	private current(scope: string): HeldKey | undefined {
		const entry = this.entries.get(scope);
		if (entry && performance.now() >= entry.deadline) {
			this.clear(scope);
			return;
		}
		return entry;
	}

	has(scope: string): boolean {
		return this.current(scope) !== undefined;
	}

	copy(scope: string): Uint8Array | undefined {
		return this.current(scope)?.bytes.slice();
	}

	remember(scope: string, key: Uint8Array): void {
		this.clear(scope);
		if (this.entries.size >= MAX_LEASES) {
			const oldest = this.entries.keys().next().value;
			if (oldest !== undefined) this.clear(oldest);
		}
		const timer = setTimeout(() => this.clear(scope), TTL);
		timer.unref();
		this.entries.set(scope, { bytes: key.slice(), deadline: performance.now() + TTL, timer });
	}
}
