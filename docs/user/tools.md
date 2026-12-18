# Tools

Tell Harmony what you want, where it should happen, and whether the agent may
make changes. You do not need to remember tool names.

| Goal | Tools |
| --- | --- |
| Find or inspect files | List, Find, Grep, Read, and View. |
| Change a file | Patch can preview a change before applying it. |
| Run a project check | Terminal can run a command when allowed. Status reports on Harmony. |
| Work with temporary files | Scratch keeps them separate from project files. |
| Track project work | Notepad, Todo, and Plan form Project Knowledge. |
| Research a public topic | [Web Search and Web Fetch](web-search.md). |
| Ask for input or divide work | Questions, [Skills](skills.md), and [delegation](agents.md). |

Try: “Find where we document the test command. Tell me the file and line
without editing anything.” If a tool is missing, check which agent is active
and whether the feature is enabled. A listed tool can still be blocked for a
particular file or operation.

## Project Knowledge

Notepad saves project notes, Todo tracks tasks, and Plan keeps revisions you
can review. They are tied to the project, not to a single conversation.

## Private Memory and Secret

Memory stores preferences you explicitly state. It is separate from Project
Knowledge and only shared with the user-facing primary with your consent.
Use `/harmony memory show` to inspect it locally. Secret handles supported
credential requests through private prompts. Do not put passwords or keys in
the conversation. Neither tool is delegated to child agents.
