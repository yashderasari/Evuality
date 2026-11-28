import { describe, expect, it } from "vitest";
import type { Finding } from "../../src/checks/types.js";
import { formatFindings } from "../../src/core/report.js";

const f = (file: string | undefined, line: number | undefined, rule = "complexity"): Finding => ({
  checkId: "eslint",
  ...(file !== undefined && { file }),
  ...(line !== undefined && { line }),
  rule,
  message: `msg ${line ?? "-"}`,
  key: `k|${file}|${line}`,
});

describe("report", () => {
  it("groups by file, sorts by line, shows attempt", () => {
    const out = formatFindings([f("src/b.ts", 9), f("src/a.ts", 88), f("src/a.ts", 42), f(undefined, undefined, "coverage")], {
      maxLines: 40,
      attempt: { n: 2, max: 3 },
    });
    expect(out.split("\n")).toEqual([
      "Quality gate failed (attempt 2/3). Fix the root cause.",
      "Do not add suppression comments, skip tests, or edit harness/lint/test configs.",
      "If fixing this needs a decision from the user, such as code they wrote on purpose, ask them and end your turn without changes.",
      "",
      "src/a.ts",
      "  42  complexity           msg 42",
      "  88  complexity           msg 88",
      "src/b.ts",
      "   9  complexity           msg 9",
      "(project)",
      "   -  coverage             msg -",
    ]);
  });

  it("caps output at maxLines and counts the rest", () => {
    const findings = Array.from({ length: 100 }, (_, i) => f(`src/f${i % 7}.ts`, i));
    const out = formatFindings(findings, { maxLines: 40 });
    const lines = out.split("\n");
    expect(lines.length).toBeLessThanOrEqual(40);
    const shown = lines.filter((l) => /^\s+\d+\s{2}/.test(l)).length;
    expect(lines.at(-1)).toBe(`…and ${100 - shown} more findings (run \`npx evuality check\` to see all)`);
    expect(lines.at(-3)).toMatch(/^\s+\d+\s{2}complexity/); // no dangling file header before the tail
  });

  it("renders multi-line messages as indented continuation lines, counted against the cap", () => {
    const multi: Finding = { checkId: "lint", rule: "lint", message: "`npm run lint` exited 1:\nline a\nline b\n", key: "k" };
    const out = formatFindings([multi], { maxLines: 40 }).split("\n");
    expect(out.slice(4)).toEqual(["(project)", "   -  lint                 `npm run lint` exited 1:", "      line a", "      line b"]);
    const long: Finding = { ...multi, message: Array.from({ length: 100 }, (_, i) => `l${i}`).join("\n") };
    expect(formatFindings([long, f("a.ts", 1)], { maxLines: 20 }).split("\n").length).toBeLessThanOrEqual(20);
  });

  it("does not truncate when it fits exactly", () => {
    const out = formatFindings([f("a.ts", 1), f("a.ts", 2)], { maxLines: 7 });
    expect(out.split("\n")).toHaveLength(7);
    expect(out).not.toContain("more findings");
  });
});
