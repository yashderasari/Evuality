import { jscpd } from "./checks/jscpd.js";
import { knip } from "./checks/knip.js";
import { projectLint } from "./checks/projectLint.js";
import { typecheck } from "./checks/typecheck.js";
import type { CheckResult } from "./checks/types.js";
import { BASELINE_PATH, writeBaseline } from "./core/baseline.js";
import { loadConfigOrDefaults } from "./core/config.js";

// `evuality baseline` (PLAN §13): record today's knip, jscpd and type-error findings so only new ones fail.
// Run by the user (the guard blocks it from Claude), once at install and later only on purpose. It refuses to
// write when the config is invalid or any tool errors, so a baseline is never saved from broken output.

const keysOf = (r: CheckResult) => (r.status === "fail" ? r.findings.map((f) => f.key) : []);
const off: CheckResult = { status: "skipped", reason: "disabled in config" };

export async function baselineCommand(root: string, log: (s: string) => void = (s) => console.log(s)): Promise<number> {
  const { config, configError } = loadConfigOrDefaults(root);
  if (configError) {
    log(`evuality baseline: refusing to write ${BASELINE_PATH}: fix the config first.\n${configError}`);
    return 1;
  }
  const [tsc, lint, kn, cpd] = await Promise.all([
    config.checks.typecheck ? typecheck(root, config) : off,
    config.checks.projectLint ? projectLint(root, config) : off, // group A tool: must run cleanly, nothing recorded
    config.checks.knip ? knip(root, config) : off,
    config.checks.jscpd ? jscpd(root, null, config) : off, // every pair, not just changed files
  ]);
  const named = { typecheck: tsc, projectLint: lint, knip: kn, jscpd: cpd };
  const errors = Object.entries(named).flatMap(([n, r]) => (r.status === "error" ? [`  ${n}: ${r.reason}`] : []));
  if (errors.length > 0) {
    log(`evuality baseline: refusing to write ${BASELINE_PATH}: these tools could not run, so their output can't be trusted:\n${errors.join("\n")}`);
    return 1;
  }
  const b = writeBaseline(root, { knip: keysOf(kn), jscpd: keysOf(cpd), tsc: keysOf(tsc) });
  log(`evuality baseline: wrote ${BASELINE_PATH} (knip ${b.keys.knip.length}, jscpd ${b.keys.jscpd.length}, tsc ${b.keys.tsc.length} keys).`);
  for (const [n, r] of Object.entries(named)) if (r.status === "skipped") log(`  ${n} skipped: ${r.reason}`);
  return 0;
}
