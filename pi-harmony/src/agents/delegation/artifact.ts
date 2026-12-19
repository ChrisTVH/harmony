import { createHash } from "node:crypto";
import { parsePatchSyntax } from "../../patch/schema.ts";

export const MAX_PROPOSAL_BYTES = 4096;

export interface EvidenceFile {
  path: string;
  text: string;
  disclose?: false;
}

export interface Candidate {
  readonly id: string;
  readonly patch: string;
  readonly resources: readonly string[];
  readonly base: string;
}

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function evidenceRevision(files: readonly EvidenceFile[]): string {
  return digest(
    files.map(({ path, text, disclose }, index) => [
      index + 1,
      path,
      text,
      disclose !== false,
    ]),
  );
}

export function exactSecondaryPath(path: string): boolean {
  return (
    Buffer.byteLength(path) <= 512 &&
    !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(path) &&
    path
      .split("/")
      .every(
        (part) =>
          part !== "" &&
          part !== "." &&
          part !== ".." &&
          part.toLowerCase() !== ".git",
      )
  );
}

export function exactSecondaryPngPath(path: string): boolean {
  return (
    exactSecondaryPath(path) &&
    path.endsWith(".png") &&
    !/[\\*?[\]{}]/u.test(path)
  );
}

export function proposalText(patch: string): boolean {
  return (
    patch.length > 0 &&
    Buffer.byteLength(patch) <= MAX_PROPOSAL_BYTES &&
    !/(?![\t\n\r])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(patch)
  );
}

export function sealCandidate(
  patch: string,
  syntax: unknown,
  targets: readonly string[],
  base: string,
  origin: string,
): Candidate {
  if (!proposalText(patch)) throw new Error("Invalid proposal text.");
  const allowed = new Set(targets);
  const resources = new Set<string>();
  const add = (path: string, mayCreateParents = false): void => {
    if (!exactSecondaryPath(path) || !allowed.has(path))
      throw new Error("Proposal exceeds its approved target scope.");
    resources.add(path);
    if (mayCreateParents) {
      for (let i = path.indexOf("/"); i !== -1; i = path.indexOf("/", i + 1)) {
        const parent = path.slice(0, i);
        if (!allowed.has(parent))
          throw new Error("A potential new directory was not approved.");
        resources.add(parent);
      }
    }
  };
  const { operations } = parsePatchSyntax(syntax);
  if (!operations.length)
    throw new Error("The proposal contains no operations.");
  for (const operation of operations) {
    add(operation.path, operation.kind === "add");
    if (operation.kind === "move") add(operation.to, true);
  }
  const ordered = Object.freeze([...resources].sort());
  return Object.freeze({
    id: digest(["harmony-secondary-proposal-v1", origin, base, ordered, patch]),
    patch,
    resources: ordered,
    base,
  });
}

export function reviewRevision(candidate: Candidate, evidence: string): string {
  return digest(["harmony-secondary-text-review-v1", candidate.id, evidence]);
}
