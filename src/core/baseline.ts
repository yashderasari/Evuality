import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { CheckResult, Finding } from "../checks/types.js";

// Baseline (PLAN §13): findings accepted when the harness was installed. Only findings beyond it fail.

export const BASELINE_PATH = ".claude/evuality/baseline.json";
export const BASELINE_KINDS = ["knip", "jscpd", "tsc"] as const;
export type BaselineKind = (typeof BASELINE_KINDS)[number];

const schema = z.strictObject({
  version: z.literal(1),
  createdAt: z.string(),
  keys: z.strictObject({ knip: z.array(z.string()), jscpd: z.array(z.string()), tsc: z.array(z.string()) }),
});
export type Baseline = z.infer<typeof schema>;

export const EMPTY_BASELINE: Baseline = { version: 1, createdAt: "", keys: { knip: [], jscpd: [], tsc: [] } };

/** Missing file: empty baseline, no error. Unreadable or invalid: empty baseline plus an error to report. */
export function readBaseline(root: string): { baseline: Baseline; exists: boolean; error: string | null } {
  let text: string;
  try {
    text = readFileSync(join(root, BASELINE_PATH), "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { baseline: EMPTY_BASELINE, exists: false, error: null };
    return { baseline: EMPTY_BASELINE, exists: true, error: `cannot read ${BASELINE_PATH}: ${(e as Error).message}` };
  }
  try {
    return { baseline: schema.parse(JSON.parse(text)), exists: true, error: null };
  } catch (e) {
    const why = e instanceof z.ZodError ? e.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") : (e as Error).message;
    return { baseline: EMPTY_BASELINE, exists: true, error: `${BASELINE_PATH} is invalid (${why}); treating every finding as new. Rerun \`evuality baseline\`.` };
  }
}

/** Atomic write (temp file + rename). Keys are sorted so diffs of the baseline stay readable. */
export function writeBaseline(root: string, keys: Baseline["keys"], now = new Date()): Baseline {
  const baseline: Baseline = { version: 1, createdAt: now.toISOString(), keys: { knip: [...keys.knip].sort(), jscpd: [...keys.jscpd].sort(), tsc: [...keys.tsc].sort() } };
  const file = join(root, BASELINE_PATH);
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(baseline, null, 2) + "\n");
  renameSync(tmp, file);
  return baseline;
}

/**
 * Findings beyond the baseline. Keys are compared as a multiset: if the baseline has a key twice and there are
 * now three findings with it, one is new (the last by file and line). Keys carry no line numbers, so moving
 * code within a file changes nothing.
 */
export function newFindings(findings: Finding[], baselineKeys: readonly string[]): Finding[] {
  const left = new Map<string, number>();
  for (const k of baselineKeys) left.set(k, (left.get(k) ?? 0) + 1);
  const ordered = [...findings].sort((a, b) => (a.file ?? "").localeCompare(b.file ?? "") || (a.line ?? 0) - (b.line ?? 0));
  return ordered.filter((f) => {
    const n = left.get(f.key) ?? 0;
    if (n > 0) left.set(f.key, n - 1);
    return n === 0;
  });
}

/** Apply the baseline to a check result: a `fail` whose findings are all baselined becomes a `pass`. */
export function applyBaseline(result: CheckResult, baselineKeys: readonly string[]): CheckResult {
  if (result.status !== "fail") return result;
  const fresh = newFindings(result.findings, baselineKeys);
  return fresh.length > 0 ? { status: "fail", findings: fresh } : { status: "pass" };
}
