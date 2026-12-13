# Ask the operator in Pi

Enable the experimental orchestration tools for one Pi launch:

    HARMONY_ORCHESTRATION_ENABLED=1 pi

The `harmony_ask_question` tool takes one question and optionally two to five
choices. Pi offers a free-form answer and a way to cancel. A question with no
choices opens the input dialog directly.

An answer returns `status: "answered"`, the text, and whether it came from a
choice or typed input. Cancellation, an aborted request, and a blank typed
answer return `status: "cancelled"`. A noninteractive session cannot answer
on the operator's behalf.

This is a Pi adapter: the user interface owns the interaction, so no JSONL
backend operation is needed. The tool does not grant file, command, network,
or publishing permission. Those approvals stay in their own tools.
