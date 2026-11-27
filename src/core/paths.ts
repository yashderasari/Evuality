import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

/** Realpath of the longest existing prefix, so symlinks and /var vs /private/var resolve the same way. */
function realish(abs: string): string {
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

/** Repo-relative POSIX path, or null if outside the project (or the root itself). */
export function toRepoPath(p: string, root: string): string | null {
  const rel = relative(realish(resolve(root)), realish(resolve(root, p)));
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return null;
  return rel.split(sep).join("/");
}
