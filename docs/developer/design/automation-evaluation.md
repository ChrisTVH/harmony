# Automation: proposed scope and stop conditions

**Decision:** defer unattended execution. If a later pilot is wanted,
start with a single opt-in, bounded, read-only check and a result for the
operator. A goal or session plan never creates an automation.

| Model | Decision | Why |
| --- | --- | --- |
| Restore a goal when the operator opens Pi | Part of [manual goals](../../user/guides/persistent-goals.md) | Requires no scheduler, agent wake, or background authority. |
| A fixed, read-only scheduled check | Possible later pilot | A known input, bounded runtime and output, and explicit recipient and stop condition can be verified. |
| Resume an agent or run arbitrary work unattended | Out of scope | Session context is not an authorization, and side effects cannot safely be retried on an unknown outcome. |

## Pilot contract

Keep a separate disabled-by-default schedule record. Only the operator can
enable it and choose the registered check, exact resource scope, recipient,
time zone, schedule, expiry or maximum runs, and the condition for notifying
or stopping. It does not inherit Pi's model session, credentials, remembered
approvals, or secondary jobs. On each wake, revalidate the selected project,
profile and documented check permissions. An event or saved goal can provide
data, never instructions or new authority. A missing or revoked grant stops
the run before an effect.

Limit the first pilot to a local check with a typed bounded result. No
shell, Patch writes, publication, external delivery, or fresh network
access are authorized by enabling it. Keep reporting local to the approved
operator view until a delivery/consent mechanism is independently
designed. Treat a changed destination or a paused/closed linked goal as
a stop condition, not migration. Define the exact result that matters so
unchanged checks do not produce repeated alerts.

Use a durable occurrence ID (schedule ID plus due instant) as the unique
key for both the result and its operator-view row. Give each lease a
monotonic generation tied to the schedule revision. Before accepting a
result or publishing it, atomically verify the current lease generation,
schedule revision, and authorization. Expired, superseded, or revoked
leases cannot save or report a late result. Reopening the view reads the
committed row by its occurrence ID; it does not issue a second alert.
Skip missed occurrences instead of replaying a backlog. Mark ambiguous
outcomes for inspection rather than treating them as confirmed success. A bounded retry can be considered
only for a proven side-effect-free check, with an explicit attempt limit.
Enforce runtime and input/output limits and stop at expiry, maximum runs,
or revocation. No scheduler behavior is inferred from the existing Pi
branch-plan tests.

## Gates before enabling any pilot

1. In time-controlled fixtures, show duplicate wake, concurrent lease,
   restart, missed due time, time-zone changes, and stale-lease behavior.
2. Show revocation and cancellation before dispatch, and cancel/withhold
   delivery when authorization changes before reporting. Verify that
   invariant even when the same schedule is delivered twice.
3. Interrupt immediately after committing a result and before showing it.
   After restart, show one row by the same occurrence ID, not a new
   alert. Then expire or replace a lease while its old worker is running:
   a late result cannot overwrite or publish. Verify no reporting when
   there is no meaningful change and confirm the stop condition.
4. Verify that an offline host or an unknown outcome does not launch a
   replacement agent or silently retry a mutation.

## Offline evaluation

The [test-only pilot](../../../pi-package/tests/integration/automation/pilot.ts)
uses a temporary SQLite database, a supplied clock and the native bounded
JSON syntax check on synthetic text. It does not read project files.
Only the typed status, occurrence and lease metadata enter the database.
The first changed invalid result creates one local row; duplicate wakes
and unchanged results do not create another. SQLite is an evaluation
fixture, not a choice of backend for the storage crate.

The tests use separate database connections to check contention over an
occurrence, reopening after commit, and no retry for an unknown outcome.
They also check revocation before dispatch and before opening the operator
view, cancellation, stale leases, missed occurrences, and the run/expiry
limits. The fixture uses fixed UTC occurrences; changing the configured
time zone invalidates old approvals. It does not resolve civil schedules
or handle daylight-saving transitions.

Keep the production pilot disabled. This evaluation does not verify
real host wake, simultaneous workers in separate processes, crash
recovery under power loss, or binding grants to a real project and profile.
Those remain gates before an operator can opt in. No scheduler, real
recurring task, operator command, or external notification is created.
