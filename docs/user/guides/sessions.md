# Manage session retention

The [Harmony launcher](setup.md#use-harmony-by-default-on-linux) stores its
Pi journals in `~/.pi/harmony/sessions/`. Session retention is separate from
[Memory](memory.md) and [Project Knowledge](knowledge.md).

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
