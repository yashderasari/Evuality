import { createHash } from "node:crypto";
import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Integrity snapshot (PLAN §9.4): SessionStart hashes the harness's own code and the real files behind the
// target repo's tool binaries; Stop warns if any changed or disappeared during the session. Editing these
// switches the gate off, and the Bash guard is best effort, so this is the backstop.

export const TOOL_BINS = ["tsc", "vitest", "jest", "knip", "jscpd"] as const;

/** This harness's dist/**\/*.js (this file lives in dist/core/). Running from src/ (tests) finds no .js. */
export function harnessFiles(dir = dirname(dirname(fileURLToPath(import.meta.url)))): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (entry.isFile() && entry.name.endsWith(".js")) out.push(join(entry.parentPath, entry.name));
  }
  return out.sort();
}

/** The real files behind <root>/node_modules/.bin/{tsc,vitest,jest,knip,jscpd}, for those that exist. */
export function toolFiles(root: string): string[] {
  return TOOL_BINS.flatMap((name) => {
    try {
      return [realpathSync(join(root, "node_modules", ".bin", name))];
    } catch {
      return [];
    }
  });
}

function hash(file: string): string | null {
  try {
    return createHash("sha256").update(readFileSync(file)).digest("hex");
  } catch {
    return null;
  }
}

export function snapshot(files: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of files) {
    const h = hash(f);
    if (h !== null) out[f] = h;
  }
  return out;
}

/** A warning naming every recorded file that changed or disappeared, or null if all match. */
export function integrityWarning(recorded: Record<string, string>): string | null {
  const bad = Object.entries(recorded).flatMap(([file, h]) => {
    const now = hash(file);
    return now === h ? [] : [`${file} (${now === null ? "disappeared" : "changed"})`];
  });
  if (bad.length === 0) return null;
  return `Harness or tool files changed since this session started: ${bad.join(", ")}. The quality gate may have been tampered with; review the change and reinstall (npm ci) if you didn't make it.`;
}
