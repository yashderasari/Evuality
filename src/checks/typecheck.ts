import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "../core/config.js";
import { exec } from "../core/exec.js";
import { execProblem, resolveBin, scriptCommand } from "../core/resolve.js";
import type { CheckResult, Finding } from "./types.js";

// Typecheck (PLAN §12.1): the target repo's own TypeScript; reports all errors, not just changed files.

/** commands.typecheck, then the `typecheck` script, then node_modules/.bin/tsc if tsconfig.json exists. */
export function typecheckCommand(root: string, config: Config): { argv: string[] } | { skip: string } | { error: string } {
  const cmd = scriptCommand(root, config.commands.typecheck, "typecheck");
  if (cmd) return { argv: cmd };
  if (!existsSync(join(root, "tsconfig.json"))) return { skip: "no typecheck command, script or tsconfig.json" };
  const tsc = resolveBin(root, "tsc");
  return tsc.ok ? { argv: [...tsc.argv, "--noEmit", "-p", "tsconfig.json", "--pretty", "false"] } : { error: tsc.reason };
}

const DIAG = /^(.+?)\((\d+),\d+\): error (TS\d+): (.*)$/;
const GLOBAL = /^error (TS\d+): (.*)$/;

/** `file(line,col): error TSxxxx: msg` (+ indented continuation lines) and location-less `error TSxxxx: msg`. */
export function parseTsc(output: string): Finding[] {
  const out: Finding[] = [];
  for (const line of output.split("\n")) {
    const d = DIAG.exec(line);
    const g = d ? null : GLOBAL.exec(line);
    const last = out[out.length - 1];
    if (d) {
      const [, file = "", ln = "0", code = "", msg = ""] = d;
      out.push({ checkId: "typecheck", file, line: Number(ln), rule: code, message: msg, key: "" });
    } else if (g) {
      const [, code = "", msg = ""] = g;
      out.push({ checkId: "typecheck", rule: code, message: msg, key: "" });
    } else if (last && /^\s+\S/.test(line)) {
      last.message += `\n${line.trimEnd()}`; // elaboration ("  Type 'x' is not assignable to …")
    }
  }
  // Baseline key (PLAN §13): no line numbers, so moving code within a file keeps it; computed after continuations join.
  for (const f of out) f.key = `tsc|${f.rule}|${f.file ?? ""}|${createHash("sha256").update(f.message).digest("hex").slice(0, 16)}`;
  return out;
}

export async function typecheck(root: string, config: Config): Promise<CheckResult> {
  const cmd = typecheckCommand(root, config);
  if ("skip" in cmd) return { status: "skipped", reason: cmd.skip };
  if ("error" in cmd) return { status: "error", reason: cmd.error };
  const [bin = "", ...args] = cmd.argv;
  const r = await exec(bin, args, { cwd: root, timeoutMs: config.timeoutsSec.typecheck * 1000 });
  const problem = execProblem(r, root, cmd.argv, config.timeoutsSec.typecheck);
  if (problem) return { status: "error", reason: problem };
  const findings = parseTsc(`${r.stdout}\n${r.stderr}`);
  if (findings.length > 0) return { status: "fail", findings };
  if (r.code !== 0) return { status: "error", reason: `\`${cmd.argv.join(" ")}\` exited ${r.code} without type errors:\n${tail(r.stdout + r.stderr, 10)}` };
  return { status: "pass" };
}

export function tail(text: string, n: number): string {
  return text.trimEnd().split("\n").slice(-n).join("\n");
}
