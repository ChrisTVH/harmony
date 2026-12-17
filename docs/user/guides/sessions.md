# Manage session retention

The [Harmony launcher](setup.md#use-harmony-by-default-on-linux) stores its
Pi journals in `~/.pi/harmony/sessions/`. Session retention is separate from
[Memory](memory.md) and [Project Knowledge](knowledge.md).

## Inspect or delete a session

Use `/session` in the interactive Harmony launcher to see the current
session metrics, then choose **Delete a session…** to select a saved
transcript in this project. The active transcript is marked **Current**.
The confirmation starts on **No**; choose **Yes** to permanently remove
the selected transcript. For the current transcript, Harmony opens a
fresh session first. If that switch is cancelled, no transcript is removed.

Harmony refuses deletion for linked sessions, reusable secondary records,
or a transcript that changed after review. Other Harmony windows must
be closed so the launcher can take the writer lock. If the command is
not routed by your editor, use `/harmony sessions manage`.
Use `/session stats` for Pi's native detailed metrics, or
`/session delete <ID>` to review an exact unarchived session directly.
Type `/session ` or `/session delete ` and press Tab to see actions or
suggested IDs from the current project. The exact ID is checked again before
confirmation; archived transcripts are not shown or eligible for deletion.

Use `/session archive <ID>` to archive an unarchived transcript without waiting
for retention. Archiving the current session opens a fresh session first.
Use `/session restore <ID>` to recover an archive from the current project
without overwriting an existing session. Both commands ask for confirmation.
The advanced restore picker below shows archive filenames if you need to
look up an ID.

## Review or restore transcripts

| Command | Effect |
| --- | --- |
| `/harmony sessions retention-preview` | Count inactive transcripts without changing them. |
| `/harmony sessions cleanup` | Review and confirm manual archival and deletion. |
| `/harmony sessions restore` | Select an eligible archive and review restoration. An archive filename can also be supplied. |

An expired JSONL journal is compressed to a temporary gzip file. Harmony
decompresses it to verify the original byte count and SHA-256 before
publishing the archive in `~/.pi/harmony/sessions/archived/` and removing the
original. Gzip is compression, not encryption. The deletion clock starts at
archival. The current and linked sessions are excluded from cleanup.

## Set the retention policy

By default, Harmony checks at interactive startup no more often than every 24
hours. It proposes archiving journals after 30 inactive days and deleting
archives after 30 more days. Automatic cleanup asks first and uses a Pi
notification after deletion. Updated launchers coordinate access so another
live instance can defer cleanup. This is not a background service.

Use the [session retention settings](../reference/preferences.md#session_retention)
to change either interval, disable automatic cleanup, or control its
confirmation and deletion notifications. Manual cleanup always confirms.
