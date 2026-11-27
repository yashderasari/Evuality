import { readFileSync } from "node:fs";
import { relative, resolve, sep } from "node:path";
import type { ESLint as ESLintType } from "eslint";
import type { Config } from "../core/config.js";
import type { CheckResult, Finding } from "./types.js";

/**
 * Harness ESLint on repo-relative files (PLAN §10). ESLint and its plugins load lazily from the harness's
 * own node_modules: Node resolves imports from this file's real path, so a `file:` symlink install still
 * uses the harness copies. Any throw (missing module, crash, timeout) is `error`; lint findings are `fail`.
 */
export async function runHarnessEslint(root: string, files: string[], config: Config): Promise<CheckResult> {
  if (files.length === 0) return { status: "skipped", reason: "no files" };
  let results: ESLintType.LintResult[];
  try {
    results = await withTimeout(lint(root, files, config), config.timeoutsSec.eslint * 1000);
  } catch (e) {
    return { status: "error", reason: `harness ESLint failed: ${e instanceof Error ? e.message : String(e)}` };
  }
  const findings = results.flatMap((r) => toFindings(r, root));
  return findings.length > 0 ? { status: "fail", findings } : { status: "pass" };
}

async function lint(root: string, files: string[], config: Config): Promise<ESLintType.LintResult[]> {
  const [{ ESLint }, { harnessConfig }] = await Promise.all([import("eslint"), import("../eslint/harnessConfig.js")]);
  const eslint = new ESLint({
    cwd: root,
    overrideConfigFile: true, // ignore the project's eslint config entirely
    overrideConfig: harnessConfig(config),
    allowInlineConfig: false, // eslint-disable comments have no effect
  });
  return eslint.lintFiles(files.map((f) => resolve(root, f)));
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms / 1000}s`)), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

function toFindings(r: ESLintType.LintResult, root: string): Finding[] {
  const file = relative(root, r.filePath).split(sep).join("/");
  let lines: string[] | null = null;
  const source = () => (lines ??= (r.source ?? readFileSync(r.filePath, "utf8")).split("\n"));
  const out: Finding[] = [];
  for (const m of r.messages) {
    if (!m.fatal && m.ruleId === null) continue; // "file ignored" notices etc.
    const rule = m.fatal ? "parse-error" : (m.ruleId ?? "unknown").replace(/^.*\//, "");
    const name = FUNCTION_RULES.has(rule) ? functionName(m, source) : null;
    out.push({
      checkId: "eslint",
      file,
      line: m.line,
      rule,
      message: m.message,
      key: `eslint|${rule}|${file}|${name ?? m.line}`,
    });
  }
  return out;
}

const FUNCTION_RULES = new Set(["complexity", "cognitive-complexity"]); // rules that report on a function

/** Function name for stable keys: quoted in core messages ("Function 'handle' has…"), else the reported token. */
function functionName(m: ESLintType.LintResult["messages"][number], source: () => string[]): string | null {
  const quoted = /'([\w$.#]+)'/.exec(m.message)?.[1];
  if (quoted) return quoted;
  if (m.endLine !== m.line || m.endColumn === undefined) return null;
  const token = source()[m.line - 1]?.slice(m.column - 1, m.endColumn - 1) ?? "";
  return /^[\w$]+$/.test(token) ? token : null;
}
