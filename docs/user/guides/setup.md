# Install and verify Harmony

## Build and install a local release

Install Linux build tools (a C compiler and linker), Rustup with Rust
stable, Bun, and Pi. Put `rustup`, `bun`, and `pi` on your `PATH`.
For local storage, provide `libsqlite3.so.0` (Memory: 3.37+; Project
Knowledge: 3.42+ with FTS5 enabled).

From the Harmony checkout:

```sh
./tools/build.sh
```

The script uses the Rust and Bun lockfiles, registers the local Pi package,
and installs the backend at `~/.local/bin/harmony` after registration
succeeds. Keep the checkout in place; Pi loads the package from that path.
Run the same command to update. It does not install the optional Harmony
launcher or change an existing `HARMONY_BIN` override.

## Verify your first launch

In the project you want to use, open a new Pi process:

```sh
HARMONY_BIN="$HOME/.local/bin/harmony" pi
```

Ask Pi to run `harmony_status`. A ready response confirms the adapter can
reach the local backend. Start with the native tools still available. For
operator controls, type `/harmony ` and press Tab; after a group, press Tab
again to list its actions.

If Pi cannot reach the backend, check that the package is listed by
`pi list` and the configured binary comes from the same checkout.
Start a new Pi process after each update.

## Debug an adapter locally

Run from the Harmony checkout:

```sh
cargo build --locked -p harmony
HARMONY_BIN="$PWD/target/debug/harmony" \
  pi -e "$PWD/pi-package/extensions/status.ts"
```

Ask Pi to run `harmony_status`. It reports that the local backend responds.
This checks the adapter without enabling shell commands, patch writes, or
outbound web tools. Exit Pi before proceeding.

### Load the full package with a debug binary

From the checkout, record its path and register the local package in Pi:

```sh
harmony_repo="$PWD"
pi install "$harmony_repo/pi-package"
```

Then launch Pi from the project you want to work in. In the same shell:

```sh
cd /path/to/your/project
HARMONY_BIN="$harmony_repo/target/debug/harmony" \
  HARMONY_READ_ROOT="$PWD" HARMONY_REQUIRE_READ_ROOT=1 pi
```

Use an actual project, not your home directory. You can read and discover
files from a subdirectory inside the configured root. Keep the adapter and
backend from the same checkout. A named permission policy requires a
compatible backend; an outdated binary can decline gated calls.

## Use Harmony by default on Linux

The [launcher](../../../pi-package/launcher/pi) is an executable with a
`/bin/sh` shebang. Install it with the Pi package already registered and
the matching Harmony binary installed in `~/.local/bin/harmony`:

```sh
install -Dm755 pi-package/launcher/pi "$HOME/.local/bin/pi"
```

Put `~/.local/bin` before `~/.bun/bin` in your shell's `PATH`, or call
`~/.local/bin/pi` directly. The same executable works from sh, Bash, Zsh,
Ksh, Fish, tcsh, Nushell, and other Linux shells. To update an existing
Harmony Fish function, back it up and install the optional
[Fish shim](../../../pi-package/launcher/pi.fish) over it:

```sh
install -Dm644 pi-package/launcher/pi.fish "$HOME/.config/fish/functions/pi.fish"
```

To reserve the operator's Pi history for one instance, close other Pi
instances launched through Harmony and run:

```sh
HARMONY_SESSION_SINGLE_WRITER=1 pi
```

The launcher takes a shared process-lifetime lock by default and an
exclusive lock in this mode. The option accepts only `0` or `1` so a
typo cannot silently select shared mode. While the exclusive lock is held, any other
updated Harmony launcher using the same `HOME` stops before Pi opens a
journal. This includes `--native`, custom session directories and
`--no-session`: an in-memory instance can otherwise switch to a saved
session later. The kernel releases the lock on exit, including a crash.
This is a conservative operator-wide reservation, not a per-session
lock. Direct invocations of base Pi and older launchers do not cooperate,
and default shared mode does not protect opening the same journal twice.

