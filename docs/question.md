# Questions in Pi

Enable the experimental orchestration tools for one Pi launch:

    HARMONY_ORCHESTRATION_ENABLED=1 pi

`harmony_ask_question` accepts one to six prompts in `questions`. Each
has a stable `id`, short `header`, `question`, optional described
choices with their own IDs, and optional `multiple: true`. Prompts without
choices can take a typed answer.

The operator can select choices or type an answer, move between pages
without losing their draft, and review all answers before selecting
**Send answers**. Selecting a choice or leaving the input editor does not
send the questionnaire. The result contains question IDs, selected option
IDs and any typed answer. Escape on a question page cancels the form; Escape
from text input returns to the current page. Cancellation sends no draft
answers, and headless mode cannot answer for the operator.

The legacy single-question arguments, `question` and `options`, remain
available for clients that expect a single choice or typed answer directly.

A questionnaire does not grant file, command, network or publishing
permission. A [local policy](permissions.md) can separately require
permission to present a questionnaire or disallow it. Avoid requesting
credentials: submitted answers can be saved to Pi history and sent to the
model provider.
