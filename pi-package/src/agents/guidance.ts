import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { readOperatorFile, withOperatorDirectory } from "./operator-files.ts";

const filenames = {
	shared: "AGENTS.md", primary: "primary-behavior.md", secondary: "secondary-behavior.md",
} as const;
const MAX_BYTES = 8192;

type Role = "primary" | "secondary";
type GuidanceName = (typeof filenames)[keyof typeof filenames];
interface Layer { file: GuidanceName; content: string }
export interface Guidance { layers: readonly Layer[]; revision: string }

export function guidancePaths(home: string): string[] {
	return Object.values(filenames).map(name => join(home, ".pi", "harmony", name));
}

export function normalizeGuidance(text: string): string {
	return text.replaceAll("\r\n", "\n").trim();
}

function compose(role: Role, shared = "", behavior = ""): Guidance {
	const layers: Layer[] = [];
	if (shared && shared !== behavior) layers.push({ file: filenames.shared, content: shared });
	if (behavior) layers.push({ file: filenames[role], content: behavior });
	return { layers, revision: createHash("sha256").update(JSON.stringify([role, layers])).digest("hex") };
}

export async function loadGuidance(role: Role, home = homedir(), useBundled = true): Promise<Guidance> {
	if (process.platform !== "linux") return compose(role);
	const loaded = await withOperatorDirectory(home, [".pi", "harmony"], true, async dir => ({
		shared: await readOperatorFile(dir, filenames.shared, MAX_BYTES, true),
		behavior: await readOperatorFile(dir, filenames[role], MAX_BYTES, true),
	}));
	const layer = async (local: string | undefined, name: GuidanceName): Promise<string> =>
		normalizeGuidance(local ?? (useBundled ? await readFile(new URL("../../assets/guidance/" + name, import.meta.url), "utf8") : ""));
	const [shared, behavior] = await Promise.all([
		layer(loaded?.shared, filenames.shared),
		layer(loaded?.behavior, filenames[role]),
	]);
	return compose(role, shared, behavior);
}
