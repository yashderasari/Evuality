import { runHarnessEslint } from "../checks/eslintRules.js";
import { projectLint } from "../checks/projectLint.js";
import { protectedChanges } from "../checks/protectedDiff.js";
import { scanSuppressions } from "../checks/suppressions.js";
import { typecheck, typecheckCommand } from "../checks/typecheck.js";
import type { CheckResult, Finding } from "../checks/types.js";
import { loadConfigOrDefaults, type Config } from "../core/config.js";
import { addedLines, changedFiles, NotARepo, type Changes } from "../core/git.js";
import { withWarning, type HookInput, type HookOutcome, type HookSpec } from "../core/hookIO.js";
import { formatFindings } from "../core/report.js";
import { scriptCommand } from "../core/resolve.js";
import { cleanOldState, fingerprint, readState, stateDir, writeState } from "../core/state.js";

// Stop (PLAN §9.3). Phase 3: group A only; group B (knip, jscpd, tests/coverage) arrives in Phases 4–5.

export const stopSpec: HookSpec = { name: "stop", requires: ["session_id"], handler: stop };

export type NamedResult = { name: string; result: CheckResult };

const PASS: HookOutcome = { kind: "pass" };

/** Never throws: an adapter bug becomes an `error` result for that check, not a harness crash. */
async function named(name: string, run: () => Promise<CheckResult> | CheckResult): Promise<NamedResult> {
  try {
    return { name, result: await run() };
  } catch (e) {
    return { name, result: { status: "error", reason: e instanceof Error ? e.message : String(e) } };
  }
}

const disabled = (name: string): NamedResult => ({ name, result: { status: "skipped", reason: "disabled in config" } });

/** Group A: cheap checks, all run (concurrently), results collected. */
export async function runGroupA(root: string, changes: Changes, config: Config): Promise<NamedResult[]> {
  const code = [...changes.sourceFiles, ...changes.testFiles];
  return Promise.all([
    named("suppressions", async () =>
      scanSuppressions(await addedLines(root, changes.base.sha, code, changes.untracked), new Set(changes.testFiles), config),
    ),
    named("eslint", () => runHarnessEslint(root, code, config)),
    config.checks.typecheck ? named("typecheck", () => typecheck(root, config)) : disabled("typecheck"),
    config.checks.projectLint ? named("projectLint", () => projectLint(root, config)) : disabled("projectLint"),
  ]);
}

export async function stop(input: HookInput, root: string): Promise<HookOutcome> {
  const { config, configError } = loadConfigOrDefaults(root);
  const dir = await stateDir(root).catch((e: unknown) => {
    if (e instanceof NotARepo) return null;
    throw e;
  });
  if (dir === null) return withWarning(PASS, configError); // not a git repo
  cleanOldState(dir);
  const session = input.session_id ?? "";
  const state = readState(dir, session);

  const changes = await changedFiles(root, config, state.sessionHead);
  if (changes === null) return withWarning(PASS, configError);
  const protectedWarning = protectedChanges(changes, config);
  if (changes.sourceFiles.length + changes.testFiles.length === 0 && protectedWarning === null) return withWarning(PASS, configError);

  const fp = await fingerprint(root, changes, config, toolsFingerprint(root, config));
  if (fp !== null && fp === state.lastPassFingerprint) return withWarning(PASS, configError);
  if (fp !== null && fp === state.lastWarnFingerprint && state.lastWarning) return { kind: "warn", message: state.lastWarning };

  const results = await runGroupA(root, changes, config);
  const warnings = [protectedWarning, configError].filter((w): w is string => w !== null);
  const findings = results.flatMap((r) => (r.result.status === "fail" ? r.result.findings : []));
  const errors = results.flatMap((r) => (r.result.status === "error" ? [{ name: r.name, reason: r.result.reason }] : []));

  if (config.toolErrorPolicy === "block") {
    findings.push(...errors.map(({ name, reason }) => toolErrorFinding(name, reason)));
  } else {
    warnings.unshift(...errors.map(({ name, reason }) => `evuality: ${name} could not run (not blocking): ${reason}`));
  }

  if (findings.length === 0) {
    const warning = join(warnings);
    // A pass with warnings is remembered separately, so an unchanged repo repeats the warning without rerunning.
    writeState(dir, session, warning === null ? { failures: 0, lastPassFingerprint: fp } : { failures: 0, lastWarnFingerprint: fp, lastWarning: warning });
    return withWarning(PASS, warning);
  }

  const failures = state.failures + 1;
  if (failures > config.maxStopRetries) {
    writeState(dir, session, { failures: 0 });
    const msg = `Quality gate still failing after ${config.maxStopRetries} retries. Review manually: ${summary(findings)}`;
    return withWarning({ kind: "warn", message: msg }, join(warnings));
  }
  writeState(dir, session, { failures });
  const report = formatFindings(findings, { maxLines: config.maxFeedbackLines, attempt: { n: failures, max: config.maxStopRetries } });
  return withWarning({ kind: "block", message: report }, join(warnings));
}

/** Which commands would run: installing a missing tool changes this, so a remembered warning is rechecked. */
function toolsFingerprint(root: string, config: Config): string {
  return JSON.stringify([typecheckCommand(root, config), scriptCommand(root, config.commands.lint, "lint")]);
}

function toolErrorFinding(name: string, reason: string): Finding {
  return { checkId: name, rule: "tool-error", message: `${name} could not run: ${reason}`, key: `${name}|tool-error` };
}

/** e.g. "typecheck: 2, eslint: 1 (src/a.ts, src/b.ts)" */
function summary(findings: Finding[]): string {
  const counts = new Map<string, number>();
  for (const f of findings) counts.set(f.checkId, (counts.get(f.checkId) ?? 0) + 1);
  const files = [...new Set(findings.flatMap((f) => (f.file ? [f.file] : [])))];
  const fileList = files.length > 0 ? ` (${files.slice(0, 5).join(", ")}${files.length > 5 ? ", …" : ""})` : "";
  return [...counts].map(([k, n]) => `${k}: ${n}`).join(", ") + fileList;
}

const join = (ws: string[]) => (ws.length > 0 ? ws.join("\n") : null);
