import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { delimiter, isAbsolute } from "node:path";
import { parsePreferences, type PreferenceSnapshot } from "./schema.ts";

const MAX_OUTPUT = 32_768;

export async function loadPreferences(initialize = false): Promise<PreferenceSnapshot> {
	const binary = process.env.HARMONY_BIN;
	const home = homedir();
	const path = (process.env.PATH ?? "").split(delimiter).filter(isAbsolute).join(delimiter) || "/usr/bin:/bin";
	if (!isAbsolute(home) || (binary !== undefined && !isAbsolute(binary))) return parsePreferences(undefined);
	try {
		return await new Promise(resolve => {
			const child = spawn(binary ?? "harmony", [initialize ? "--operator-init-preferences" : "--operator-preferences"], {
				cwd: "/", env: { HOME: home, PATH: path }, stdio: ["ignore", "pipe", "ignore"],
				signal: AbortSignal.timeout(3000), killSignal: "SIGKILL",
			});
			let bytes = 0;
			const chunks: Buffer[] = [];
			child.once("error", () => resolve(parsePreferences(undefined)));
			child.stdout.on("data", (chunk: Buffer) => {
				bytes += chunk.length;
				if (bytes > MAX_OUTPUT) child.kill("SIGKILL");
				else chunks.push(chunk);
			});
			child.once("close", code => {
				if (code !== 0 || bytes > MAX_OUTPUT) { resolve(parsePreferences(undefined)); return; }
				try {
					const raw: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
					resolve(parsePreferences(raw));
				} catch { resolve(parsePreferences(undefined)); }
			});
		});
	} catch { return parsePreferences(undefined); }
}
