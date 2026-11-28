import { existsSync, readFileSync } from "node:fs";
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
import { cleanOldState, fingerprint, readState, stateDir, writeState, type StopState } from "../core/state.js";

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
  return withWarning(await gate(root, config, configError, dir, session, state), tampered);
}

async function gate(root: string, config: Config, configError: string | null, dir: string, session: string, state: StopState): Promise<HookOutcome> {
  const changes = await changedFiles(root, config, state.sessionHead);
  if (changes === null) return withWarning(PASS, configError);
  const protectedWarning = protectedChanges(changes, config);
  if (changes.sourceFiles.length + changes.testFiles.length === 0 && protectedWarning === null) return withWarning(PASS, configError);

  const fp = await fingerprint(root, changes, config, toolsFingerprint(root, config));
  if (fp !== null && fp === state.lastPassFingerprint) return withWarning(PASS, configError);
  if (fp !== null && fp === state.lastWarnFingerprint && state.lastWarning) return { kind: "warn", message: state.lastWarning };

  const { findings, warnings: toolWarnings } = tally(await runChecks(root, changes, config), config);
  const warnings = [...toolWarnings, readBaseline(root).error, protectedWarning, configError].filter((w): w is string => w !== null);

  if (findings.length === 0) {
    const warning = joinWarnings(warnings);
    // A pass with warnings is remembered separately, so an unchanged repo repeats the warning without rerunning.
    const passed = warning === null ? { lastPassFingerprint: fp } : { lastWarnFingerprint: fp, lastWarning: warning };
    writeState(dir, session, { failures: 0, lastFailFingerprint: null, ...passed });
    return withWarning(PASS, warning);
  }

  // Failing again with nothing changed since the last block: Claude didn't (or couldn't) act on the feedback,
  // e.g. it asked the user. Yield instead of blocking the same thing again, and start the retry count over.
  if (fp !== null && fp === state.lastFailFingerprint) {
    writeState(dir, session, { failures: 0 });
    return withWarning({ kind: "warn", message: `No changes since the last block. Review manually: ${summary(findings)}` }, joinWarnings(warnings));
  }

  const failures = state.failures + 1;
  if (failures > config.maxStopRetries) {
    writeState(dir, session, { failures: 0, lastFailFingerprint: fp });
    const msg = `Quality gate still failing after ${config.maxStopRetries} retries. Review manually: ${summary(findings)}`;
    return withWarning({ kind: "warn", message: msg }, joinWarnings(warnings));
  }
  writeState(dir, session, { failures, lastFailFingerprint: fp });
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

const joinWarnings = (ws: string[]) => (ws.length > 0 ? ws.join("\n") : null);
