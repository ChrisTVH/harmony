# JSONL v1

The local CLI processes requests sequentially on stdin. For each request it
writes one response on stdout and flushes it. The process ends at EOF. Treat
the connection as trusted; approval tickets and IDs are not credentials.

## Request

| Field | Type | Required | Default | Meaning |
| --- | --- | --- | --- | --- |
| `id` | string | yes | — | Client correlation ID. Use a short unique value; mutation, terminal, read and web fetch routes impose a 256-byte cap. |
| `version` | integer | yes | — | Protocol version; send `1`. |
| `operation` | string | yes | — | Name from the operation catalogue below. |
| `params` | operation-specific | no | omitted | Arguments defined by the selected operation. |
| `require_policy` | boolean | no | `false` | Fail if the operator did not supply local policy configuration. Does not select a policy or grant access. |

Unknown request fields are rejected. The maximum size is 65,536 UTF-8
bytes for the **entire** JSON object in either direction, excluding the final
LF. After malformed or oversized input, Harmony emits `invalid_request`
with a null ID and continues at the next line. An oversized response becomes
`limit_exceeded` with the original ID if the error fits, or a null ID
otherwise. Do not retry mutations automatically after transport failures.

## Response

```jsonl
{"id":"ready","status":"ok","result":{"ready":true,"protocol_version":1}}
```

A success has `result`; a failure has `error` with a stable `code`, a
human-readable `message`, and optional operation-specific `data`.
Dispatch rejects unknown operations and unsupported protocol versions.

Both Pi clients validate the byte limit, UTF-8, response shape and matching
request ID before returning a result. A valid backend error stays distinct
from a transport failure. A malformed or unrelated reply closes a session;
if a patch was already sent, an invalid reply does not prove that nothing
changed. Verify the workspace before retrying.

## Operations

