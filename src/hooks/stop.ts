import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { detectRunner } from "../checks/coverage/tests.js";
import { protectedChanges } from "../checks/protectedDiff.js";
import { runChecks, tally } from "../checks/run.js";
import { typecheckCommand } from "../checks/typecheck.js";
import type { Finding } from "../checks/types.js";
import { BASELINE_PATH, readBaseline } from "../core/baseline.js";
import { loadConfigOrDefaults, type Config } from "../core/config.js";
import { changedFiles, NotARepo } from "../core/git.js";
import { withWarning, type HookInput, type HookOutcome, type HookSpec } from "../core/hookIO.js";
import { integrityWarning } from "../core/integrity.js";
import { formatFindings } from "../core/report.js";
import { resolveBin, scriptCommand } from "../core/resolve.js";
import { cleanOldState, fingerprint, guardRan, readState, restoreWrites, stateDir, takeWrites, writeState, type StopState } from "../core/state.js";

// Stop (PLAN §9.3): group A and group B (knip, jscpd, tests and coverage), always both, reported together.

export const stopSpec: HookSpec = { name: "stop", requires: ["session_id"], handler: stop };

const PASS: HookOutcome = { kind: "pass" };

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
  // Tampering with the harness or tools is reported on every outcome, even when no code changed.
  const tampered = state.integrity ? integrityWarning(state.integrity) : null;
  // Whether Claude may have changed a file since the last Stop (§9.3); every Stop that decides starts it over.
  const taken = takeWrites(dir, session);
  try {
    return withWarning(await gate(root, config, configError, dir, session, state, taken !== null), tampered);
  } catch (e) {
    if (taken !== null) restoreWrites(dir, session);
    throw e;
  } finally {
    if (taken !== null) rmSync(taken, { force: true });
  }
}

const CLEARED = { failures: 0, lastFailFingerprint: null, lastFailFindings: null };

async function gate(root: string, config: Config, configError: string | null, dir: string, session: string, state: StopState, attempted: boolean): Promise<HookOutcome> {
  // Every pass forgets the last failure, including the shortcuts below, so the same failure later blocks at attempt 1.
  const pass = (outcome: HookOutcome): HookOutcome => {
    if (state.failures > 0 || state.lastFailFingerprint !== null || state.lastFailFindings !== null) writeState(dir, session, CLEARED);
    return outcome;
  };
  const changes = await changedFiles(root, config, state.sessionHead);
  if (changes === null) return pass(withWarning(PASS, configError));
  const protectedWarning = protectedChanges(changes, config);
  if (changes.sourceFiles.length + changes.testFiles.length === 0 && protectedWarning === null) return pass(withWarning(PASS, configError));

  const fp = await fingerprint(root, changes, config, toolsFingerprint(root, config));
  if (fp !== null && fp === state.lastPassFingerprint) return pass(withWarning(PASS, configError));
  if (fp !== null && fp === state.lastWarnFingerprint && state.lastWarning) return pass({ kind: "warn", message: state.lastWarning });

  const { findings, warnings: toolWarnings } = tally(await runChecks(root, changes, config), config);
  const warnings = [...toolWarnings, readBaseline(root).error, protectedWarning, configError].filter((w): w is string => w !== null);

  if (findings.length === 0) {
    const warning = joinWarnings(warnings);
    // A pass with warnings is remembered separately, so an unchanged repo repeats the warning without rerunning.
    const passed = warning === null ? { lastPassFingerprint: fp } : { lastWarnFingerprint: fp, lastWarning: warning };
    writeState(dir, session, { ...CLEARED, ...passed });
    return withWarning(PASS, warning);
  }

  // Failing again without Claude acting on the feedback (e.g. it asked the user): yield instead of blocking the
  // same thing again, and start the retry count over. Two ways to tell (§9.3):
  //  - nothing changed at all since the last block (the fingerprint is the same), or
  //  - the same findings, and the guard saw no tool call from Claude that could change a file. Files changed
  //    outside Claude (the user's own edits) then don't re-arm the block. Needs the guard to be running.
  const identities = findingIdentities(findings);
  const unchanged = fp !== null && fp === state.lastFailFingerprint;
  const untouched = state.lastFailFindings !== null && !attempted && sameList(identities, state.lastFailFindings) && guardRan(dir, session);
  if (unchanged || untouched) {
    // Remember the tree we yielded on, so Claude later editing it back to the blocked state still counts as a change.
    writeState(dir, session, { failures: 0, ...(fp === null ? {} : { lastFailFingerprint: fp }) });
    const lead = unchanged ? "No changes since the last block." : "No fix attempted since the last block.";
    return withWarning({ kind: "warn", message: `${lead} Review manually: ${summary(findings)}` }, joinWarnings(warnings));
  }

  const blocked = { lastFailFingerprint: fp, lastFailFindings: identities };
  const failures = state.failures + 1;
  if (failures > config.maxStopRetries) {
    writeState(dir, session, { failures: 0, ...blocked });
    const msg = `Quality gate still failing after ${config.maxStopRetries} retries. Review manually: ${summary(findings)}`;
    return withWarning({ kind: "warn", message: msg }, joinWarnings(warnings));
  }
  writeState(dir, session, { failures, ...blocked });
  const report = formatFindings(findings, { maxLines: config.maxFeedbackLines, attempt: { n: failures, max: config.maxStopRetries } });
  return withWarning({ kind: "block", message: report }, joinWarnings(warnings));
}

/** Which commands would run: installing a missing tool changes this, so a remembered warning is rechecked. */
function toolsFingerprint(root: string, config: Config): string {
  const runner = detectRunner(root);
  const runnerBin = runner ? resolveBin(root, runner).ok : null;
  const bins = ["knip", "jscpd"].map((b) => resolveBin(root, b).ok);
  // The baseline may be gitignored: hash it here so rebaselining (or deleting it) reruns the checks.
  const baseline = existsSync(join(root, BASELINE_PATH)) ? readFileSync(join(root, BASELINE_PATH), "utf8") : null;
  return JSON.stringify([typecheckCommand(root, config), scriptCommand(root, config.commands.lint, "lint"), runner, runnerBin, bins, baseline]);
}

/** e.g. "typecheck: 2, eslint: 1 (src/a.ts, src/b.ts)" */
function summary(findings: Finding[]): string {
  const counts = new Map<string, number>();
  for (const f of findings) counts.set(f.checkId, (counts.get(f.checkId) ?? 0) + 1);
  const files = [...new Set(findings.flatMap((f) => (f.file ? [f.file] : [])))];
  const fileList = files.length > 0 ? ` (${files.slice(0, 5).join(", ")}${files.length > 5 ? ", …" : ""})` : "";
  return [...counts].map(([k, n]) => `${k}: ${n}`).join(", ") + fileList;
}

/**
 * What a finding is, without its position: a fix attempt that moves code around keeps the same identity. jscpd's
 * message names the other copy's line, so it uses its stable key (both files + fragment hash) instead.
 */
export function findingIdentities(findings: Finding[]): string[] {
  return findings.map((f) => (f.checkId === "jscpd" ? f.key : [f.checkId, f.rule, f.file ?? "", f.message].join("\0"))).sort();
}

const sameList = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);

const joinWarnings = (ws: string[]) => (ws.length > 0 ? ws.join("\n") : null);
