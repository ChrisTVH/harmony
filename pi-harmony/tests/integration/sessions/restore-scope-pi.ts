import assert from "node:assert/strict";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import { registerSessionRetention } from "../../../extensions/host/session-retention.ts";

export default function (pi: ExtensionAPI): void {
  // Reuse the real launcher's lease and restore command, without a second startup scan.
  const { restore } = registerSessionRetention({ ...pi, on: () => () => {} });
  pi.registerCommand("fixture-restore-scope", {
    description: "Simulate a superseded restore dialog",
    async handler(mode, ctx) {
      assert.ok(restore);
      const cancel = new AbortController();
      let selectCount = 0,
        confirmCount = 0,
        moved = false,
        signal: AbortSignal | undefined = cancel.signal;
      const initialOwner = ctx.sessionManager;
      const wrapped: ExtensionCommandContext = {
        ...ctx,
        get signal() {
          return signal;
        },
        get sessionManager() {
          return moved ? new Proxy(initialOwner, {}) : initialOwner;
        },
        ui: {
          ...ctx.ui,
          async select(_title, entries, options) {
            selectCount++;
            assert.ok(options?.signal);
            if (mode === "cancel-select") {
              cancel.abort();
              signal = undefined;
              assert.ok(options.signal.aborted);
            }
            return entries[0];
          },
          async confirm(_title, _body, options) {
            confirmCount++;
            assert.ok(options?.signal);
            if (mode === "change-owner") moved = true;
            else {
              cancel.abort();
              signal = undefined;
              assert.ok(options.signal.aborted);
            }
            return true;
          },
        },
      };
      await restore(wrapped);
      assert.equal(selectCount, 1);
      assert.equal(confirmCount, mode === "cancel-select" ? 0 : 1);
      ctx.ui.notify("RESTORE_SCOPE_CHECKED " + mode, "info");
    },
  });
}
