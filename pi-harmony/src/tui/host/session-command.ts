import { readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { replaceMethod } from "./presentation-binding.ts";

type Handler = (input: string, ctx: ExtensionCommandContext) => Promise<void>;
const owner = Symbol.for("harmony.tui.sessionHandler");
export function markSessionCommand(handler: Handler): Handler {
  Object.defineProperty(handler, owner, { value: true });
  return handler;
}

type Submit = (text: string) => void | Promise<void>;
interface Diagnostic {
  message: string;
  path: string;
}
interface Runner {
  getCommand(
    name: string,
  ): { handler: Handler; sourceInfo: { path: string } } | undefined;
}
interface SubmitHost {
  setupEditorSubmitHandler(): void;
  getBuiltInCommandConflictDiagnostics(runner: Runner): Diagnostic[];
  defaultEditor: { onSubmit?: Submit };
  editor: { setText(text: string): void };
  session: { extensionRunner: Runner; prompt(text: string): Promise<void> };
}

const installed = Symbol.for("harmony.tui.sessionCommand");
function ownCommand(runner: Runner | undefined) {
  const command = runner?.getCommand("session");
  return command && Object.hasOwn(command.handler, owner) ? command : undefined;
}

export function bindSessionCommand(host: SubmitHost): boolean {
  const setup = host.setupEditorSubmitHandler;
  const diagnostics = host.getBuiltInCommandConflictDiagnostics;
  if (typeof setup !== "function" || typeof diagnostics !== "function")
    return false;
  if (installed in setup) return true;
  function bind(this: SubmitHost) {
    setup.call(this);
    const editor = this.defaultEditor;
    const submit = editor?.onSubmit;
    if (typeof submit !== "function") return;
    replaceMethod(editor, "onSubmit", (text) => {
      // Pi resolves the editor's autocomplete before this callback. Only
      // divert the two exact commands otherwise owned by its built-in handler.
      const input = text.trim();
      if (
        /^\/session(?:[ \t]|$)/u.test(input) &&
        ownCommand(this.session?.extensionRunner)
      ) {
        if (/^\/session[ \t]+stats$/u.test(input))
          return submit.call(editor, "/session");
        if (input === "/session") {
          this.editor.setText("");
          return this.session.prompt("/session");
        }
        if (input.startsWith("/session\t"))
          return submit.call(
            editor,
            input.replace(/^\/session[ \t]+/u, "/session "),
          );
      }
      return submit.call(editor, text);
    });
  }
  Object.defineProperty(bind, installed, { value: true });
  const release = replaceMethod(host, "setupEditorSubmitHandler", bind);
  if (!release) return false;
  if (
    !replaceMethod(
      host,
      "getBuiltInCommandConflictDiagnostics",
      function (this: SubmitHost, runner) {
        const entries = diagnostics.call(this, runner);
        const command = ownCommand(runner);
        // Harmony intentionally reuses Pi's one /session suggestion. Leave
        // warnings about other extensions and genuine conflicts untouched.
        return command
          ? entries.filter(
              (entry) =>
                entry.path !== command.sourceInfo.path ||
                entry.message !==
                  "Extension command '/session' conflicts with built-in interactive command. Skipping in autocomplete.",
            )
          : entries;
      },
    )
  ) {
    release();
    return false;
  }
  return true;
}

export async function installSessionCommand(
  entry = process.argv[1],
): Promise<boolean> {
  if (!entry) return false;
  try {
    const dist = dirname(realpathSync(entry));
    const pkg = JSON.parse(
      readFileSync(join(dirname(dist), "package.json"), "utf8"),
    );
    if (
      pkg.name !== "@earendil-works/pi-coding-agent" ||
      pkg.version !== "1.10.0"
    )
      return false;
    const { InteractiveMode } = (await import(
      pathToFileURL(join(dist, "modes/interactive/interactive-mode.js")).href
    )) as {
      InteractiveMode?: { prototype: SubmitHost };
    };
    return !!InteractiveMode && bindSessionCommand(InteractiveMode.prototype);
  } catch {
    return false; /* Unsupported Pi retains its native editor submission. */
  }
}
