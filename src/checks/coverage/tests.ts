import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import picomatch from "picomatch";
import type { Config } from "../../core/config.js";
import { exec } from "../../core/exec.js";
import { toRepoPath } from "../../core/paths.js";
import { badCwd, resolveBin } from "../../core/resolve.js";
import type { CheckResult, Finding } from "../types.js";
import { jestArgs } from "./jest.js";
import { vitestArgs } from "./vitest.js";

// Tests and coverage (PLAN §12.5). The runner and its version are the target repo's own.

export type Runner = "vitest" | "jest";
export type RunnerArgs = { prefix: string[]; resultsFile: string; coverageDir: string; include: string[] };

const MAX_FAILING_TESTS = 10;
/** Total bytes of include arguments before collapsing to directory globs. Far below every OS limit (macOS ARG_MAX 1 MB, Linux 128 KB per argument). */
export const INCLUDE_BUDGET = 64 * 1024;

/** Vitest if it's a dependency, else Jest, else null (skipped). */
export function detectRunner(root: string): Runner | null {
  try {
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as Record<string, Record<string, string> | undefined>;
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    if ("vitest" in deps) return "vitest";
    if ("jest" in deps) return "jest";
  } catch {
    // no package.json: no runner
  }
  return null;
}

/** Escape glob syntax so a path like `src/(auth)/[id].ts` matches only itself. */
export function escapeGlob(path: string): string {
  return path.replace(/[\\*?[\]{}()!+@]/g, "\\$&");
}

/**
 * Coverage include globs for the changed files: one exact (escaped) glob per file, passed as separate argv entries
 * (no shell). Past INCLUDE_BUDGET bytes, collapse to one `dir/*` per directory, then one `top/**` per top-level
 * directory. Over-including is harmless: only changed files are evaluated, and any that end up missing count as 0%.
 */
export function coverageIncludes(files: string[]): string[] {
  const fits = (globs: string[]) => globs.reduce((n, g) => n + Buffer.byteLength(g) + 32, 0) <= INCLUDE_BUDGET;
  const exact = files.map(escapeGlob);
  if (fits(exact)) return exact;
  const dirs = [...new Set(files.map((f) => dirname(f)))].map((d) => (d === "." ? "*" : `${escapeGlob(d)}/*`));
  if (fits(dirs)) return dirs;
  const tops = [...new Set(files.map((f) => f.split("/")[0] ?? f))].map((t) => (files.includes(t) ? escapeGlob(t) : `${escapeGlob(t)}/**`));
  return fits(tops) ? tops : ["**"];
}

/** The command prefix: commands.test, else the repo's own runner binary (`vitest run` / `jest`). */
function runnerPrefix(root: string, runner: Runner, config: Config): { argv: string[] } | { error: string } {
  if (config.commands.test) return { argv: config.commands.test };
  const bin = resolveBin(root, runner);
  if (!bin.ok) return { error: bin.reason };
  return { argv: runner === "vitest" ? [...bin.argv, "run"] : bin.argv };
}

export async function testsAndCoverage(root: string, changedSources: string[], config: Config): Promise<CheckResult> {
  const excluded = picomatch(config.coverageExclude, { dot: true });
  const sourceFiles = config.coverageExclude.length > 0 ? changedSources.filter((f) => !excluded(f)) : changedSources;
  const runner = detectRunner(root);
  if (!runner) return { status: "skipped", reason: config.commands.test ? "commands.test is set but neither vitest nor jest is a dependency, so the result flags are unknown" : "no vitest or jest dependency" };
  const prefix = runnerPrefix(root, runner, config);
  if ("error" in prefix) return { status: "error", reason: prefix.error };

  const tmp = mkdtempSync(join(tmpdir(), "evuality-tests-"));
  try {
    const args: RunnerArgs = { prefix: prefix.argv, resultsFile: join(tmp, "results.json"), coverageDir: join(tmp, "coverage"), include: coverageIncludes(sourceFiles) };
    const [bin = "", ...rest] = runner === "vitest" ? vitestArgs(args) : jestArgs(args);
    const timeoutSec = config.timeoutsSec.tests;
    const r = await exec(bin, rest, { cwd: root, timeoutMs: timeoutSec * 1000, env: { ...process.env, FORCE_COLOR: "0", CI: "true" } });
    // Test output itself isn't parsed (results come from files), so only start failures and timeouts matter here.
    if (r.spawnError) return { status: "error", reason: badCwd(root) ?? `could not start \`${prefix.argv.join(" ")}\`: ${r.spawnError}` };
    if (r.timedOut) return { status: "error", reason: `${runner} timed out after ${timeoutSec}s (timeoutsSec.tests)` };
    return evaluate(root, runner, args, sourceFiles, config, `${r.stdout}\n${r.stderr}`);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

type Assertion = { status?: string; fullName?: string; failureMessages?: string[] };
type Suite = { name?: string; status?: string; message?: string; assertionResults?: Assertion[] };
type Results = { numFailedTests?: number; numFailedTestSuites?: number; testResults?: Suite[] };
type Summary = Record<string, { lines?: { pct?: number } }>;

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return null;
  }
}

