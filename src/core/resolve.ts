import { accessSync, constants, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { ExecResult } from "./exec.js";

// Target-repo tools (PLAN §3): resolved only from <root>/node_modules/.bin, never from the harness's own
// dependencies and never from PATH, so the repo's own tool versions are what run.

export type Resolved = { ok: true; argv: string[] } | { ok: false; reason: string };

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** Why a working directory can't be used, or null if it's fine. Checked before blaming a binary. */
export function badCwd(root: string): string | null {
  return isDir(root) ? null : `working directory does not exist or is not a directory: ${root}`;
}

/** `<root>/node_modules/.bin/<name>` if it exists and is executable. */
export function resolveBin(root: string, name: string): Resolved {
  const cwdProblem = badCwd(root);
  if (cwdProblem) return { ok: false, reason: cwdProblem };
  const bin = join(root, "node_modules", ".bin", name);
  try {
    accessSync(bin, constants.X_OK);
    return { ok: true, argv: [bin] };
  } catch {
    return { ok: false, reason: `${name} not found in node_modules/.bin. Install it in this repo (npm i -D ${name === "tsc" ? "typescript" : name}).` };
  }
}

/** package.json scripts, or {} when there's no readable package.json. */
export function scripts(root: string): Record<string, string> {
  try {
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { scripts?: unknown };
    return pkg.scripts && typeof pkg.scripts === "object" ? (pkg.scripts as Record<string, string>) : {};
  } catch {
    return {};
  }
}

/** A configured command, else `npm run --silent <script>` when package.json has that script, else null. */
export function scriptCommand(root: string, configured: string[] | null, script: string): string[] | null {
  if (configured) return configured;
  return script in scripts(root) ? ["npm", "run", "--silent", script] : null;
}

/** Turn an exec result that never produced usable output into a reason, or null if it ran to completion. */
export function execProblem(r: ExecResult, cwd: string, argv: string[], timeoutSec: number): string | null {
  const cmd = argv.join(" ");
  if (r.spawnError) return badCwd(cwd) ?? `could not start \`${cmd}\`: ${r.spawnError}`;
  if (r.timedOut) return `\`${cmd}\` timed out after ${timeoutSec}s`;
  if (r.truncated) return `\`${cmd}\` produced more than 10 MB of output; result not trusted`;
  return null;
}
