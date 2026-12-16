# Use local Memory in Pi

Harmony's Memory pilot stores a small set of preferences you state
explicitly. They live in the operator's private SQLite database at
`~/.pi/harmony/storage/state.sqlite3`, outside the workspace. Memory
is separate from the project Knowledge domain and the Secret broker.

## Save, inspect, and remove

```text
/harmony memory set language=es
/harmony memory set writing-examples=one
/harmony memory show
/harmony memory forget writing-examples
```

Press Tab after `set` to see supported values. Review the exact change in
Pi before saving or removing it. A change replaces the previous value
rather than appending another statement. If another session has changed the
same preference, inspect it again before retrying.

| Preference | Supported values | Where it appears |
| --- | --- | --- |
| `language` | `en`, `es`, `de`, `fr`, `it`, `ja`, `pt` | Profile |
| `detail` | `brief`, `balanced`, `detailed` | Preferences |
| `writing-format` | `prose`, `bullets` | Writing topic |
| `writing-examples` | `none`, `one`, `several` | Writing topic |
| `coding-explanation` | `summary`, `step-by-step` | Coding topic |
| `test-scope` | `targeted-tests`, `full-suite` | Workflow topic |
| `review-order` | `blocking-first`, `file-by-file` | Workflow topic |
| `reference-order` | `local-first`, `official-first` | Workflow topic |

Memory does not accept free text, biographical details, transcript imports,
or model-generated entries. The model cannot write or delete preferences.
Every write uses an exact value from the built-in catalogue. A request to
remember something cannot override that restriction. Memory never stores
identification or bank-account numbers, immigration status, caste, abuse
history, suicide, self-harm or eating-disorder details, criminal records,
whether you are a minor, or the model's psychological inferences about you.
These limits govern Memory; they do not change Pi's normal chat history or
the selected provider's handling of ordinary conversation messages.

Health, religion, sexual orientation, ethnic origin, political beliefs,
disability, and financial details (such as income, debts, and balances)
can be relevant to the current request but are not Memory entries. If
you explicitly ask to remember a recognized category, Pi shows one local
notice without repeating the details. Any supported preferences in the
same request still go through their normal review. Unrecognized requests
remain excluded by the same closed catalogue.
The primary does not bring up sensitive or difficult details from past
conversations or Memory unless you bring up that same topic first. This
rule does not make sensitive details eligible for storage.

If a known field fails its integrity check, run `/harmony memory forget <field>`.
Pi asks before removing that invalid record and never displays its contents.
Records use the `[stated]` label and record whether they came from a
Pi command or a Pi conversation. Pi displays the last change day in UTC,
not a time of day.

## Ask Pi to remember a preference in conversation

In a verified Harmony primary session, put an explicit request on its own
line, such as:

```text
Remember: writing-format=bullets
Recuerda que prefiero respuestas breves.
Recuerda que prefiero pruebas dirigidas.
Remember that I prefer blocking findings first.
```

After a successful answer, Pi offers a local review of the recognized
preferences. It skips unsupported requests, quoted or fenced examples,
conflicting values, and unchanged preferences. Approving the review saves
only the listed values, as one batch. Confirm only your own preferences,
not a quote, suggestion, tool result, or text copied from another person.
Declining stores nothing, and a concurrent edit causes the whole batch to
fail. Switching model, branch, or session invalidates an unfinished review. An aborted turn does not
offer a review. Use one complete declaration per line. A temporary or
conditional statement is not a durable preference. Workflow preferences
guide where to start; they do not skip required tests, suppress findings,
or override permissions.

The request is still an ordinary turn sent to the selected provider.
Memory stores neither the original message nor the assistant reply. Use
`/harmony memory set` if you want an operator-only command rather than
a model request.

## Review a mixed draft without calling a model

Run `/harmony memory draft` in an idle Pi session. Paste up to 16 KiB of
your own statements. In addition to explicit remember requests, this editor
accepts complete first-person statements such as `I prefer targeted tests.`
on separate lines. The draft is parsed in memory. Pi shows only the
supported changes, collapses duplicates, and leaves conflicting fields out.
Approve the exact list to save it atomically, or cancel to save nothing.

Harmony does not send the draft to a model, pass it to an external editor,
or persist it in Memory or the Pi journal. The admitted fields record
`pi-draft` as their source. Approve only your own stated preferences, not
claims copied from another person, model output, or a tool result. On a trusted RPC
client, its own retention settings are separate from Harmony's.

## Open or compact a topic

```text
/harmony memory topic writing
/harmony memory topic prose
/harmony memory topic workflow
/harmony memory compact
```

A topic is a bounded document of current statements. Its metadata records
its logical path, catalogue name, description, known aliases, sources,
last update day in UTC, and exact size in bytes of the serialized entries.
Names and descriptions are generated from the closed catalogue rather than
free text. Sources come from the entries themselves. Creation times, exact
times of day, and verification seals are not shown. That update day changes when a statement is removed, even if the
remaining statements are older. Each statement keeps its own date, source,
and revision. The document body
is limited to 768 UTF-8 bytes. Updating a field replaces the old value, so
repeated statements and superseded values do not lengthen a document.

