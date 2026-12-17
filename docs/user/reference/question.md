# Questions in Pi

Enable `harmony_ask_question` with `HARMONY_ORCHESTRATION_ENABLED=1`.
Use it when work requires an operator decision. It is a Pi tool, not a JSONL
route, and its answers cannot authorize another tool.

## Parameters

Send the multipage form or the legacy fields, never both.

| Field | Type | Required | Default | Meaning |
| --- | --- | --- | --- | --- |
| `questions` | array<object> | for a multipage form | — | 1–6 questions, shown in order. |
| `question` | string | for legacy mode | — | Single question, at most 280 UTF-8 bytes after trimming. |
| `options` | array<string> | no, legacy only | no options | 2–5 distinct choices when supplied, at most 64 UTF-8 bytes each. Omit for free-form input. |

### Multipage question fields

| Field | Type | Required | Default | Meaning |
| --- | --- | --- | --- | --- |
| `id` | string | yes | — | Unique ID in the form; 1–32 ASCII characters, starts with a lowercase letter, then lowercase letters, digits, hyphens or underscores. |
| `header` | string | yes | — | Short heading, up to 64 UTF-8 bytes. |
| `question` | string | yes | — | Visible prompt, up to 280 UTF-8 bytes. |
| `options` | array<object> | if `multiple` is true | no options | 1–6 choices if included. Each has `id` (same syntax as the question ID, unique within the question), `label` (up to 80 bytes) and optional `description` (up to 160 bytes). Labels must be distinct ignoring case and Unicode canonical equivalents. |
| `multiple` | boolean | no | `false` | Allow choosing multiple supplied options. |

```json
{"questions":[{"id":"docs","header":"Documentation","question":"Which guide should be reviewed first?","options":[{"id":"setup","label":"Setup"},{"id":"protocol","label":"Protocol","description":"Check JSONL examples and errors."}]}]}
```

## Submission and cancellation

Choose an option or type an answer, move through the pages, then review all
answers and select **Send answers**. Drafts stay in the live form while
navigating. Escape in the editor returns to the current page; cancelling the
form sends no draft. A submitted multipage result contains `status:
"answered"` and `answers` with each `questionId`, `optionIds` and optional
`text`. Legacy mode returns `source` and `answer` after one selection or entry.
Typed answers are capped at 256 UTF-8 bytes per form question, or 4,096 UTF-8
bytes in legacy single-question mode.

[Local policy](permissions.md) can separately deny the dialogue or ask
whether it may be shown. Do not ask for credentials: submitted answers
can enter Pi history and the model context.
