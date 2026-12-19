import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const envPath = (name: string) =>
  process.env[name] ? resolve(process.env[name]) : undefined;

export const piCli = envPath("HARMONY_PI_CLI");
export const harmonyBin =
  envPath("HARMONY_BIN") ??
  fileURLToPath(new URL("../../../target/debug/harmony", import.meta.url));
export const searchFixtureBin =
  envPath("HARMONY_WEBSEARCH_FIXTURE_BIN") ??
  fileURLToPath(
    new URL(
      "../../../target/debug/examples/websearch_fixture",
      import.meta.url,
    ),
  );