const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
const firstLine = (s: string) => stripAnsi(s).split("\n").map((l) => l.trim()).find((l) => l !== "" && !l.startsWith("●")) ?? "";
const tail = (s: string, n: number) => stripAnsi(s).trimEnd().split("\n").slice(-n).join("\n");

function evaluate(root: string, runner: Runner, args: RunnerArgs, sourceFiles: string[], config: Config, output: string): CheckResult {
  const results = readJson<Results>(args.resultsFile);
  if (!results || !Array.isArray(results.testResults)) {
    return { status: "error", reason: `${runner} wrote no readable results (broken test config?). Last output:\n${tail(output, 15)}` };
  }
  const failures = failingTests(root, results);
  if (failures.length > 0) return { status: "fail", findings: failures }; // coverage is meaningless until tests pass

  const summary = readJson<Summary>(join(args.coverageDir, "coverage-summary.json"));
  if (!summary) return { status: "error", reason: `${runner} wrote no coverage summary (is a coverage provider installed, e.g. @vitest/coverage-v8?). Last output:\n${tail(output, 15)}` };
  const findings = coverageFindings(root, summary, sourceFiles, config.thresholds.minCoverage);
  return findings.length > 0 ? { status: "fail", findings } : { status: "pass" };
}

function failingTests(root: string, results: Results): Finding[] {
  const out: Finding[] = [];
  for (const suite of results.testResults ?? []) {
    const file = suite.name ? (toRepoPath(suite.name, root) ?? suite.name) : undefined;
    const failed = (suite.assertionResults ?? []).filter((a) => a.status === "failed");
    for (const a of failed) {
      const name = a.fullName ?? "(unnamed test)";
      out.push({ checkId: "tests", ...(file && { file }), rule: "test-failed", message: `${name}: ${firstLine(a.failureMessages?.[0] ?? "")}`, key: `tests|${file}|${name}` });
    }
    if (suite.status === "failed" && failed.length === 0) {
      // the file itself failed to load (syntax error, bad import): no assertions ran
      out.push({ checkId: "tests", ...(file && { file }), rule: "test-suite-failed", message: `Test file failed to run: ${firstLine(suite.message ?? "")}`, key: `tests|${file}|suite` });
    }
  }
  if (out.length <= MAX_FAILING_TESTS) return out;
  const rest = out.length - MAX_FAILING_TESTS;
  return [...out.slice(0, MAX_FAILING_TESTS), { checkId: "tests", rule: "test-failed", message: `…and ${rest} more failing tests`, key: "tests|more" }];
}

function coverageFindings(root: string, summary: Summary, sourceFiles: string[], min: number): Finding[] {
  const byFile = new Map<string, { pct?: number }>();
  for (const [abs, s] of Object.entries(summary)) {
    const rel = abs === "total" ? null : toRepoPath(abs, root);
    if (rel !== null && s.lines) byFile.set(rel, s.lines);
  }
  const out: Finding[] = [];
  for (const file of sourceFiles) {
    const lines = byFile.get(file);
    if (lines && (lines.pct ?? 0) >= min) continue; // a file with no executable lines reports 100% in both runners
    const message = lines ? `${lines.pct ?? 0}% lines covered (min ${min})` : `0% lines covered (min ${min}): no test loads this file`;
    out.push({ checkId: "coverage", file, rule: "coverage", message, key: `coverage|${file}` });
  }
  return out;
}
