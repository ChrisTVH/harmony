# Read-only secondary agents

A secondary analyzes approved snapshots in an independent, in-memory conversation.
The Pi extension owns the provider request and the two available operations:
reading one sealed input snapshot and asking the operator a question. The
secondary cannot open live paths, run Shell, use other network tools, edit the
project, or delegate work of its own.

## Configure the launcher

Requires Linux, an absolute HARMONY_READ_ROOT, and a named primary profile
that explicitly permits delegation. The capability is off by default.

| Setting | Meaning |
| --- | --- |
| HARMONY_SECONDARY_ENABLED | Set to 1 to register the tool. |
| HARMONY_SECONDARY_AGENT | ID of the local Markdown definition. |
| HARMONY_SECONDARY_ENDPOINT | Trusted OpenAI-compatible chat completions URL supporting `parallel_tool_calls: false`, HTTPS or HTTP at literal 127.0.0.1. Redirects are not followed. |
| HARMONY_SECONDARY_MODEL | Model ID for that endpoint. |
| HARMONY_SECONDARY_TOKEN | Optional dedicated bearer token. Pi's login, configuration and provider credentials are not inherited. |

For example, configure the named primary profile with these rules:

~~~json
{
  "profile": "primary",
  "profiles": {
    "primary": [
      { "action": "delegate", "resource": "reader", "effect": "ask" },
      { "action": "read", "resource": "README.md", "effect": "allow" },
      { "action": "question", "resource": "operator", "effect": "ask" }
    ]
  }
}
~~~

Create the operator-owned file ~/.pi/harmony/agents/reader.md, without
group or world write access. This first version accepts the following
frontmatter format followed by Markdown:

~~~markdown
---
role: secondary
name: Evidence reviewer
---
Summarize what is supported by the provided snapshots. Cite each source.
~~~

The file name determines the ID. No extension code or skills are loaded
into the secondary. The launcher chooses the only available agent and
endpoint; the model cannot choose either. Use a dedicated credential if
the endpoint requires one.

## Use a secondary

| Action | Input | Behavior |
| --- | --- | --- |
| start | task; optional files | Show the exact task, destination, and captured text of each snapshot in a paginated review. No provider call yet. |
| wait | job_id | Run the job until completion or a question. It requests an approved snapshot by index, not by a live path. |
| resume | job_id | Open the pending question in Pi. Only the operator can supply an answer; it stays in memory and grants no permissions. Use wait to continue. |
| cancel | job_id | Discard the job and its private context. Aborting a running turn also cancels the model request. |

Start accepts at most four regular UTF-8 files, up to 4096 bytes each,
already allowed by the primary's ordinary read policy. Directory policy
also applies. Hard links, symlinks, mount crossings, common credential
paths and remembered read approvals cannot grant access. The review shows
the full captured text, escaped for display. It is not saved in Pi's tool
history. It is sent only to the approved endpoint, when the secondary asks
for the snapshot by index.

One job per primary session, up to six secondary model calls and one
operator question. Each wait has a bounded provider deadline; operator
questions have no response countdown. No jobs or answers survive closing
Pi or switching branch or primary model. A result is untrusted evidence and
is delivered once to the approved primary model, without keeping its text
in reusable tool history. Start parameters still appear in that history:
do not paste secrets into the task.
