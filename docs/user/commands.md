# Commands

Type `/` in the editor to see what's available in your session. Commands are
things you run yourself; [tools](tools.md) are things an agent requests.

| To do this | Command | Provided by |
| --- | --- | --- |
| Choose a model, set effort, or change settings | `/model`, `/thinking`, `/settings` | Pi |
| Start or reopen a session | `/new`, `/resume` | Pi |
| Make room in a long conversation | `/compact` | Pi |
| Manage MCP servers | `/mcp` | Pi |
| Reload resources or quit | `/reload`, `/quit` | Pi |
| Browse Harmony actions | `/harmony`, then use the arrow keys and Enter | Harmony |
| Manage or inspect sessions | `/session`, `/session children` | Harmony |
| Undo the last turn and review recorded Patch changes | `/undo` | Harmony |
| View Pi session statistics | `/session stats` in Harmony; `/session` in plain Pi | Pi statistics |
| Set or manage a goal | `/goal` | Harmony |
| Browse skills | `/skills` | Harmony |

In the terminal, type `@` to insert a file reference or `$` to attach
file contents. Use
`$notes.md#L5-L8` for a line range, `$report.pdf#P2` for a PDF page, or
`Ctrl+V` to paste an image or collapse long clipboard text into a label.
Use your terminal’s paste shortcut (often `Ctrl+Shift+V`) to insert text directly.
Delete a label to remove it. Images need a model with image input, and
external text files and supported images need approval. The agent can
look up a prepared copy in private temporary storage during the session.
Attachment contents are not saved with the conversation.

[Pi's command reference](https://docs.pi.dev/latest/slash-commands)
