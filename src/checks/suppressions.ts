import picomatch from "picomatch";
import type { Config } from "../core/config.js";
import type { AddedLine } from "../core/git.js";
import type { CheckResult, Finding } from "./types.js";

// Suppression scan on added lines (PLAN §11). Comment patterns match only inside comments; test-skip
// patterns only in code of test files, so `stream.skip(2)` in source or "use .only(" in a comment is fine.

const COMMENT_RULES: [RegExp, string][] = [
  [/eslint-disable/, "no-eslint-disable"],
  [/@ts-(?:ignore|nocheck)\b/, "no-ts-suppress"],
  [/\b(?:istanbul|c8|v8)\s+ignore\b/, "no-coverage-ignore"],
];
const TEST_SKIP = /\.(?:skip|only|todo)\s*\(|\b(?:xit|xdescribe)\s*\(|\btest\.fails\s*\(/;

/** Split a line into code and comment parts (best effort: `//`, `/* … *\/`, and block-comment body lines). */
export function splitComment(line: string): { code: string; comment: string } {
  const t = line.trimStart();
  if (t.startsWith("*") || t.startsWith("/*") || t.startsWith("//")) return { code: "", comment: line };
  const m = /(?<![:"'`])\/\/|\/\*/.exec(line); // skip `://` in URLs and obvious string starts
  return m ? { code: line.slice(0, m.index), comment: line.slice(m.index) } : { code: line, comment: "" };
}

export function scanSuppressions(added: Map<string, AddedLine[]>, testFiles: Set<string>, config: Config): CheckResult {
  const allow = config.suppressionAllowlist.map((a) => ({ file: picomatch(a.file, { dot: true }), rule: a.rule }));
  const allowed = (file: string, rule: string) => allow.some((a) => a.rule === rule && a.file(file));
  const findings: Finding[] = [];
  const add = (file: string, l: AddedLine, rule: string, what: string) => {
    if (allowed(file, rule)) return;
    const text = l.text.trim();
    findings.push({ checkId: "suppressions", file, line: l.line, rule, message: `Added ${what}: ${text}`, key: `suppressions|${rule}|${file}|${text}` });
  };

  for (const [file, lines] of added) {
    for (const l of lines) {
      const { code, comment } = splitComment(l.text);
      for (const [re, rule] of COMMENT_RULES) if (re.test(comment)) add(file, l, rule, "suppression comment");
      if (testFiles.has(file) && TEST_SKIP.test(code)) add(file, l, "no-test-skip", "skipped/focused test");
    }
  }
  return findings.length > 0 ? { status: "fail", findings } : { status: "pass" };
}
