import { bindTranscript } from "./presentation-binding.ts";
import { Container, type Component, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { formatWelcomeNotice, type WelcomeFrame } from "../components/welcome-resources.ts";

export type WelcomeNoticeLayout = WelcomeFrame & { expanded: boolean };
type Transcript = Pick<Container, "children" | "render" | "handleMouse">;

/** Pi renders status, warning and error notifications as passive text in the
 * transcript. Use those same components and styles, not message allowlists. */
export function bindWelcomeNotices(chat: Transcript, geometry: (columns: number) => WelcomeNoticeLayout | undefined): (() => void) | undefined {
	const projection = new Container();
	const originalRender = chat.render;
	const originalMouse = chat.handleMouse;
	let projected = false;
	const render = (columns: number): readonly string[] => {
		const layout = geometry(columns);
		projected = Boolean(layout);
		if (!layout) return originalRender.call(chat, columns);
		projection.children = chat.children.map(component => {
			// Leave interactive/custom UI, messages, images and tool renderers intact.
			if (component.handleMouse || component.handleInput) return component;
			const kind = component.constructor.name;
			if (kind !== "Text" && kind !== "ThemedText" && kind !== "Markdown" && kind !== "DynamicBorder") return component;
			const candidate = (component as Component & { paddingX?: unknown }).paddingX;
			const padding = (kind === "Text" || kind === "ThemedText") && typeof candidate === "number" &&
				Number.isInteger(candidate) && candidate >= 0 ? Math.min(candidate, 8) : 0;
			return {
				render: () => formatWelcomeNotice(component.render(layout.width + padding * 2), layout, columns, padding,
					layout.expanded || kind === "Markdown" || kind === "DynamicBorder"),
				invalidate: () => component.invalidate(),
			};
		});
		return projection.render(columns);
	};
	const mouse = (event: TuiMouseEvent) => projected ? projection.handleMouse(event) : originalMouse.call(chat, event);
	return bindTranscript(chat, render, mouse);
}
