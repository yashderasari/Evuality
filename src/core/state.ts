import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { Config } from "./config.js";
import { git, type Changes } from "./git.js";

// Session state (PLAN §8): `$(git rev-parse --git-dir)/evuality/stop-<session>.json`.

export type StopState = {
  failures: number;
  lastPassFingerprint: string | null;
  lastWarnFingerprint: string | null; // last pass that came with warnings…
  lastWarning: string | null; // …and the warning to repeat while nothing changes
  lastFailFingerprint: string | null; // last Stop that blocked: failing again unchanged yields instead of blocking
  lastFailFindings: string[] | null; // identities of the last block's findings (no line numbers), sorted
  sessionHead: string | null; // HEAD when the session started (SessionStart); never overwritten
  integrity: Record<string, string> | null; // file -> sha256 of harness + tool files at session start; never overwritten
};

const FRESH: StopState = { failures: 0, lastPassFingerprint: null, lastWarnFingerprint: null, lastWarning: null, lastFailFingerprint: null, lastFailFindings: null, sessionHead: null, integrity: null };
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const hashes = (v: unknown): Record<string, string> | null =>
  v && typeof v === "object" && Object.values(v).every((h) => typeof h === "string") ? (v as Record<string, string>) : null;
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export async function stateDir(root: string): Promise<string> {
  const dir = join((await git(root, ["rev-parse", "--absolute-git-dir"])).trim(), "evuality");
  mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * The git dir for `start`, found without spawning git (the guard must stay in-process): walk up to a `.git`
 * directory, or a `.git` file (worktrees, submodules) whose `gitdir:` line points at it. null outside a repo.
 */
export function gitDirSync(start: string): string | null {
  let dir = resolve(start);
  for (;;) {
    const p = join(dir, ".git");
    try {
      const st = statSync(p);
      if (st.isDirectory()) return p;
      const m = st.isFile() ? /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(p, "utf8")) : null;
      if (m?.[1]) return resolve(dir, m[1]);
    } catch {
      // no .git here: keep walking up
    }
    const up = dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

/** Same directory as stateDir(), without spawning git. null outside a repo. */
export function stateDirSync(root: string): string | null {
  const gitDir = gitDirSync(root);
  if (gitDir === null) return null;
  const dir = join(gitDir, "evuality");
  mkdirSync(dir, { recursive: true });
  return dir;
}

// Guard markers (§9.3 yield rule), empty files next to the session's state so the guard never rewrites the
// JSON Stop owns: `.guard` = the guard has run in this session; `.writes` = since the last Stop, the guard allowed
// a tool call that may change a file. Without `.guard`, Stop can't tell whether Claude tried a fix, so the yield
// falls back to the fingerprint rule alone.
const marker = (dir: string, sessionId: string, kind: "guard" | "writes") => sessionFile(dir, sessionId, kind);
export const guardRan = (dir: string, sessionId: string): boolean => existsSync(marker(dir, sessionId, "guard"));

/**
 * Stop's side: take the `.writes` marker by renaming it (one atomic step, so a guard write can't fall between a
 * check and a delete). Returns the taken file, or null if Claude recorded no possible write. A marker the guard
 * writes while Stop runs is a new file and stays for the next Stop.
 */
export function takeWrites(dir: string, sessionId: string): string | null {
  const taken = `${marker(dir, sessionId, "writes")}.${process.pid}.${Date.now()}.taken`;
  try {
    renameSync(marker(dir, sessionId, "writes"), taken);
    return taken;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}

/** Put the write signal back (Stop failed before deciding), so the attempt still counts next time. */
export const restoreWrites = (dir: string, sessionId: string): void => writeFileSync(marker(dir, sessionId, "writes"), "");

/** Guard side of the yield rule (§9.3): note that the guard runs in this session, and whether Claude may have changed a file. */
export function noteToolUse(root: string, sessionId: string | undefined, mayWrite: boolean): void {
  const dir = sessionId ? stateDirSync(root) : null;
  if (dir === null || !sessionId) return;
  writeFileSync(marker(dir, sessionId, "guard"), ""); // rewritten each call, so cleanOldState sees a live session
  if (mayWrite) writeFileSync(marker(dir, sessionId, "writes"), "");
}

/** Session ids become file names: anything outside [A-Za-z0-9_-] is hashed so it can't escape the directory. */
function sessionFile(dir: string, sessionId: string, ext = "json"): string {
  const safe = /^[\w-]{1,128}$/.test(sessionId) ? sessionId : createHash("sha256").update(sessionId).digest("hex");
  return join(dir, `stop-${safe}.${ext}`);
}

export function readState(dir: string, sessionId: string): StopState {
  try {
    const s = JSON.parse(readFileSync(sessionFile(dir, sessionId), "utf8")) as Partial<StopState>;
    return {
      failures: Number.isInteger(s.failures) && (s.failures ?? 0) >= 0 ? (s.failures ?? 0) : 0,
      lastPassFingerprint: str(s.lastPassFingerprint),
      lastWarnFingerprint: str(s.lastWarnFingerprint),
      lastWarning: str(s.lastWarning),
      lastFailFingerprint: str(s.lastFailFingerprint),
      lastFailFindings: Array.isArray(s.lastFailFindings) && s.lastFailFindings.every((k) => typeof k === "string") ? s.lastFailFindings : null,
      sessionHead: str(s.sessionHead),
      integrity: hashes(s.integrity),
    };
  } catch {
    return { ...FRESH }; // missing or corrupt: start over
  }
}

/** Merge `update` into the stored state and write atomically (temp file in the same directory, then rename). */
export function writeState(dir: string, sessionId: string, update: Partial<StopState>): StopState {
  const file = sessionFile(dir, sessionId);
  const next = { ...readState(dir, sessionId), ...update };
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(next));
  renameSync(tmp, file);
  return next;
}

/** Delete state files (and guard markers, stray temp files) older than 7 days. */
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