The model receives the separate topic index, not every topic body. A local
English/Spanish filter opens eligibility only for indexed topics relevant to
the current operator's own instructions, excluding Markdown quotes and
code blocks. The model must then request a matching topic
by name. For unrelated requests, Pi does not read any topic body. Edits update the topic index in the same SQLite transaction.
`compact` rebuilds missing or outdated index records and removes obsolete
empty markers without rewriting facts or calling a model. Repeating it on a current index leaves revisions
unchanged. Older, unindexed documents remain readable with the local
`topic` command. They do not appear in the model index until an edit or
compaction builds their index; an index lookup never reads their bodies.

An invalid record or index is excluded from the shared snapshot without
hiding the other verified documents. Pi warns locally without displaying
the invalid contents. An older compatible backend can omit the logical
path; Pi derives it from the validated topic identifier.

## Enable context for one primary session

Run `/harmony memory enable` in a verified Harmony primary session and
review the named model recipient. This shares the Profile, Preferences,
and a small index with that model. The index shows the name, summary, and
UTC update day of each populated topic, not its values. The read-only
`harmony_memory` tool can load a relevant topic by name.

Start a message with `Sin Memory:` or `Without Memory:` to skip automatic
Memory reads and capture for that turn. This does not change the session's
grant or remove text that is already part of the conversation. Memory
returns to its prior setting on the next turn.

`/harmony memory disable` stops new disclosure without deleting anything.
If a request already has Memory prepared, Pi cancels that turn rather than
sending the old context. Pi does not warm its provider cache by replaying
requests that contained Memory. Changing model or branch, closing, or
reopening the session requires
enabling it again. Only the primary that interacts directly with the operator
can receive Memory. In pyramid mode that is the root orchestrator: child
primaries and their secondaries never inherit Memory or its tool. Ordinary
secondaries and Code Mode do not receive it either. The Memory context and topic
contents are not copied into the Pi journal by the extension. A recipient
that has already seen a preference may repeat it, and disabling Memory
does not retract earlier model requests or replies.

This is a structured pilot. It does not infer preferences from conversation,
store arbitrary free-text documents, or summarize such text. Do not paste a
credential or sensitive detail into a Memory command. Local Memory is not
a sandbox against code that you allow to run unrestricted as your Linux user.

## Search saved preferences

Run `/harmony memory search` and enter a few words. The query and results
stay local. Accents are optional (`redacción` and `redaccion` match the
same term); use a prefix of at least three letters or digits followed by
`*` to match the start of a word. All terms must match. Search needs a
local SQLite build with FTS5 support. If an entry cannot be verified,
search omits it and marks the results incomplete.

An enabled primary model can search only the Memory topics already
eligible for the current request, and receives bounded excerpts rather
than whole documents. Search never expands its consent, bypasses the
one-turn opt-out or gives a secondary access. Memory builds the small
search index in RAM from verified current preferences; it does not
persist it or index the conversation, credentials or tool output.

## Try a local project preference

On Linux, launch Harmony with `HARMONY_MEMORY_PROJECT_PROBE=1 pi` from a
project. This opt-in pilot supports `test-scope`, `review-order`, and `reference-order`:

```text
/harmony memory project-show
/harmony memory project-set test-scope=full-suite
/harmony memory project-forget
```

Use `targeted-tests` or `full-suite` for `test-scope`, and
`blocking-first` or `file-by-file` for `review-order`, and `local-first`
or `official-first` for `reference-order`. For example,
`/harmony memory project-set review-order=blocking-first`. Pass
`review-order` or `reference-order` to `project-show` or `project-forget` to select it;
without a field those commands select `test-scope`. Pi shows the exact project and
value before saving or removing an override. A concurrent edit or
unverified project stops the operation. Without a project override,
`project-show` shows the global preference, if one is set. Forgetting
the override does not change that global value.

Use `/harmony memory project-summary` to inspect all saved project
overrides together. The summary is generated on demand from verified
entries, excludes global defaults and stays in the operator UI. It is not
saved as a document and does not grant model access.

Saving only changes the local value. To share the exact saved revision
with the current primary, use `/harmony memory project-enable` for
`test-scope`, or append `review-order` or `reference-order` to share that field separately.
Review the project, model and value each time. Global Memory consent does
not grant this. Each value is sent only when the current instructions
discuss its subject (tests, code review, or sources and documentation), not when it appears only in a
Markdown quote or code block. It overrides only the corresponding
global field. Other
workflow preferences can still be opened directly; workflow search
snippets are withheld in scoped turns so they cannot expose the displaced
value.

Use `/harmony memory project-disable` to stop sharing project preferences without touching
global consent. `/harmony memory disable` stops both, and `Sin Memory:`
skips both for one turn. Changing a saved value, project, branch or model,
or reopening the session, requires a fresh approval. A detected loss of
project verification also revokes consent, even if verification later
recovers. Pi does not persist
the injected context or replay it to warm a provider cache; a model can
still repeat something it already saw in an ordinary reply.

The private `project-memory.sqlite3` file
lives next to `state.sqlite3` in `~/.pi/harmony/storage/`, outside the
repo, and is not part of project Knowledge. Normal launches leave these
commands disabled.