| Operation | Purpose |
| --- | --- |
| `capabilities` | List operation names, capability labels and backend features. No arguments; labels do not grant access. |
| `status` | Report local readiness and protocol version. No arguments or network access. |
| `permissions.check`, `permissions.primary`, `permissions.profile_exists`, `permissions.delegation_scope` | [Inspect the launch policy and verify the selected project](policy-protocol.md). |
| `fs.list`, `fs.list_prepare`, `fs.list_approve` | [List a directory or review one page](discovery.md). |
| `fs.find`, `fs.grep` | [Find paths or matching lines](discovery.md). |
| `fs.list_check_delivery`, `fs.find_check_delivery`, `fs.grep_capture`, `fs.grep_check_delivery` | Adapter support for scoped Code Mode discovery and receipt revalidation; not general operator tools. |
| `read.file`, `read.prepare`, `read.approve`, `read.continue` | [Read files, review protected reads and continue approved output](read.md). |
| `read.delegated`, `read.check_delivery` | Adapter support for authorized snapshots and reviewed delivery. |
| `external.prepare`, `external.read` | [Review and read separate external text](../../user/reference/permissions.md#skills-and-external-directories); consent and the single-use ticket belong to the same connection. |
| `external.patch_prepare`, `external.patch_apply` | Opt-in Linux pilot: prepare `{patchText}` for one existing file; apply `{ticket}` once after exact operator review. |
| `external.terminal_prepare`, `external.terminal_run` | Opt-in Linux pilot: prepare `{command, files}` with 1–4 paths relative to the configured external root. The copy manifest includes byte lengths; the 8 KiB aggregate is checked before review. Run `{ticket}` once after reviewing the exact command and copy manifest. The result is final and the output is bounded; `more_output` and `dropped_bytes` indicate omitted output, not a follow-up page. |
| `patch.check_syntax`, `patch.preview`, `apply_patch` | [Inspect, preview and apply patches](patch.md). |
| `terminal.exec_command`, `terminal.prepare`, `terminal.check_prepared`, `terminal.exec_prepared`, `terminal.discard_prepared` | [Run or review an exact command](terminal.md). |
| `terminal.status`, `terminal.stop`, `terminal.write_stdin` | [Observe or control connection-local commands](terminal.md#status-and-operator-stop). |
| `terminal.take_stdout` | [Consume an approved, bounded stdout capture](terminal.md#one-shot-stdout-capture). |
| `checks.json_syntax` | [Check caller-supplied JSON without opening files](secondary-checks.md#native-jsonsyntax-contract). |
| `websearch.providers`, `websearch.query` | [List providers or send a search](websearch.md). |
| `webfetch.prepare`, `webfetch.get`, `webfetch.next` | [Review a URL, fetch it and page the cached result](webfetch.md). |

Keep one connection open for terminal sessions, directory-page reviews,
approved read fragments, and
web fetch continuation. The fallback `read.file` image cursor is separate from
approved-read continuation. [Questions](../../user/reference/question.md) and the [plan](../../user/reference/plan.md)
are Pi features, not JSONL operations.


Pi-compatible backends may add `standing` to an eligible Questions
policy check, text-read preparation or directory-list preparation. Its
`project` and `profile` identify the trusted launcher scope. This is
eligibility metadata, not an approval or a new route. Clients must still
authorize the exact operation and preserve any reviewed-delivery rules.

## Offline Secret probe

The Linux Pi TUI pilot is off by default. Start it with an absolute
`HARMONY_BIN` and `HARMONY_SECRET_PROBE=1`. If a named profile is active it
must permit `secret.probe` for `local-probe`; every call still requires
the operator to submit in the focused dialog. The only public test value is
`harmony-fixture-v1`. Do not enter real credentials.

The dialog sends one bounded value to a dedicated invocation of
`--operator-secret-probe` over stdin, not to the JSONL tool router. The child
has an empty environment and returns a fixed response. Pi returns only a
status and an opaque receipt ID on success. The probe has no real credential
consumer, storage, retrieval, or network. It is unavailable in Code Mode,
secondary profiles, RPC, print, and JSON. The host, terminal and installed
extensions must be trusted.

## SSH password authentication

The Linux TUI pilot uses the installed `libssh2.so.1` if available.
Enable it per launch with `HARMONY_SECRET_SSH=1`, an absolute
`HARMONY_BIN`, and these operator-supplied values:

| Setting | Value |
| --- | --- |
| `HARMONY_SECRET_SSH_ENDPOINT` | Literal IP and port, e.g. `192.0.2.10:22` or `[2001:db8::10]:22`. |
| `HARMONY_SECRET_SSH_USER` | Login name, 1–64 ASCII letters, digits, dots, hyphens or underscores. |
| `HARMONY_SECRET_SSH_SHA256` | Full, lowercase hexadecimal SHA-256 fingerprint of the trusted server public host key. |

Under `HARMONY_PERMISSION_RULES`, allow or ask for `secret.ssh` with the
exact resource `user@endpoint#fingerprint`. The default is deny. Supply
the pin from a trusted operator source, not by trusting the first key
advertised by the network. The model can select `ssh-auth` but cannot
supply the host, login, fingerprint, password or command.

Pi confirms the exact destination before starting an SSH handshake. The
dedicated child returns `ready` only after verifying the configured
fingerprint on that connection. Then Pi opens a hidden field and rechecks
authority before sending the password through the child's private stdin.
The native client makes one password-authentication attempt. On approval,
the ordinary `ssh-auth` flow leaves that connection available for commands
if the launch policy and the initial dialog allow them. If the policy
denies command access, authentication alone opens no command channel.
Closing the prompt or revoking authority before submission withholds the
password.
Cancellation after submission cannot recall authentication already sent.
Dismissing a dialog before submitting a password returns a status-only
receipt to the current model. Secret refuses another prompt in that turn.
An interrupted or changed session does not start a new turn to deliver a
receipt.
No password file, environment value, or model argument is used.

For a disposable operator session, the separate
`HARMONY_SECRET_SSH_PROPOSED=1` opt-in allows the model to propose only a
login and literal endpoint from the conversation. This applies only if no
fixed target is configured. Before dialing an unknown host, Pi checks the
`user@endpoint#unverified` resource and obtains explicit consent. The child
presents the public fingerprint from the actual SSH handshake and waits.
Pi separately checks the exact fingerprint resource and shows the key to
the operator for explicit acceptance. First-use acceptance trusts the
key presented by the endpoint; it does not independently establish its
identity. The child matches the approved fingerprint to the same live
connection before reading any password.

Accepted fingerprints are kept per endpoint in memory for this Pi session
only; closing or reloading Pi drops them. Harmony neither writes to nor
reads OpenSSH's `known_hosts` in this pilot. A changed key for an already
accepted endpoint is blocked without a password prompt. A fixed operator
pin always takes precedence. The pilot never stores the password.


Authentication opens the session without running a command. The initial
review can also cover up to eight exact commands for work already requested.
A later turn reuses the live connection, not the password. Use
`ssh-list-directories` for a listing starting at the SSH login directory.
Use `ssh-exec` for other tasks; a local `allow` rule can cover a new command,
`ask` reviews its exact text, and `deny` blocks it. The resource is
`user@endpoint#fingerprint::command`. An optional
`HARMONY_SECRET_SSH_COMMANDS` ceiling restricts the session to that list
and disables the additional session operations. The initial session
permissions use `operation:session-commands` and
`operation:list-directories`. Ordinary listings covered by session approval
do not prompt again. Explicit managed `force_ask` rules for the path or
command category still require a fresh review. The native session keeps
listing and flexible command grants separate.
Each remote channel has closed stdin, bounded output, and a deadline.
For already configured sudo privileges, use noninteractive `sudo -n`;
no SSH password is cached or reused for sudo authentication.
The connection closes after 30 minutes of inactivity or when its session,
branch, selected model, or authority changes. Close it from Pi with
`/harmony ssh close`; there is no automatic reconnection.
Remote output is treated as untrusted data and can appear in the Pi history
as an ordinary tool result. Closing the transport cannot undo an already
issued remote command.


### Trusted credential broker

SSH and API consumers require the SHA-256 digest of the trusted executable
in `HARMONY_SECRET_BROKER_SHA256`, supplied by the operator's launcher,
not the workspace or the model. The Linux runner uses the system Python
bootstrap to verify the bytes, seal the verified image and execute that same
image. Replacing the path after verification does not replace the process
receiving the credential. Secret checks capabilities and permissions
through the same verified runner; the policy check only inherits the
resolved rules, not the launch environment or credentials. Secret refuses Pi's built-in Bash and Harmony's
trusted, unisolated terminal. This is not isolation from an independently
compromised operating-system account.

Reviews in Pi are paginated to the current terminal dimensions. Enter
advances, Escape cancels and a separate explicit approval is available only
after displaying the last page. Validation failures and unconfirmed
requests do not trigger automatic retries.


### Secret: registered HTTP operations

Set HARMONY_SECRET_API=1 and pass HARMONY_SECRET_HTTP_PROFILES as JSON
from the operator-owned launcher. The runtime has no built-in providers.
Each profile specifies one exact HTTPS endpoint, HTTP method, a supported
authentication header and optional prefix, declared public input fields,
and one named response projection. Supply a matching secret.api rule for
the resource composed of profile ID, method and URL. A profile carries
no credential value. The model can discover permitted schemas through
api-catalog, send data to a profile through api-request, or use api-batch
to reference published values from prior steps. It cannot supply an
endpoint or an authentication header.

The following is an example profile, not a built-in provider:

~~~json
[
  {
    "id":"text-service",
    "label":"Translation service",
    "operation":"translate",
    "url":"https://translate.example.invalid/v1/translate",
    "method":"POST",
    "auth":{"header":"authorization","prefix":"Bearer "},
    "fields":[
      {"name":"text","kind":"strings","required":true},
      {"name":"target_lang","kind":"string","required":true}
    ],
    "sessionVariableFields":["text"],
    "output":{"name":"translations","path":["translations","*","text"]}
  }
]
~~~

Supported methods: GET, POST, PUT, PATCH and DELETE. Supported input kinds:
string, strings, number, boolean. Response projections traverse named
JSON keys; a star projects across an array. Only scalar values selected
by the projection are returned. Secrets are injected by the verified
broker via a private pipe. Redirects, proxies and automatic retries are
disabled. HTTP error bodies are withheld. API requests are bounded to
768 bytes of JSON; an api-batch has at most four steps and 4 KiB of metadata.
Send one top-level Secret call without sibling calls. Use one api-batch for
multiple requests, or one api-request per assistant response.
Drafts cannot replace registered bindings. A transfer between profiles
always gets a separate review with the actual resolved request. Failed
or unconfirmed steps stop the batch, without undoing prior external work.
An HTTP success with no usable projected output reports the status code
and stops a batch without retrying. A request that did not receive a
verified status is reported separately.

The installer or operator may use `auth: {"kind":"basic","username":"service-user"}`
in an HTTP profile instead of a header mapping. Pi asks for the password
in its private dialog; the username and destination remain operator-set.
Set `credentialLifetime: "one-shot"` for a one-time password or token.
The Rust process accepts exactly one operation for such a profile, and
Pi does not offer to remember the credential.

Other HTTP credentials may be remembered with explicit consent, at most
ten minutes from entry. A verified Rust process holds the credential for
one profile and destination; Pi retains only the private channel.
Closing Pi, forgetting the key, changing model or branch, or changing the
registry or broker identity invalidates reuse. Rust stops accepting calls
at its own deadline even if Pi has not closed the channel. Neither
credentials nor their handles are exposed as model tools, configuration,
or Storage records.
To change the launch registry or the pinned binary hash, start a new Pi
process rather than reloading the extension.
When using the Bun launcher, a fresh process can also be needed for
changes to imported TypeScript modules: a fixture confirmed that Pi emitted
the reload event while retaining the previously imported module.

### Local sudo diagnostic pilot

The opt-in sudo-processes consumer accepts no additional arguments and
requires HARMONY_SECRET_LOCAL_SUDO=1 and a secret.sudo rule for
local::process-list. Pi reviews the operation on this computer, then asks
for the local password in its private field. The verified broker runs
only the system process-list command. It supplies the password only when
sudo asks, does not remember it, and does not return command arguments.
Cancellation closes the private control pipe. Rust supervises the diagnostic
with a deadline, terminates the child on cancellation or timeout, and
reports if the child's exit cannot be verified.

### Temporary approvals

When the local policy permits reuse, the final page of an eligible Secret
review offers `a` for one approval and `s` for the exact operation during
this session. SSH approvals bind the destination and fingerprint and the
precise command grant. API approvals bind the registered profile and the
exact values and presence of every field except those the operator
explicitly lists in `sessionVariableFields`. For example, translation text
can change while the approved target language stays fixed. With no list,
the entire body stays fixed. The review shows which fields may vary. A private
credential lease does not by itself authorize a different HTTP request. In
permissive mode the operator can approve the reviewed request scope when
remembering the credential, without authorizing changes to fixed fields.
Cross-profile transfers and SSH host-key trust still require
their own review. Sudo never remembers the password, even if the operator
remembers approval for the fixed read-only diagnostic.

Every use still rechecks local policy. A policy with forced review or
no-save rules disables temporary approval. Approvals are in memory only,
separate from temporary keys; they are discarded when changing the model
or branch, closing the session, or calling `/reload`. Use
`/harmony secret forget-approvals` to clear them without discarding keys.
