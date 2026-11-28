import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { protectedChanges } from "./checks/protectedDiff.js";
import { runChecks, tally, type NamedResult } from "./checks/run.js";
import { readBaseline } from "./core/baseline.js";
import { loadConfigOrDefaults } from "./core/config.js";
import { allFiles, changedFiles, classify, type Changes } from "./core/git.js";
import { toRepoPath } from "./core/paths.js";
import { formatFindings } from "./core/report.js";

// `evuality check [--all] [--files a b …]` (PLAN §14): the Stop checks without hook I/O, state or the retry
// counter. Prints every result and every finding; exit 1 when anything fails.

type Scope = { mode: "changed" } | { mode: "all" } | { mode: "files"; files: string[] };

export function parseCheckArgs(argv: string[]): Scope | { error: string } {
  if (argv.length === 0) return { mode: "changed" };
  if (argv.length === 1 && argv[0] === "--all") return { mode: "all" };
  if (argv[0] === "--files" && argv.length > 1 && !argv.slice(1).some((a) => a.startsWith("--"))) return { mode: "files", files: argv.slice(1) };
  return { error: "usage: evuality check [--all | --files <path>…]" };
}

/** The code files to check for a scope. `all` and `files` treat every line as new (for the suppression scan). */
async function scopeChanges(root: string, scope: Scope, changed: Changes, config: ReturnType<typeof loadConfigOrDefaults>["config"]): Promise<{ changes: Changes; label: string }> {
  if (scope.mode === "changed") return { changes: changed, label: `changed since ${changed.base.via}` };
  const paths =
    scope.mode === "all"
      ? await allFiles(root)
      : scope.files.map((f) => toRepoPath(f, root)).filter((p): p is string => p !== null && existsSync(join(root, p)) && statSync(join(root, p)).isFile());
  const picked = classify(paths, config);
  const code = [...picked.sourceFiles, ...picked.testFiles];
  return { changes: { ...changed, ...picked, untracked: new Set(code) }, label: scope.mode === "all" ? "--all" : "--files" };
}

function statusLine(r: NamedResult): string {
  const res = r.result;
  if (res.status === "pass") return `  pass     ${r.name}`;
  if (res.status === "fail") return `  FAIL     ${r.name} (${res.findings.length})`;
  if (res.status === "error") return `  error    ${r.name}: ${res.reason.split("\n")[0] ?? ""}`;
  return `  skipped  ${r.name}: ${res.reason}`;
}

export async function check(root: string, argv: string[], log: (s: string) => void = (s) => console.log(s)): Promise<number> {
  const scope = parseCheckArgs(argv);
  if ("error" in scope) {
    log(scope.error);
    return 1;
  }
  const { config, configError } = loadConfigOrDefaults(root);
  const changed = await changedFiles(root, config);
  if (changed === null) {
    log("evuality check: not a git repository");
    return 1;
  }
  const { changes, label } = await scopeChanges(root, scope, changed, config);
  log(`evuality check: ${changes.sourceFiles.length} source and ${changes.testFiles.length} test files (${label})`);
  if (changes.sourceFiles.length + changes.testFiles.length === 0) {
    log("nothing to check (use --all to check every file)");
    return 0;
  }

  const results = await runChecks(root, changes, config);
  for (const r of results) log(statusLine(r));
  const { findings, warnings } = tally(results, config);
  for (const w of [...warnings, readBaseline(root).error, protectedChanges(changed, config), configError]) if (w) log(`\nwarning: ${w}`);
  if (findings.length === 0) {
    log("\nAll checks passed.");
    return 0;
  }
  log("\n" + formatFindings(findings, { maxLines: Number.POSITIVE_INFINITY, header: [`${findings.length} finding(s):`, ""] }));
  return 1;
}
