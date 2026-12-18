# Concepts

These terms explain who can act, which conversation they belong to, and
where their data goes.

| Term | Meaning in Harmony |
| --- | --- |
| Primary | The agent handling the conversation or coordinating a branch. The user-facing primary reports to the operator. |
| Secondary | A specialist that handles a focused assignment under its own constraints. |
| Child session | A saved conversation linked to a parent. A new prompt can continue it without giving it the parent's conversation. |
| One-off task | An assignment that does not create a durable child conversation. |
| Normal mode | One primary coordinates its own secondaries. |
| Pyramidal mode | An explicit opt-in: a root coordinates child primaries, each within its own branch. |

## Authority

A **permission** answers whether a specific action on a specific target may
proceed. A **policy** supplies the rules behind that decision. An
**approval** is an operator decision about a reviewed request, not a way to
override a denial or widen what a child can do. Tool visibility is not
permission, and a parent's saved approval does not travel with a delegation.

Some operations also need a **delivery check**: even if the tool may read
the data, Harmony still checks that the intended model and conversation are
the ones authorized to receive it. See the [Read walkthrough](request-lifecycle.md).

## Local data

| Data | Scope |
| --- | --- |
| Conversation history | The parent or child session that produced it. Not a substitute for project records. |
| Knowledge | Project-local notes, tasks, and plans. A handoff can reference an exact record and revision. |
| Memory | Private, explicitly stated preferences. It is not passed to a child; sharing with the user-facing primary is consent-based. |
| Secret | Supported credential operations use a private channel. Credentials do not belong in a prompt, transcript, Memory, or Knowledge. |

See [Session lifecycle](session-lifecycle.md) for persistence and recovery.
