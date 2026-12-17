import assert from "node:assert/strict";
import { test } from "bun:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { formBody, formFields, formWidth, renderForm } from "../../../src/tui/components/form-frame.ts";
import { pagedChoice } from "../../../src/tui/components/paged-choice.ts";

test("shared frame stays within terminal width and uses its caller's section", () => {
	const theme = { fg: (_color: string, value: string) => value };
	for (const columns of [28, 42, 86, 120]) {
		const width = formWidth(columns);
		const body = formFields(theme, [{ label: "Destination", value: "Servicio 文 " + "á".repeat(72) }], width);
		const lines = renderForm(theme, width, {
			section: "Example", title: "Review destination", kind: "Review", body,
			hints: "Enter  Next · ← Back · Esc  Cancel",
		});
		assert.ok(lines.every(line => visibleWidth(line) === width));
		assert.match(lines.join("\n"), /Example · Review/);
		assert.doesNotMatch(lines.join("\n"), /Secret/);
		assert.ok(formBody("文".repeat(40), width).every(line => visibleWidth(line) <= width - 4));
	}
});

test("paged choice offers reusable approval only on the last displayed page", async () => {
	const signal = new AbortController().signal;
	const choices = ["Next page", "Previous page", "Next page", "Remember"];
	let shown = 0;
	const result = await pagedChoice({
		async select(title, options, settings) {
			assert.equal(settings?.signal, signal);
			assert.match(title, /Review \([12]\/2\)/);
			assert.equal(options.includes("Remember"), ++shown % 2 === 0);
			return choices.shift();
		},
	}, "Review", Array.from({ length: 9 }, (_, index) => "Line " + index).join("\n"), "Allow", signal, "Remember");
	assert.equal(result, "remember");
	assert.equal(shown, 4);
});

test("masked input cannot submit while hidden and discards pasted text on cancellation", async () => {
	const { readMaskedInput } = await import("../../../src/tui/components/masked-input.ts");
	const { promise, resolve } = Promise.withResolvers<Uint8Array | undefined>();
	const dimensions = { rows: 24 };
	const abort = new AbortController();
	let component!: { render(width: number): string[]; handleInput(value: string): void; dispose(): void };
	const ctx = {
		ui: { custom(factory: (...args: unknown[]) => typeof component) {
			component = factory({ terminal: dimensions }, { fg: (_color: string, text: string) => text }, {
				matches: (key: string, binding: string) => key === "\r" && binding === "tui.input.submit",
				getKeys: () => [],
			}, resolve);
			return promise;
		} },
	} as unknown as Parameters<typeof readMaskedInput>[0];
	const outcome = readMaskedInput(ctx, abort.signal, {
		section: "Fixture", title: "Private input", lines: [], limit: 32,
	});
	assert.match(component.render(20).join("\n"), /Enlarge terminal/);
	component.handleInput("\x1b[200~never-accepted\x1b[201~");
	assert.match(component.render(60).join("\n"), /_{12}/);
	component.handleInput("\x1b[200~fictional-é\x1b[201~");
	const lines = component.render(60).join("\n");
	assert.match(lines, /•+/u);
	assert.ok(!lines.includes("fictional-é"));
	dimensions.rows = 3;
	assert.match(component.render(60).join("\n"), /Enlarge terminal/);
	component.handleInput("\r");
	abort.abort();
	assert.equal(await outcome, undefined);
	component.dispose();
});

test("binary confirmation defaults to No and requires a visible, explicit Yes", async () => {
	const { confirmYesNo } = await import("../../../src/tui/components/confirm-yes-no.ts");
	for (const mode of ["default", "yes", "hidden", "escape", "disposed"]) {
		const { promise, resolve } = Promise.withResolvers<boolean>();
		let component!: { render(width: number): string[]; handleInput(value: string): void; dispose(): void };
		const ui = {
			custom(factory: (...args: unknown[]) => typeof component) {
				component = factory({ terminal: { rows: 26 }, requestRender() {} }, { fg: (_: string, v: string) => v }, {
					matches: (key: string, binding: string) =>
						(key === "\r" && binding === "tui.select.confirm") || (key === "\x1b" && binding === "tui.select.cancel"),
				}, resolve);
				return promise;
			},
		} as unknown as Parameters<typeof confirmYesNo>[0];
		const result = confirmYesNo(ui, "Delete fixture?", [{ label: "ID", value: "fake" }]);
		const lines = component.render(mode === "hidden" ? 15 : 60).join("\n");
		if (mode === "hidden") {
			assert.match(lines, /Enlarge/);
			component.handleInput("\x1b[C");
			component.handleInput("\r");
			component.handleInput("\x1b");
		} else {
			assert.match(lines, /\[ No \]/);
			if (mode === "yes" || mode === "escape" || mode === "disposed") component.handleInput("\x1b[C");
			if (mode === "disposed") component.dispose();
			component.handleInput(mode === "escape" ? "\x1b" : "\r");
		}
		assert.equal(await result, mode === "yes");
	}
});