From a project, run `pi` to use the bundled Harmony primary and keep its
native Pi transcripts in `~/.pi/harmony/sessions/`. Pi keeps the
session ID, timestamps, and editable title in its native format. Harmony
keeps optional [reusable secondary sessions](secondary.md#reuse-a-completed-secondary)
in the private `secondary/` subdirectory. There is no migration or fallback
lookup for earlier Harmony directory layouts.
`pi --continue` opens the most recent Harmony session for that project.
Resume a session from its original project and with its original
Harmony profile. Selecting a session from another project does not
expand the launcher's workspace permissions.
An explicit Pi session directory overrides the default; `--no-session`
still disables persistence. Existing sessions are not moved.

Run `pi --native` to keep Pi's native tools and configured session storage.
The registered package remains loaded: native mode changes the tool
defaults and session storage, not installed packages. With the built-in profile, the normal launcher exposes WebFetch,
questions, skills, Memory and Secret. In a Git workspace it also enables
Patch, Knowledge and isolated Terminal with no files mounted by default.
When the launcher enables Patch for you, it always asks before applying a
project patch, even in permissive mode. Explicit environment settings still take precedence; a custom permission
profile or `--mcp-only` does not inherit these defaults.

Tools and permissions are separate. Memory still needs a session grant.
Secret is primary-only and keeps its private forms and mandatory reviews.
Secondary delegation is available once a dedicated endpoint and an
[operator-selected set of secondary profiles](secondary.md) are configured.
Secondary tools still follow the approved assignment. This launcher never
passes a primary login or Secret access to a secondary.

If an older transcript is bound to the previous built-in profile, use
`HARMONY_FULL_TOOLSET=0 pi --continue` to reopen it with its original scope.
The launcher does not rewrite a saved session or give it new authority.
For sessions started with the full default toolset, resume with the same
feature switches, or open a fresh session to change them.

## Configure tools and additional capabilities

Set these environment variables on the Pi launch, not in an untrusted
project file.

| Capability | Settings | Guide |
| --- | --- | --- |
| Web search | `HARMONY_WEBSEARCH_MODE=firecrawl` to select one provider | [Enable web search](web-guide.md#enable-search) |
| Fetch a public page | `HARMONY_WEBFETCH_ENABLED=1` | [Fetch a known URL](web-guide.md#fetch-a-known-url) |
| Review and apply patches | `HARMONY_APPLY_PATCH_TRUSTED=1` and an absolute `HARMONY_APPLY_PATCH_ROOT` | [Review a patch](workspace.md#review-and-apply-a-patch) |
| Local commands | `HARMONY_TERMINAL_MODE=isolated` and an absolute `HARMONY_TERMINAL_ROOT` | [Terminal profiles](terminal-guide.md#choose-a-profile) |
| Questions and branch plans | `HARMONY_ORCHESTRATION_ENABLED=1` | [Questions](../reference/question.md), [Session plan](../reference/plan.md) |
| External Patch | Session-scoped external directories plus `HARMONY_EXTERNAL_PATCH_TRUSTED=1`; separate permission for the preimage and the exact patch | [External access](../reference/permissions.md#skills-and-external-directories) |
| External Terminal | Session-scoped external directories plus `HARMONY_EXTERNAL_TERMINAL=1` and Bubblewrap; sealed copies only | [External access](../reference/permissions.md#skills-and-external-directories) |
| Local skills | `HARMONY_SKILLS_ENABLED=1`, a named profile, and a `skill` rule. Store skills in `~/.pi/harmony/agents/skills/<id>/SKILL.md` | [Local source policy](../reference/permissions.md#skills-and-external-directories) |
| External text | Separate `HARMONY_EXTERNAL_READ_ROOT`, a named profile, and external-directory and read rules. Opt in with `HARMONY_EXTERNAL_DIRECTORY_PILOT=1` for session-only directory consent. | [Local source policy](../reference/permissions.md#skills-and-external-directories) |
| Private local goals | Explicit project root and named launcher policy on Linux | [Operator commands](persistent-goals.md) |
| Project Knowledge | `HARMONY_PROJECT_KNOWLEDGE=1` and a verified project profile | [Use Knowledge](knowledge.md) |
| Local Memory | Local binary with SQLite 3.37+; enable disclosure separately in each verified primary session | [Local Memory](memory.md) |

When a protected operation requires review, Pi can wait without a countdown
while the session and turn are live. Use an interactive Pi session or an
RPC client that obtains real operator consent. A headless client must not
stand in for the operator. See [permissions](../reference/permissions.md).

The Harmony launcher enables [all Code Mode modes](codemode.md) by default.
Each effect still requires a compatible backend, the applicable permissions, and any configured destination or provider it needs.
Under the default permissive mode, routine reviews can be skipped for eligible
effects; managed or otherwise mandatory approvals stay in force. Choose the
mode and tool exceptions in [preferences](../reference/preferences.md). Use `HARMONY_CODEMODE=0 pi` to turn Code Mode off.

## Choose a theme

**Aquarelle Cymbidum** is the default when you start Harmony through its
launcher and Pi has no explicit theme selection. This default does not
change your saved settings. Base Pi and `pi --native` keep their own
selection. A new fullscreen session opens with the seven-color Harmony
wordmark, the running Pi version and your configured shortcuts. Smaller
windows use a compact **H**. Silent startup hides the welcome and inventory,
not the project header or activity controls in an active session.

Expand startup details with **Ctrl+O** (the default). **Global Guidance** lists the names of the
Harmony instruction layers separately from Pi’s native **Context** listing.
**Agents** lists valid installed definitions with primaries first and the
selected primary marked. An installed secondary still needs permission and an
eligible delegation profile before it can run.

To override the default, use **Theme** in `/settings`; choose `system`
for the terminal-adaptive theme. Pi also respects an explicit project
theme or `--use-theme` for a single launch. If a newly installed theme
is not listed, restart Pi.

The palette covers Pi messages, Markdown, diffs, the editor borders, and
Harmony dialogs. Pi uses your terminal's background for the main canvas;
set the terminal background to `#1e181c` for the full Aquarelle palette.

## Fold reasoning in a session

In Harmony fullscreen sessions, completed turns that used tools show a
foldable activity summary above the reply. Click the summary to reveal
individual tool outputs and reasoning blocks. Use **Ctrl+O** (the default)
to expand or collapse all summaries and tool outputs. Replies, interrupted
turns, pending tools and operator prompts stay visible.

Click a **Reasoning** label in fullscreen mode to expand that block. Click
the expanded block to fold it again. This only affects reasoning that Pi
receives and displays; it does not change the model's thinking level.

To choose the default, open `/settings` and set **Hide thinking** to
`true` (collapsed) or `false` (expanded). The default setting applies to
the whole transcript; mouse clicks only change the individual block.
Use Pi's thinking visibility shortcut (`Ctrl+T` by default) to toggle all
blocks from the keyboard.

## Quit and resume a session

In Harmony fullscreen mode, `/q` returns to the shell without printing the
transcript by default. For a saved session, run the displayed command from
the original project folder. With the standard launcher and session directory,
`pi --continue` opens the latest session there, not necessarily the one you
just closed. In MCP-only mode, use `pi --mcp-only --continue` instead.
If Harmony cannot reproduce your launcher restrictions, it omits the shortcut.
Reuse the same settings and restrictions when selecting the saved session.
Pi's explicit **Fullscreen exit output** setting still takes precedence.

## Read the footer

**Input**, **Output**, **Cache**, and **Cache written** count tokens across
the session. The cache hit percentage is the share of the latest request
served from cache. **Est.** is Pi's estimated equivalent cost, not a charge
confirmation; **(sub)** marks a subscription-backed model. **Context**
shows estimated use of the current model's window; **(auto)** means
automatic context compaction is enabled.

## Choose a skill

Run `/skills` to open a selector, or type `/skills ` and press Tab to see
names, origins, and descriptions. Pi still discovers native skills in
`~/.agents/skills/` and the project's `.agents/skills/` under its own rules.
Their automatic use is unchanged; the individual commands are hidden only
from the root autocomplete menu.

For a Harmony-specific skill, place its `SKILL.md` in
`~/.pi/harmony/agents/skills/<id>/` and enable the Local skills capability
above. Select it with `/skills harmony:<id>`. The selection does not bypass
the skill policy or its review.

## Manage Pi MCP servers

Harmony loads Pi's native MCP by default. No servers are added by the
launcher. Manage configured servers with `/mcp`, or use `pi --no-mcp`
to prevent them from starting for a session. `--with-mcp` still works
as a compatibility spelling and is no longer required.

Pi starts enabled servers at session startup, independently of tool
calls. Review global servers in `~/.pi/agent/mcp.json` and project servers
in a trusted project's `.pi/mcp.json`. Hiding a tool is not the same as
disabling its server.

Expose the tools you want the primary to call with `"exposure": "direct"`,
or keep the server's exposure `"hidden"` and set
`"toolExposure": {"tool_name": "direct"}` for individual tools. Harmony
does not change Pi's visibility settings. Pi's default `codemode`
exposure is not a direct tool; Harmony Code Mode and secondaries do not
receive MCP tools. Server authentication still uses Pi's own flow.

The default Harmony profile allows direct native MCP calls without
per-call confirmation in both strict and permissive approval modes.
Custom profiles need an explicit `mcp.call` allow rule for the Pi tool
name, for example `mcp__docs__*`. Denied or review-only tools are blocked,
not prompted. To expose only MCP tools to the primary and leave the
other model tools unavailable, start `pi --mcp-only`. This cannot be
combined with `--no-mcp` or another tool allowlist. It keeps Harmony's
profile enforcement active; operator slash commands remain available.

## Launch without native tools

After verifying your workflow, append these flags to a Harmony launch:

```sh
pi --no-builtin-tools --no-mcp \
  --exclude-tools read,bash,powershell,edit,write,grep,find,ls,codemode,tool_search
```

Use the same environment settings as before. The exclusions also apply to
resumed tool selections. Keep a separate normal launch for rollback. Do not
use `--no-tools` to replace native tools: it also disables Harmony. Pi's
shell shortcut and other extensions have their own entry points. A filtered
tool list does not confine processes or replace OS policy.
