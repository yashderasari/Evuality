import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

/** Realpath of the longest existing prefix, so symlinks and /var vs /private/var resolve the same way. */
export function realish(abs: string): string {
  const tail: string[] = [];
  for (let head = abs; ; head = dirname(head)) {
    try {
      return join(realpathSync(head), ...tail.reverse());
    } catch {
      if (dirname(head) === head) return abs;
      tail.push(basename(head));
    }
  }
}

const inside = (rel: string): string | null => (rel === "" || rel.startsWith("..") || isAbsolute(rel) ? null : rel.split(sep).join("/"));

/** Repo-relative POSIX path of the real file (symlinks resolved), or null if outside the project (or the root itself). */
export function toRepoPath(p: string, root: string): string | null {
  return inside(relative(realish(resolve(root)), realish(resolve(root, p))));
}

/**
 * Every repo-relative name a path goes by: as written (against the root and against the root's real path, for
 * /var vs /private/var), and with symlinks resolved. A symlinked `node_modules/evuality` resolves outside the
 * project, so only the as-written name shows it's inside a protected folder; a symlink *to* a protected file
 * only shows up resolved. Checks that protect paths must match any of them.
 */
export function repoPathCandidates(p: string, root: string): string[] {
  const abs = resolve(root, p);
  const names = [inside(relative(resolve(root), abs)), inside(relative(realish(resolve(root)), abs)), toRepoPath(p, root)];
  return [...new Set(names.filter((n): n is string => n !== null))];
}
