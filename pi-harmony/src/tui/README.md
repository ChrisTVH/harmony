# Pi terminal UI

Keep terminal presentation in this directory. Feature modules can supply display
text and call the host with the current UI. They retain authorization, request
lifetimes, cancellation, persistence, and delivery to the model.

- `host/` delegates to Pi without adding policy, deadlines, or fallbacks.
- `components/` renders reusable frames, overlays, paginated choices, and text
  inputs. The startup header renders the Harmony mark, Pi version, and key
  hints without owning launch policy. The masked input returns bytes to its caller and must not fall back to
  a plain editor or transcript. The ordinary multiline input retains its
  operator RPC fallback.
- `screens/` composes the components for questionnaires and Memory drafts.
  Secret supplies its own title, instructions and approval choices.
- The footer decorates Pi’s stats row; Pi still owns usage, cost, context,
  model choice, and status calculations. Unsupported layouts keep the native footer.
- `themes/` contains Pi-native JSON themes declared by the package manifest.
  Keep palette values here; components use Pi’s semantic color tokens.
- `widgets/`, `renderers/`, and `editor/` own plan display, call previews,
  result layouts, and command completion. Result renderers use only the text
  already displayed by Pi, never private delivery state. A preview is not
  a tool result or a write receipt.

Do not add permission lookups, network calls, broker access, or writes to
components. A positive choice still needs the operation's own authority check.
