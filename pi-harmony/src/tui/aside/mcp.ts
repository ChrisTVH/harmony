import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import type {
  ExtensionContext,
  ResolvedCommand,
} from "@earendil-works/pi-coding-agent";
import { asideLine } from "./sources.ts";

type Manager = ExtensionContext["sessionManager"];
type Snapshot = { id: string; servers: Map<symbol, string>; overflow: number };
type Observer = WeakMap<Manager, Snapshot>;

interface Runner {
  createContext(): ExtensionContext;
  getExtensionPaths(): string[];
  emit(event: { type: string }): Promise<unknown>;
  getCommand(name: string): ResolvedCommand | undefined;
}
interface Connection {
  changed(): void;
  readonly name: string;
  readonly state: string;
}
const binding = Symbol.for("harmony.aside.mcp.1.10.0");
const scopedEvents = new Set(["session_start", "mcp_servers_change"]);
const MAX_CONNECTED = 128;

/** Read only display names and lifecycle states from the installed Pi 1.10 native MCP runtime.
 * This observer never opens a client, consults server configuration, or holds a connection alive. */
export async function nativeMcpAside(
  entry = process.argv[1],
): Promise<Observer | undefined> {
  try {
    if (!entry) return;
    const path = realpathSync(entry);
    const dist = dirname(path);
    if (basename(path) !== "cli.js" || basename(dist) !== "dist") return;
    const pkg = JSON.parse(
      readFileSync(join(dirname(dist), "package.json"), "utf8"),
    );
    if (
      pkg.name !== "@earendil-works/pi-coding-agent" ||
      pkg.version !== "1.10.0"
    )
      return;

    const { ExtensionRunner } = await import(
      pathToFileURL(join(dist, "core/extensions/runner.js")).href
    );
    const runner: Runner = ExtensionRunner.prototype;
    const old = Reflect.get(runner.emit, binding);
    if (old instanceof WeakMap) return old as Observer;
    const canWrap = (target: object, name: string) => {
      const desc = Object.getOwnPropertyDescriptor(target, name);
      return desc?.writable && typeof desc.value === "function";
    };
    if (!canWrap(runner, "emit") || !canWrap(runner, "getCommand")) return;

    const observed: Observer = new WeakMap();
    const context = new AsyncLocalStorage<{ manager: Manager; id: string }>();
    const tracked = new WeakMap<
      Connection,
      { snapshot: Snapshot; identity: symbol; name: string; overflow: boolean }
    >();
    // Pi's MCP client imports its transports and OAuth support. Do not load it
    // for print/RPC or when the native MCP extension is not present.
    let prepared: Promise<void> | undefined;
    const prepare = () =>
      (prepared ??= (async () => {
        const { McpServerConnection } = await import(
          pathToFileURL(join(dist, "extensions/mcp/runtime.js")).href
        );
        const connection: Connection = McpServerConnection.prototype;
        if (!canWrap(connection, "changed")) return;
        const nativeChanged = connection.changed;
        function changed(this: Connection) {
          nativeChanged.call(this);
          try {
            let record = tracked.get(this);
            if (!record && this.state === "connecting") {
              const scope = context.getStore();
              const snapshot = scope && observed.get(scope.manager);
              const name = asideLine(this.name);
              if (!scope || !snapshot || snapshot.id !== scope.id || !name)
                return;
              record = { snapshot, identity: Symbol(), name, overflow: false };
              tracked.set(this, record);
            }
            if (!record) return;
            const { snapshot, identity, name } = record;
            if (this.state === "connected") {
              if (snapshot.servers.has(identity) || record.overflow) return;
              if (snapshot.servers.size < MAX_CONNECTED)
                snapshot.servers.set(identity, name);
              else {
                record.overflow = true;
                snapshot.overflow++;
              }
            } else if (record.overflow) {
              record.overflow = false;
              snapshot.overflow--;
            } else {
              snapshot.servers.delete(identity);
            }
          } catch {
            /* Never change the native lifecycle as a result of an optional observation. */
          }
        }

        connection.changed = changed;
      })().catch(() => {
        /* Optional observer; never interrupt native startup. */
      }));
    const nativeEmit = runner.emit;
    async function emit(this: Runner, event: { type: string }) {
      let scope: ReturnType<typeof context.getStore>;
      if (scopedEvents.has(event.type)) {
        try {
          const ctx = this.createContext();
          if (
            ctx.mode === "tui" &&
            ctx.hasUI &&
            this.getExtensionPaths().includes("builtin:mcp")
          ) {
            scope = {
              manager: ctx.sessionManager,
              id: ctx.sessionManager.getSessionId(),
            };
            if (event.type === "session_start")
              observed.set(scope.manager, {
                id: scope.id,
                servers: new Map(),
                overflow: 0,
              });
            await prepare();
          }
        } catch {
          /* A foreign runtime does not offer verified display state. */
        }
      }
      return scope
        ? context.run(scope, () => nativeEmit.call(this, event))
        : nativeEmit.call(this, event);
    }
    Object.defineProperty(emit, binding, { value: observed });

    const nativeCommand = runner.getCommand;
    function getCommand(this: Runner, name: string) {
      const command = nativeCommand.call(this, name);
      if (
        command?.name !== "mcp" ||
        command.sourceInfo.source !== "builtin" ||
        command.sourceInfo.path !== "builtin:mcp"
      )
        return command;
      return {
        ...command,
        async handler(args, ctx) {
          if (ctx.mode !== "tui" || !ctx.hasUI)
            return command.handler(args, ctx);
          await prepare();
          return context.run(
            {
              manager: ctx.sessionManager,
              id: ctx.sessionManager.getSessionId(),
            },
            () => command.handler(args, ctx),
          );
        },
      } satisfies ResolvedCommand;
    }

    runner.getCommand = getCommand;
    runner.emit = emit;
    return observed;
  } catch {
    return;
  }
}
