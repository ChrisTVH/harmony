import type { ApiPipe } from "./api-pipe.ts";

const MAX_LEASES = 8;

/** Holds only private native channel references, never credential bytes. */
export class ApiKeyLease {
	private readonly entries = new Map<string, ApiPipe>();
	private generation = 0;
	private authority: string | undefined;

	bindAuthority(authority: string): void {
		if (this.authority === authority) return;
		this.forget();
		this.authority = authority;
	}

	fence(scope?: string): () => boolean {
		const generation = this.generation;
		const entry = scope === undefined ? undefined : this.entries.get(scope);
		return () => generation === this.generation && (scope === undefined || this.entries.get(scope) === entry);
	}

	forget(scope?: string): boolean {
		if (scope !== undefined) return this.clear(scope);
		this.generation++;
		const hadKeys = this.entries.size > 0;
		for (const key of this.entries.keys()) this.clear(key);
		return hadKeys;
	}

	private clear(scope: string): boolean {
		const pipe = this.entries.get(scope);
		if (!pipe) return false;
		this.entries.delete(scope);
		pipe.close();
		return true;
	}

	get(scope: string): ApiPipe | undefined {
		const pipe = this.entries.get(scope);
		if (pipe?.isOpen()) return pipe;
		if (pipe) this.clear(scope);
	}

	remember(scope: string, pipe: ApiPipe): boolean {
		if (!pipe.isOpen()) return false;
		this.clear(scope);
		if (this.entries.size >= MAX_LEASES) {
			const oldest = this.entries.keys().next().value;
			if (oldest !== undefined) this.clear(oldest);
		}
		this.entries.set(scope, pipe);
		return true;
	}
}
