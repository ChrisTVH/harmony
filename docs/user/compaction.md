# Compaction

A model can only read a limited amount at once. Pi makes room by summarizing
older messages while keeping recent messages as they are. Compaction does not
delete old transcript entries, redact sensitive data, or turn the summary into
Harmony Memory. Pi normally asks a model to create the summary. Harmony can
block compaction if it would resend protected content or cannot verify the
recipient. If it is blocked, start a new session rather than copying the
restricted output into a prompt.

Pi compacts automatically when it is running low on room. To compact now, run
`/compact`. You can ask it to preserve specific details:

```text
/compact Keep the agreed requirements and the tests that still fail.
```

A summary can miss details. Keep lasting decisions in project files or
[Project Knowledge](tools.md#project-knowledge).
[Pi's compaction reference](https://docs.pi.dev/latest/compaction)
