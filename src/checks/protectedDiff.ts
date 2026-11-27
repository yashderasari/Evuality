import picomatch from "picomatch";
import type { Config } from "../core/config.js";
import type { Changes } from "../core/git.js";

/**
 * Protected paths in the changed set (PLAN §9.3). A warning, never a failure: the user may have changed them.
 * This is the backstop for whatever the Bash guard missed (scripts, `node -e`, globs).
 */
export function protectedChanges(changes: Changes, config: Config): string | null {
  const nocase = process.platform === "darwin";
  const isProtected = picomatch(config.protectedPaths, { dot: true, nocase });
  const hit = [
    ...changes.changed.filter((p) => isProtected(p)),
    ...changes.deleted.filter((p) => isProtected(p)).map((p) => `${p} (deleted)`),
  ];
  if (hit.length === 0) return null;
  return `Protected files changed since ${changes.base.via}: ${hit.join(", ")}. Review these diffs: the harness can't tell who changed them.`;
}
