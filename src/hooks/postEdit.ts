import { existsSync, statSync } from "node:fs";
import { extname, resolve } from "node:path";
import picomatch from "picomatch";
import { runHarnessEslint } from "../checks/eslintRules.js";
import { loadConfigOrDefaults, type Config } from "../core/config.js";
import { withWarning, type HookInput, type HookOutcome, type HookSpec } from "../core/hookIO.js";
import { toRepoPath } from "../core/paths.js";
import { formatFindings } from "../core/report.js";

// PostToolUse (PLAN §9.2): harness ESLint on the one file Claude just edited.

const SLOW_MS = 3000;

export const postEditSpec: HookSpec = {
  name: "post-edit",
  requires: ["tool_input"],
  handler: postEdit,
};

/** Repo-relative path if this file should be linted, else null (missing, not source, ignored, outside the repo). */
export function lintTarget(filePath: string | undefined, root: string, config: Config): string | null {
  if (!filePath) return null;
  const abs = resolve(root, filePath);
  if (!existsSync(abs) || !statSync(abs).isFile()) return null;
  if (!config.sourceExtensions.includes(extname(abs))) return null;
  const rel = toRepoPath(abs, root);
  if (rel === null || picomatch(config.ignore, { dot: true })(rel)) return null;
  return rel;
}

export async function postEdit(input: HookInput, root: string): Promise<HookOutcome> {
  const { config, configError } = loadConfigOrDefaults(root);
  const rel = lintTarget(input.tool_input?.file_path, root, config);
  if (rel === null) return withWarning({ kind: "pass" }, configError);

  const start = performance.now();
  const result = await runHarnessEslint(root, [rel], config);
  const ms = performance.now() - start;
  const slow = ms > SLOW_MS ? `evuality post-edit took ${(ms / 1000).toFixed(1)}s (budget 1.5s). Run \`evuality doctor --bench\`.` : null;

  let outcome: HookOutcome;
  if (result.status === "fail") {
    outcome = { kind: "block", message: formatFindings(result.findings, { maxLines: config.maxFeedbackLines }) };
  } else if (result.status === "error") {
    const why = `evuality post-edit could not check ${rel}: ${result.reason}. Reinstall the harness (npm i -D evuality) or run \`evuality doctor\`.`;
    outcome = config.toolErrorPolicy === "block" ? { kind: "block", message: why } : { kind: "warn", message: why };
  } else {
    outcome = { kind: "pass" };
  }
  return withWarning(withWarning(outcome, slow), configError);
}
