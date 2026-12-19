import { Database } from "bun:sqlite";

export type CheckStatus = "valid" | "invalid";
export interface Lease {
  due: number;
  revision: number;
  generation: number;
  deadline: number;
}
interface Policy {
  revision: number;
  enabled: number;
  allowed: number;
  zone: string;
  expires: number;
  maximum: number;
}
interface Occurrence extends Lease {
  status: CheckStatus | null;
  notify: number;
}

const HOUR = 3_600_000;
const WINDOW = 60_000;
const LEASE = 10_000;

// One schedule and one typed result, only for the offline evaluation.
export class PilotStore {
  private readonly db: Database;

  constructor(path: string) {
    this.db = new Database(path, { strict: true });
    this.db.exec(`
			PRAGMA journal_mode = WAL;
			PRAGMA synchronous = FULL;
			PRAGMA busy_timeout = 5000;
			CREATE TABLE IF NOT EXISTS policy (
				id INTEGER PRIMARY KEY CHECK (id = 1), revision INTEGER NOT NULL,
				enabled INTEGER NOT NULL, allowed INTEGER NOT NULL, zone TEXT NOT NULL,
				expires INTEGER NOT NULL, maximum INTEGER NOT NULL
			);
			CREATE TABLE IF NOT EXISTS occurrence (
				due INTEGER PRIMARY KEY, revision INTEGER NOT NULL,
				generation INTEGER NOT NULL, deadline INTEGER NOT NULL,
				status TEXT CHECK (status IN ('valid', 'invalid')), notify INTEGER NOT NULL DEFAULT 0
			);
		`);
  }

  close(): void {
    this.db.close();
  }

  configure(expires: number, maximum: number, zone: string): void {
    new Intl.DateTimeFormat("en", { timeZone: zone }).format(0);
    this.db.run(
      `
			INSERT INTO policy VALUES (1, 1, 0, 0, ?, ?, ?)
			ON CONFLICT (id) DO UPDATE SET revision = revision + 1,
			  enabled = 0, allowed = 0, zone = excluded.zone, expires = excluded.expires, maximum = excluded.maximum
		`,
      [zone, expires, maximum],
    );
  }

  approve(): void {
    this.db.run(
      "UPDATE policy SET revision = revision + 1, enabled = 1, allowed = 1",
    );
  }
  revoke(): void {
    this.db.run("UPDATE policy SET revision = revision + 1, allowed = 0");
  }
  cancel(): void {
    this.db.run("UPDATE policy SET revision = revision + 1, enabled = 0");
  }

  private policy(): Policy | null {
    return this.db
      .query<Policy, []>(
        "SELECT revision, enabled, allowed, zone, expires, maximum FROM policy",
      )
      .get();
  }

  private occurrence(due: number): Occurrence | null {
    return this.db
      .query<Occurrence, [number]>("SELECT * FROM occurrence WHERE due = ?")
      .get(due);
  }

  private authorizes(policy: Policy | null, now: number): policy is Policy {
    return (
      policy !== null &&
      policy.enabled === 1 &&
      policy.allowed === 1 &&
      now < policy.expires
    );
  }

  claim(now: number, due: number, online = true): Lease | undefined {
    return this.db
      .transaction(() => {
        const p = this.policy();
        if (
          !online ||
          !this.authorizes(p, now) ||
          due % HOUR !== 0 ||
          now < due ||
          now >= due + WINDOW
        )
          return;
        const previous = this.occurrence(due);
        // Uncommitted attempts count against the run budget; no automatic retries.
        if (previous) return;
        const used =
          this.db
            .query<{ total: number }, []>(
              "SELECT count(*) AS total FROM occurrence",
            )
            .get()?.total ?? 0;
        if (used >= p.maximum) return;
        const lease = {
          due,
          revision: p.revision,
          generation: used + 1,
          deadline: Math.min(now + LEASE, p.expires),
        };
        this.db.run(
          "INSERT INTO occurrence (due, revision, generation, deadline) VALUES (?, ?, ?, ?)",
          [lease.due, lease.revision, lease.generation, lease.deadline],
        );
        return lease;
      })
      .immediate();
  }

  private current(lease: Lease, now: number): boolean {
    const p = this.policy();
    const row = this.occurrence(lease.due);
    return (
      this.authorizes(p, now) &&
      row !== null &&
      row.status === null &&
      row.revision === p.revision &&
      row.revision === lease.revision &&
      row.generation === lease.generation &&
      now < row.deadline
    );
  }

  canDispatch(lease: Lease, now: number): boolean {
    return this.db.transaction(() => this.current(lease, now))();
  }

  // Only a changed invalid result is surfaced, in the same durable transaction.
  complete(lease: Lease, now: number, status: CheckStatus): boolean {
    return this.db
      .transaction(() => {
        if (!this.current(lease, now)) return false;
        const prior = this.db
          .query<{ status: CheckStatus }, [number, number]>(
            `
				SELECT status FROM occurrence WHERE due < ? AND revision = ? AND status IS NOT NULL ORDER BY due DESC LIMIT 1
			`,
          )
          .get(lease.due, lease.revision);
        this.db.run(
          "UPDATE occurrence SET status = ?, notify = ? WHERE due = ?",
          [
            status,
            Number(status === "invalid" && prior?.status !== status),
            lease.due,
          ],
        );
        return true;
      })
      .immediate();
  }

  operatorRows(now: number): Array<{ due: number; status: CheckStatus }> {
    return this.db.transaction(() => {
      const p = this.policy();
      if (!this.authorizes(p, now)) return [];
      return this.db
        .query<{ due: number; status: CheckStatus }, [number]>(
          `
				SELECT due, status FROM occurrence WHERE revision = ? AND notify = 1 ORDER BY due
			`,
        )
        .all(p.revision);
    })();
  }
}
