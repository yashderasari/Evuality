import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "./config.js";
import { git, type Changes } from "./git.js";

// Session state (PLAN §8): `$(git rev-parse --git-dir)/evuality/stop-<session>.json`.

export type StopState = {
  failures: number;
  lastPassFingerprint: string | null;
  lastWarnFingerprint: string | null; // last pass that came with warnings…
  lastWarning: string | null; // …and the warning to repeat while nothing changes
  lastFailFingerprint: string | null; // last Stop that blocked: failing again unchanged yields instead of blocking
  sessionHead: string | null; // HEAD when the session started (SessionStart); never overwritten
  integrity: Record<string, string> | null; // file -> sha256 of harness + tool files at session start; never overwritten
};

const FRESH: StopState = { failures: 0, lastPassFingerprint: null, lastWarnFingerprint: null, lastWarning: null, lastFailFingerprint: null, sessionHead: null, integrity: null };
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const hashes = (v: unknown): Record<string, string> | null =>
  v && typeof v === "object" && Object.values(v).every((h) => typeof h === "string") ? (v as Record<string, string>) : null;
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export async function stateDir(root: string): Promise<string> {
  const dir = join((await git(root, ["rev-parse", "--absolute-git-dir"])).trim(), "evuality");
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** Session ids become file names: anything outside [A-Za-z0-9_-] is hashed so it can't escape the directory. */
function stateFile(dir: string, sessionId: string): string {
  const safe = /^[\w-]{1,128}$/.test(sessionId) ? sessionId : createHash("sha256").update(sessionId).digest("hex");
  return join(dir, `stop-${safe}.json`);
}

export function readState(dir: string, sessionId: string): StopState {
  try {
    const s = JSON.parse(readFileSync(stateFile(dir, sessionId), "utf8")) as Partial<StopState>;
    return {
      failures: Number.isInteger(s.failures) && (s.failures ?? 0) >= 0 ? (s.failures ?? 0) : 0,
      lastPassFingerprint: str(s.lastPassFingerprint),
      lastWarnFingerprint: str(s.lastWarnFingerprint),
      lastWarning: str(s.lastWarning),
      lastFailFingerprint: str(s.lastFailFingerprint),
      sessionHead: str(s.sessionHead),
      integrity: hashes(s.integrity),
    };
  } catch {
    return { ...FRESH }; // missing or corrupt: start over
  }
}

/** Merge `update` into the stored state and write atomically (temp file in the same directory, then rename). */
export function writeState(dir: string, sessionId: string, update: Partial<StopState>): StopState {
  const file = stateFile(dir, sessionId);
  const next = { ...readState(dir, sessionId), ...update };
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(next));
  renameSync(tmp, file);
  return next;
}

/** Delete state files (and stray temp files) older than 7 days. */
export function cleanOldState(dir: string, now = Date.now()): void {
  for (const name of readdirSync(dir)) {
    if (!name.startsWith("stop-")) continue;
    const p = join(dir, name);
    try {
      if (now - statSync(p).mtimeMs > MAX_AGE_MS) unlinkSync(p);
    } catch {
      // raced with another session; fine
    }
  }
}

/**
 * SHA256 over base SHA, `git diff <base>`, path + contents of every untracked changed file, the resolved config,
 * and `tools` (which commands would run), so installing a missing tool invalidates a remembered warning.
 * null when the diff is too large to hash reliably: then checks always run.
 */
export async function fingerprint(root: string, changes: Changes, config: Config, tools = ""): Promise<string | null> {
  let diff: string;
  try {
    diff = await git(root, ["diff", "--no-color", "--no-ext-diff", "--relative", "--binary", changes.base.sha]);
  } catch {
    return null;
  }
  const h = createHash("sha256").update(`base\0${changes.base.sha}\0diff\0${diff}\0`);
  for (const f of changes.changed.filter((f) => changes.untracked.has(f))) {
    h.update(`untracked\0${f}\0`).update(readFileSync(join(root, f))).update("\0");
  }
  return h.update(`config\0${JSON.stringify(config)}\0tools\0${tools}`).digest("hex");
}
