import type { Config } from "../core/config.js";
import { addedLines, type Changes } from "../core/git.js";
import { testsAndCoverage } from "./coverage/tests.js";
import { runHarnessEslint } from "./eslintRules.js";
import { projectLint } from "./projectLint.js";
import { scanSuppressions } from "./suppressions.js";
import { typecheck } from "./typecheck.js";
import type { CheckResult, Finding } from "./types.js";

// The checks shared by Stop and `evuality check` (PLAN §9.3 steps 3–5).

export type NamedResult = { name: string; result: CheckResult };

/** Never throws: an adapter bug becomes an `error` result for that check, not a harness crash. */
async function named(name: string, run: () => Promise<CheckResult> | CheckResult): Promise<NamedResult> {
  try {
    return { name, result: await run() };
  } catch (e) {
    return { name, result: { status: "error", reason: e instanceof Error ? e.message : String(e) } };
  }
}

const skipped = (name: string, reason: string): NamedResult => ({ name, result: { status: "skipped", reason } });

/** Group A: cheap checks, all run (concurrently), results collected. */
export async function runGroupA(root: string, changes: Changes, config: Config): Promise<NamedResult[]> {
  const code = [...changes.sourceFiles, ...changes.testFiles];
  return Promise.all([
    named("suppressions", async () =>
      scanSuppressions(await addedLines(root, changes.base.sha, code, changes.untracked), new Set(changes.testFiles), config),
    ),
    named("eslint", () => runHarnessEslint(root, code, config)),
    config.checks.typecheck ? named("typecheck", () => typecheck(root, config)) : skipped("typecheck", "disabled in config"),
    config.checks.projectLint ? named("projectLint", () => projectLint(root, config)) : skipped("projectLint", "disabled in config"),
  ]);
}

/** Group B: expensive checks. Phase 4: tests and coverage; knip and jscpd arrive in Phase 5. */
export async function runGroupB(root: string, changes: Changes, config: Config): Promise<NamedResult[]> {
  return [config.checks.coverage ? await named("tests", () => testsAndCoverage(root, changes.sourceFiles, config)) : skipped("tests", "disabled in config")];
}

/** A group passes when nothing failed and no tool error blocks (tool errors only block under `block`). */
export function groupPassed(results: NamedResult[], config: Config): boolean {
  return results.every((r) => r.result.status !== "fail" && !(r.result.status === "error" && config.toolErrorPolicy === "block"));
}

/** Group A, then group B only if group A passed. */
export async function runChecks(root: string, changes: Changes, config: Config): Promise<NamedResult[]> {
  const a = await runGroupA(root, changes, config);
  if (!groupPassed(a, config)) return [...a, skipped("tests", "group A failed")];
  return [...a, ...(await runGroupB(root, changes, config))];
}

/** Findings that block (tool errors become findings under `block`) and tool errors that only warn. */
export function tally(results: NamedResult[], config: Config): { findings: Finding[]; warnings: string[] } {
  const findings = results.flatMap((r) => (r.result.status === "fail" ? r.result.findings : []));
  const warnings: string[] = [];
  for (const r of results) {
    if (r.result.status !== "error") continue;
    if (config.toolErrorPolicy === "block") {
      findings.push({ checkId: r.name, rule: "tool-error", message: `${r.name} could not run: ${r.result.reason}`, key: `${r.name}|tool-error` });
    } else {
      warnings.push(`evuality: ${r.name} could not run (not blocking): ${r.result.reason}`);
    }
  }
  return { findings, warnings };
}
