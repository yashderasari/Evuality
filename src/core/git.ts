import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join } from "node:path";
import picomatch from "picomatch";
import type { Config } from "./config.js";
import { exec } from "./exec.js";

// Changed files (PLAN §7). All paths are relative to the project root (`--relative`), POSIX, split on NUL.

const GIT_TIMEOUT_MS = 30_000;
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904"; // `git hash-object -t tree /dev/null`

export class NotARepo extends Error {}

/** Run git in root; returns stdout. Throws on any failure (a broken git must not silently pass the gate). */
export async function git(root: string, args: string[]): Promise<string> {
  const r = await exec("git", ["-c", "core.quotepath=off", ...args], { cwd: root, timeoutMs: GIT_TIMEOUT_MS });
  if (r.code === 0 && !r.truncated) return r.stdout;
  if (/not a git repository/i.test(r.stderr)) throw new NotARepo(r.stderr.trim());
  const why = r.spawnError ?? (r.timedOut ? "timed out" : r.truncated ? "output over 10 MB" : r.stderr.trim() || `exit ${r.code}`);
  throw new Error(`git ${args.join(" ")} failed: ${why}`);
}

const tryGit = (root: string, args: string[]) => git(root, args).then((s) => s.trim(), () => null);

export type Base = { sha: string; via: string }; // via: what it was resolved from, for doctor

/** merge-base with origin/<base>, then <base>, then master, then HEAD; a repo with no commits diffs against the empty tree. */
export async function resolveBase(root: string, baseBranch: string): Promise<Base> {
  for (const ref of [`origin/${baseBranch}`, baseBranch, "master"]) {
    const sha = await tryGit(root, ["merge-base", "HEAD", ref]);
    if (sha) return { sha, via: `merge-base HEAD ${ref}` };
  }
  const head = await tryGit(root, ["rev-parse", "--verify", "-q", "HEAD"]);
  return head ? { sha: head, via: "HEAD" } : { sha: EMPTY_TREE, via: "empty tree (no commits yet)" };
}

export type Changes = {
  base: Base;
  sourceFiles: string[]; // changed, existing, source extension, not ignored, not tests
  testFiles: string[];
  changed: string[]; // every added/modified/renamed/untracked path, any extension (protectedDiff)
  deleted: string[];
  untracked: Set<string>;
};

const nulSplit = (s: string) => s.split("\0").filter((x) => x !== "");

/**
 * The older of the computed base and the session's starting HEAD (their merge-base), so commits made during the
 * session stay in the diff even on the base branch itself. A start commit that no longer exists is ignored.
 */
export async function sessionBase(root: string, base: Base, sessionHead: string | null): Promise<Base> {
  if (!sessionHead || base.sha === EMPTY_TREE) return base;
  const older = await tryGit(root, ["merge-base", base.sha, sessionHead]);
  return older && older !== base.sha ? { sha: older, via: `session start (${sessionHead.slice(0, 12)})` } : base;
}

/** null when root isn't inside a git repo (every hook then exits 0). */
export async function changedFiles(root: string, config: Config, sessionHead: string | null = null): Promise<Changes | null> {
  try {
    await git(root, ["rev-parse", "--is-inside-work-tree"]);
  } catch (e) {
    if (e instanceof NotARepo) return null;
    throw e;
  }
  const base = await sessionBase(root, await resolveBase(root, config.baseBranch), sessionHead);
  const [status, others] = await Promise.all([
    git(root, ["diff", "--name-status", "-z", "--relative", "--no-ext-diff", base.sha]),
    git(root, ["ls-files", "--others", "--exclude-standard", "-z"]),
  ]);
  const { changed: tracked, deleted } = parseNameStatus(status);
  const untracked = new Set(nulSplit(others));
  const changed = [...new Set([...tracked, ...untracked])].filter((p) => isFile(join(root, p))).sort();

  return { base, ...classify(changed, config), changed, deleted, untracked };
}

