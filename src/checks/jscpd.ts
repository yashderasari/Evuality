import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import picomatch from "picomatch";
import type { Config } from "../core/config.js";
import { exec } from "../core/exec.js";
import { toRepoPath } from "../core/paths.js";
import { execProblem, resolveBin } from "../core/resolve.js";
import { tail } from "./typecheck.js";
import type { CheckResult, Finding } from "./types.js";

// jscpd (PLAN §12.4): whole repo, the target repo's own jscpd. Checked against jscpd 5.4: there is no `--silent`
// flag (`silent` is a reporter), `--ignore` may repeat but splits every value on commas (so brace globs never
// work there: results are filtered again here), and duplicates exit 0. Report: `<output>/jscpd-report.json` with
// `duplicates: [{ format, lines, tokens, fragment, firstFile: { name, start, end }, secondFile: {…} }]`.

type Side = { name?: string; start?: number };
type Duplicate = { lines?: number; tokens?: number; fragment?: string; firstFile?: Side; secondFile?: Side };

/** Whitespace-insensitive hash of the duplicated code: stable when the block moves within its file. */
export function fragmentHash(fragment: string): string {
  return createHash("sha256").update(fragment.replace(/\s+/g, " ").trim()).digest("hex").slice(0, 16);
}

/**
 * Findings with key `jscpd|<fileA>|<fileB>|<fragment hash>` (files sorted). `changed` limits them to pairs with
 * at least one changed side; null keeps every pair (for `evuality baseline`).
 */
export function parseJscpd(report: unknown, root: string, changed: Set<string> | null, excluded: (p: string) => boolean): Finding[] {
  const dups = (report as { duplicates?: unknown }).duplicates;
  if (!Array.isArray(dups)) throw new Error("no `duplicates` array");
  const out: Finding[] = [];
  for (const d of dups as Duplicate[]) {
    const a = toRepoPath(d.firstFile?.name ?? "", root);
    const b = toRepoPath(d.secondFile?.name ?? "", root);
    if (a === null || b === null || excluded(a) || excluded(b)) continue;
    if (changed && !changed.has(a) && !changed.has(b)) continue;
    const [here, there] = changed && !changed.has(a) ? [b, a] : [a, b]; // report on the changed side
    const [hereSide, thereSide] = here === a ? [d.firstFile, d.secondFile] : [d.secondFile, d.firstFile];
    const [x, y] = [a, b].sort();
    out.push({
      checkId: "jscpd",
      file: here,
      ...(hereSide?.start !== undefined && { line: hereSide.start }),
      rule: "duplicate",
      message: `${d.lines ?? "?"} lines (${d.tokens ?? "?"} tokens) duplicated in ${there}:${thereSide?.start ?? "?"}`,
      key: `jscpd|${x}|${y}|${fragmentHash(d.fragment ?? "")}`,
    });
  }
  return out;
}

export async function jscpd(root: string, changed: Set<string> | null, config: Config): Promise<CheckResult> {
  const bin = resolveBin(root, "jscpd");
  if (!bin.ok) return { status: "error", reason: bin.reason };
  const ignore = [...config.ignore, ...config.testGlobs, "**/node_modules/**"];
  const exts = config.sourceExtensions.map((e) => e.slice(1)).join(",");
  const tmp = mkdtempSync(join(tmpdir(), "evuality-jscpd-"));
  try {
    const args = ["--min-tokens", String(config.thresholds.duplicateMinTokens), "--reporters", "json,silent", "--output", tmp, "--pattern", `**/*.{${exts}}`, ...ignore.flatMap((g) => ["--ignore", g]), "."];
    const [cmd = "", ...rest] = [...bin.argv, ...args];
    const r = await exec(cmd, rest, { cwd: root, timeoutMs: config.timeoutsSec.jscpd * 1000 });
    const problem = execProblem(r, root, ["jscpd", ...args], config.timeoutsSec.jscpd);
    if (problem) return { status: "error", reason: problem };
    let findings: Finding[];
    try {
      findings = parseJscpd(JSON.parse(readFileSync(join(tmp, "jscpd-report.json"), "utf8")), root, changed, picomatch(ignore, { dot: true }));
    } catch (e) {
      return { status: "error", reason: `jscpd wrote no readable report (${(e as Error).message}); exit ${r.code}:\n${tail(r.stderr || r.stdout, 10)}` };
    }
    return findings.length > 0 ? { status: "fail", findings } : { status: "pass" };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
