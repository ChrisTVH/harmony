# Pi terminal UI

Keep terminal presentation in this directory. Feature modules can supply display
text and call the host with the current UI. They retain authorization, request
lifetimes, cancellation, persistence, and delivery to the model.

- `host/` delegates to Pi without adding policy, deadlines, or fallbacks.
- `components/` renders reusable frames, overlays, paginated choices, and text
  inputs. The masked input returns bytes to its caller and must not fall back to
  a plain editor or transcript. The ordinary multiline input retains its
  operator RPC fallback.
- `screens/` composes the components for questionnaires and Memory drafts.
  Secret supplies its own title, instructions and approval choices.
- `widgets/`, `renderers/`, and `editor/` own plan display, call previews,
  and command completion. A preview is not a tool result or a write receipt.

Do not add permission lookups, network calls, broker access, or writes to
components. A positive choice still needs the operation's own authority check.
