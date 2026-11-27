import type { Config } from "../core/config.js";
import { exec } from "../core/exec.js";
import { execProblem, scriptCommand } from "../core/resolve.js";
import { tail } from "./typecheck.js";
import type { CheckResult } from "./types.js";

// Project lint (PLAN §12.2): the repo's own lint command. Exit 0 passes; nonzero fails with the output tail.

export async function projectLint(root: string, config: Config): Promise<CheckResult> {
  const argv = scriptCommand(root, config.commands.lint, "lint");
  if (!argv) return { status: "skipped", reason: "no lint command or script" };
  const [bin = "", ...args] = argv;
  const r = await exec(bin, args, { cwd: root, timeoutMs: config.timeoutsSec.lint * 1000 });
  const problem = execProblem(r, root, argv, config.timeoutsSec.lint);
  if (problem) return { status: "error", reason: problem };
  if (r.code === 0) return { status: "pass" };
  const output = tail(`${r.stdout}\n${r.stderr}`, 30);
  return {
    status: "fail",
    findings: [{ checkId: "lint", rule: "lint", message: `\`${argv.join(" ")}\` exited ${r.code}:\n${output}`, key: `lint|${argv.join(" ")}` }],
  };
}
