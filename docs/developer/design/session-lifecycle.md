# Session lifecycle: saved secondary

A child session is a conversation with an authenticated parent link. It is
not a copy of the parent transcript or a stored one-off task report.

~~~text
Saved parent → reviewed direct prompt → child round
                                            ├─ complete → save allowed history
                                            └─ interrupt → review before recovery
Saved parent + child ID + new prompt → next reviewed round
~~~

| Stage | What happens | Code |
| --- | --- | --- |
| Open | A saved parent starts a direct child. The child binds to that parent and pins its provider, model, and thinking level. | [Prepare child](../../../pi-harmony/src/sessions/children/prepare.ts) |
| Record | A checkpoint identifies the round. The child journal stores the history allowed for reuse; protected evidence is not replayed as chat history. | [Rounds](../../../pi-harmony/src/sessions/children/rounds.ts), [journal](../../../pi-harmony/src/sessions/children/journal.ts) |
| Continue | A fresh prompt goes to the same child under current permissions. The parent link and journal must agree; a changed parent model does not change the child's pin. | [Prepare child](../../../pi-harmony/src/sessions/children/prepare.ts) |
| Cancel or recover | Stop the active work. An interrupted round is reviewed before recovery; reopening is not permission to repeat a prior action. | [Recovery](../../../pi-harmony/src/sessions/children/recovery.ts), [delegation](../../../pi-harmony/src/agents/delegation) |
| Archive or restore | Family retention verifies the parent and descendants together. Restore does not overwrite existing sessions or open the conversation. | [Family retention](../../../pi-harmony/src/sessions/families/retention.ts) |

The child does not inherit the parent's saved approvals, Memory, or Secret.
For a regression test, reopen the same child with a new request and verify
both the allowed history and the absence of previously reviewed protected
content. [See the Pi integration test](../../../pi-harmony/tests/integration/secondary/sessions-wire.ts).
