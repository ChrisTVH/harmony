import assert from "node:assert/strict";
import { jest, test } from "bun:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { startupProgressLine } from "../../../src/tui/components/startup-progress.ts";
import { bindStartupPresentation } from "../../../src/tui/host/startup-presentation.ts";

test("first paint omits only Pi's built-in chrome, not startup dialogs or Harmony components", async () => {
  class Host {
    builtInHeader?: { render(width: number): string[] };
    footer = { render: (_width: number) => ["native footer"] };
    headerContainer = {
      render: (width: number) => [
        ...(this.builtInHeader?.render(width) ?? []),
        "startup dialog",
      ],
    };
    ui = { requestRender: () => this.redraws++ };
    redraws = 0;
    async init() {
      this.builtInHeader = { render: () => ["native logo"] };
      assert.deepEqual(this.headerContainer.render(80), ["startup dialog"]);
      assert.deepEqual(this.footer.render(80), []);
      await Promise.resolve();
      assert.deepEqual(this.headerContainer.render(80), ["startup dialog"]);
      assert.deepEqual(
        this.builtInHeader.render(80),
        ["native logo"],
        "native component is not permanently patched",
      );
    }
  }
  const restore = bindStartupPresentation(Host.prototype);
  assert.ok(restore);
  try {
    assert.equal(bindStartupPresentation(Host.prototype), undefined);
    const host = new Host();
    await host.init();
    assert.deepEqual(host.headerContainer.render(80), [
      "native logo",
      "startup dialog",
    ]);
    assert.deepEqual(host.footer.render(80), ["native footer"]);
    assert.equal(host.redraws, 1);
  } finally {
    restore();
  }
});

test("startup restores both native renderers even when initialization fails", async () => {
  const failure = new Error("fixture initialization failure");
  class Host {
    builtInHeader = { render: (_width: number) => ["native logo"] };
    footer = { render: (_width: number) => ["native footer"] };
    headerContainer = {
      render: (width: number) => this.builtInHeader.render(width),
    };
    async init() {
      assert.deepEqual(this.headerContainer.render(80), []);
      assert.deepEqual(this.footer.render(80), []);
      throw failure;
    }
  }
  const restore = bindStartupPresentation(Host.prototype);
  assert.ok(restore);
  try {
    const host = new Host();
    await assert.rejects(host.init(), { message: failure.message });
    assert.deepEqual(host.headerContainer.render(80), ["native logo"]);
    assert.deepEqual(host.footer.render(80), ["native footer"]);
  } finally {
    restore();
  }
});

test("progress row fits narrow terminals and moves without claiming a percentage", () => {
  for (const width of [0, 1, 18, 24, 40, 100]) {
    assert.ok(visibleWidth(startupProgressLine(width, 0)) <= width);
  }
  const row = startupProgressLine(60, 0);
  assert.match(row, /Iniciando Harmony…/u);
  assert.notEqual(row, startupProgressLine(60, 1));
  assert.doesNotMatch(row, /%/u);
});

test("slow startup animates after 200 ms and yields to dialogs, overlays and custom chrome", async () => {
  const finished = Promise.withResolvers<void>();
  class Host {
    footer = { render: (_width: number) => ["native footer"] };
    headerContainer = { render: (_width: number): string[] => [] };
    extensionDialogs: unknown[] = [];
    overlay = false;
    activeSelectorToken?: object;
    customHeader?: { render(width: number): string[] };
    repaints = 0;
    ui = {
      hasOverlay: () => this.overlay,
      requestRender: () => {
        this.repaints++;
      },
    };
    init() {
      return finished.promise;
    }
  }
  jest.useFakeTimers();
  const restore = bindStartupPresentation(Host.prototype);
  assert.ok(restore);
  try {
    const host = new Host();
    const opening = host.init();
    const paint = () => host.headerContainer.render(70);
    jest.advanceTimersByTime(199);
    assert.deepEqual(paint(), []);
    jest.advanceTimersByTime(1);
    const first = paint();
    assert.match(first.join(""), /Iniciando Harmony…/u);
    jest.advanceTimersByTime(90);
    assert.notDeepEqual(paint(), first);

    host.extensionDialogs.push({});
    assert.deepEqual(paint(), []);
    const repaints = host.repaints;
    jest.advanceTimersByTime(500);
    assert.equal(
      host.repaints,
      repaints,
      "a dialog should not be repainted by the progress timer",
    );
    host.extensionDialogs.pop();
    host.overlay = true;
    assert.deepEqual(paint(), []);
    host.overlay = false;
    host.activeSelectorToken = {};
    assert.deepEqual(paint(), []);
    host.activeSelectorToken = undefined;
    host.customHeader = { render: () => ["Harmony"] };
    assert.deepEqual(paint(), []);
    host.customHeader = undefined;
    assert.match(paint().join(""), /Iniciando Harmony…/u);

    finished.resolve();
    await opening;
    assert.deepEqual(paint(), []);
    assert.deepEqual(host.footer.render(70), ["native footer"]);
    assert.equal(jest.getTimerCount(), 0);
  } finally {
    restore();
    jest.useRealTimers();
  }
});

test("a fast startup cancels the delay without rendering progress", async () => {
  class Host {
    headerContainer = { render: (_width: number): string[] => [] };
    footer = { render: (_width: number): string[] => [] };
    extensionDialogs = [];
    ui = { hasOverlay: () => false, requestRender: () => {} };
    async init() {}
  }
  jest.useFakeTimers();
  const restore = bindStartupPresentation(Host.prototype);
  assert.ok(restore);
  try {
    const host = new Host();
    await host.init();
    jest.advanceTimersByTime(500);
    assert.deepEqual(host.headerContainer.render(70), []);
    assert.equal(jest.getTimerCount(), 0);
  } finally {
    restore();
    jest.useRealTimers();
  }
});

test("a slow session replacement suppresses the reattached native UI and restores it if cancelled", async () => {
  const replacement = Promise.withResolvers<void>();
  class Host {
    builtInHeader = { render: (_width: number) => ["native logo"] };
    footer = { render: (_width: number) => ["native footer"] };
    headerContainer = {
      render: (width: number) => this.builtInHeader.render(width),
    };
    extensionDialogs = [];
    ui = { hasOverlay: () => false, requestRender: () => {} };
    async init() {}
    runtimeHost = {
      newSession: async () => {
        assert.deepEqual(this.headerContainer.render(80), []);
        assert.deepEqual(this.footer.render(80), []);
        await replacement.promise;
        return { cancelled: true };
      },
    };
  }
  jest.useFakeTimers();
  const restore = bindStartupPresentation(Host.prototype);
  assert.ok(restore);
  try {
    const host = new Host();
    await host.init();
    const switching = host.runtimeHost.newSession();
    jest.advanceTimersByTime(200);
    assert.match(
      host.headerContainer.render(80).join(""),
      /Cambiando de sesión…/u,
    );
    replacement.resolve();
    assert.deepEqual(await switching, { cancelled: true });
    assert.deepEqual(host.headerContainer.render(80), ["native logo"]);
    assert.deepEqual(host.footer.render(80), ["native footer"]);
    assert.equal(jest.getTimerCount(), 0);
  } finally {
    restore();
    jest.useRealTimers();
  }
});