/** Keep paths with a source extension that aren't ignored, split into source and test files. */
export function classify(paths: string[], config: Config): { sourceFiles: string[]; testFiles: string[] } {
  const ignored = picomatch(config.ignore, { dot: true });
  const isTest = picomatch(config.testGlobs, { dot: true });
  const code = paths.filter((p) => config.sourceExtensions.includes(extname(p)) && !ignored(p));
  return { sourceFiles: code.filter((p) => !isTest(p)), testFiles: code.filter((p) => isTest(p)) };
}

/** Every tracked and untracked (not ignored) file under root that exists: for `evuality check --all`. */
export async function allFiles(root: string): Promise<string[]> {
  const out = await git(root, ["ls-files", "--cached", "--others", "--exclude-standard", "-z"]);
  return [...new Set(nulSplit(out))].filter((p) => isFile(join(root, p))).sort();
}

/** `--name-status -z`: "M\0path\0", "R100\0old\0new\0", "D\0path\0". */
export function parseNameStatus(out: string): { changed: string[]; deleted: string[] } {
  const parts = nulSplit(out);
  const changed: string[] = [];
  const deleted: string[] = [];
  for (let i = 0; i < parts.length; ) {
    const status = parts[i++] ?? "";
    if (status.startsWith("R") || status.startsWith("C")) {
      i++; // old path
      changed.push(parts[i++] ?? "");
    } else if (status.startsWith("D")) {
      deleted.push(parts[i++] ?? "");
    } else {
      changed.push(parts[i++] ?? ""); // A, M, T
    }
  }
  return { changed: changed.filter(Boolean), deleted: deleted.filter(Boolean) };
}

function isFile(p: string): boolean {
  return existsSync(p) && statSync(p).isFile();
}

export type AddedLine = { line: number; text: string };

/** Lines added since base: parsed from one rename-aware `git diff -U0`; untracked files count in full. */
export async function addedLines(root: string, base: string, files: string[], untracked: Set<string>): Promise<Map<string, AddedLine[]>> {
  const out = new Map<string, AddedLine[]>();
  const tracked = new Set(files.filter((f) => !untracked.has(f)));
  if (tracked.size > 0) {
    // No pathspec: rename detection needs the old path in scope too, so a renamed file's old lines aren't "added".
    const diff = await git(root, ["diff", "-U0", "-M", "--no-color", "--no-ext-diff", "--relative", "--no-prefix", base]);
    for (const [file, lines] of parseAddedLines(diff)) if (tracked.has(file)) out.set(file, lines);
  }
  for (const f of files.filter((f) => untracked.has(f))) {
    out.set(f, readFileSync(join(root, f), "utf8").split("\n").map((text, i) => ({ line: i + 1, text })));
  }
  return out;
}

/** Parse `git diff -U0 --no-prefix` output into added lines per new path. */
export function parseAddedLines(diff: string): Map<string, AddedLine[]> {
  const out = new Map<string, AddedLine[]>();
  let file: string | null = null;
  let inHeader = false; // `+++` only means a path between `diff --git` and the first `@@`
  let next = 0;
  for (const raw of diff.split("\n")) {
    if (raw.startsWith("diff --git ")) {
      inHeader = true;
      file = null;
    } else if (inHeader && raw.startsWith("+++ ")) {
      file = unquote(raw.slice(4).replace(/\t$/, ""));
      if (file === "/dev/null") file = null;
    } else if (raw.startsWith("@@")) {
      inHeader = false;
      next = Number(/\+(\d+)/.exec(raw)?.[1] ?? 0);
    } else if (!inHeader && file !== null && raw.startsWith("+")) {
      const list = out.get(file) ?? [];
      list.push({ line: next++, text: raw.slice(1) });
      out.set(file, list);
    }
  }
  return out;
}

/** git quotes paths with `"`, `\` or control characters (core.quotepath=off leaves UTF-8 alone). */
function unquote(p: string): string {
  if (!p.startsWith('"')) return p;
  try {
    return JSON.parse(p) as string;
  } catch {
    return p.slice(1, -1);
  }
}
