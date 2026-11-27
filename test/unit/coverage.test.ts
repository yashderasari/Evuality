import { describe, expect, it } from "vitest";
import { coverageIncludes, detectRunner, escapeGlob, INCLUDE_BUDGET, testsAndCoverage } from "../../src/checks/coverage/tests.js";
import type { CheckResult } from "../../src/checks/types.js";
import { parseConfig } from "../../src/core/config.js";
import { gradeSource, gradeTest } from "../fixtures/coverage.js";
import { makeRepo, type Repo } from "../fixtures/repo.js";

const config = parseConfig({});
const messages = (r: CheckResult) => (r.status === "fail" ? r.findings.map((f) => `${f.file ?? "-"}: ${f.rule}: ${f.message}`) : []);

describe("coverage include globs", () => {
  it("escapes glob syntax so special paths match only themselves", () => {
    expect(escapeGlob("src/(group)/[id].ts")).toBe("src/\\(group\\)/\\[id\\].ts");
    expect(escapeGlob("src/!x/@scope/a+b{c}*?.ts")).toBe("src/\\!x/\\@scope/a\\+b\\{c\\}\\*\\?.ts");
  });

  it("one exact glob per file while under budget; directory globs past it; never over budget", () => {
    expect(coverageIncludes(["src/a.ts", "b.ts"])).toEqual(["src/a.ts", "b.ts"]);
    const many = Array.from({ length: 600 }, (_, i) => `packages/pkg${i % 7}/src/deeply/nested/module-with-a-long-name-${"x".repeat(60)}-${i}.ts`);
    const globs = coverageIncludes(many);
    expect(globs).toEqual(Array.from({ length: 7 }, (_, i) => `packages/pkg${i}/src/deeply/nested/*`));
    const huge = Array.from({ length: 5000 }, (_, i) => `d${i}/${"y".repeat(40)}.ts`);
    const tops = coverageIncludes(huge);
    expect(tops.reduce((n, g) => n + g.length, 0)).toBeLessThanOrEqual(INCLUDE_BUDGET);
    expect(coverageIncludes(Array.from({ length: 20000 }, (_, i) => `top${i}/f.ts`))).toEqual(["**"]);
  });

  it("detects vitest before jest, else nothing", () => {
    expect(detectRunner(makeRepo({ "package.json": '{"devDependencies":{"jest":"*","vitest":"*"}}' }).root)).toBe("vitest");
    expect(detectRunner(makeRepo({ "package.json": '{"dependencies":{"jest":"*"}}' }).root)).toBe("jest");
    expect(detectRunner(makeRepo({ "package.json": "{}" }).root)).toBeNull();
    expect(detectRunner(makeRepo({}).root)).toBeNull();
  });
});

type Kit = { name: "vitest" | "jest"; esm: boolean; ext: string; setup: (r: Repo) => Repo; brokenConfig: [string, string] };
const KITS: Kit[] = [
  { name: "vitest", esm: true, ext: "ts", setup: (r) => r.withVitest(), brokenConfig: ["vitest.config.ts", "export default {\n"] },
  { name: "jest", esm: false, ext: "js", setup: (r) => r.withJest(), brokenConfig: ["jest.config.js", "module.exports = {\n"] },
];

describe.each(KITS)("tests and coverage with $name (fixtures)", { timeout: 120_000 }, ({ name, esm, ext, setup, brokenConfig }) => {
  const repo = (files: Record<string, string>) => setup(makeRepo(files));
  const src = `src/grade.${ext}`;
  const test = `src/grade.test.${ext}`;
  const sleepTest = esm
    ? 'import { it } from "vitest";\nit("slow", async () => { await new Promise((r) => setTimeout(r, 20000)); }, 30000);\n'
    : 'test("slow", async () => { await new Promise((r) => setTimeout(r, 20000)); }, 30000);\n';

  it("a failing test: fail, naming the test and its first error line", async () => {
    const r = await testsAndCoverage(repo({ [src]: gradeSource(esm), [test]: gradeTest(esm, [1]).replace('toBe("g1")', 'toBe("wrong")') }).root, [src], config);
    expect(messages(r)).toEqual([expect.stringMatching(new RegExp(`^src/grade\\.test\\.${ext}: test-failed: grades: .*(expected|Expected).*`))]);
  });

  it("a changed file at ~50% coverage: fail", async () => {
    const r = await testsAndCoverage(repo({ [src]: gradeSource(esm), [test]: gradeTest(esm, [9]) }).root, [src], config);
    expect(messages(r)).toEqual([expect.stringMatching(new RegExp(`^${src}: coverage: 5\\d(\\.\\d+)?% lines covered \\(min 85\\)$`))]);
  });

  it("a changed file at ~90% coverage: pass", async () => {
    expect(await testsAndCoverage(repo({ [src]: gradeSource(esm), [test]: gradeTest(esm, [1, 2, 3, 4, 5, 6, 7, 8, 9]) }).root, [src], config)).toEqual({ status: "pass" });
  });

  it("a new file with no tests: fail at 0%, even when no test file exists at all", async () => {
    const extra = `src/extra.${ext}`;
    const body = esm ? "export const extra = (n: number): number => n * 2;\n" : "module.exports = { extra: (n) => n * 2 };\n";
    const withTests = await testsAndCoverage(repo({ [src]: gradeSource(esm), [test]: gradeTest(esm, [1, 2, 3, 4, 5, 6, 7, 8, 9]), [extra]: body }).root, [src, extra], config);
    expect(messages(withTests)).toEqual([`${extra}: coverage: 0% lines covered (min 85)`]);
    const noTests = await testsAndCoverage(repo({ [extra]: body }).root, [extra], config);
    // jest omits never-loaded files from the summary when no test runs at all; both count as 0%
    expect(messages(noTests)).toEqual([expect.stringMatching(new RegExp(`^${extra}: coverage: 0% lines covered \\(min 85\\)`))]);
  });

  it("a broken test config: error, not fail", async () => {
    const r = await testsAndCoverage(repo({ [src]: gradeSource(esm), [test]: gradeTest(esm, [1]), [brokenConfig[0]]: brokenConfig[1] }).root, [src], config);
    expect(r).toEqual({ status: "error", reason: expect.stringMatching(new RegExp(`^${name} wrote no readable results \\(broken test config\\?\\)`)) });
  });

  it("a runner timeout: error", async () => {
    const r = await testsAndCoverage(repo({ [src]: gradeSource(esm), [test]: sleepTest }).root, [src], parseConfig({ timeoutsSec: { tests: 3 } }));
    expect(r).toEqual({ status: "error", reason: `${name} timed out after 3s (timeoutsSec.tests)` });
  });

  it("a test file that fails to load: fail (test-suite-failed), not error", async () => {
    const r = await testsAndCoverage(repo({ [src]: gradeSource(esm), [test]: `${gradeTest(esm, [1])}\nthis is not valid syntax (\n` }).root, [src], config);
    expect(messages(r)).toEqual([expect.stringMatching(new RegExp(`^src/grade\\.test\\.${ext}: test-suite-failed: Test file failed to run: `))]);
  });

  it("paths with glob characters are matched exactly", async () => {
    const special = `src/(group)/[id].${ext}`;
    const body = esm ? "export const id = (n: number): number => n + 1;\n" : "module.exports = { id: (n) => n + 1 };\n";
    const t = esm
      ? 'import { expect, it } from "vitest";\nimport { id } from "./(group)/[id]";\nit("id", () => expect(id(1)).toBe(2));\n'
      : 'const { id } = require("./(group)/[id]");\ntest("id", () => expect(id(1)).toBe(2));\n';
    expect(await testsAndCoverage(repo({ [special]: body, [`src/id.test.${ext}`]: t }).root, [special], config)).toEqual({ status: "pass" });
  });

  it("a changed file with no executable lines (types only) passes", async () => {
    const types = `src/types.${ext}`;
    const body = esm ? "export type Grade = string;\nexport interface Row { id: number }\n" : "// only a comment\n";
    expect(await testsAndCoverage(repo({ [src]: gradeSource(esm), [test]: gradeTest(esm, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]), [types]: body }).root, [src, types], config)).toEqual({ status: "pass" });
  });

  it("the runner declared but not installed: error", async () => {
    const r = makeRepo({ "package.json": JSON.stringify({ devDependencies: { [name]: "*" } }), [src]: gradeSource(esm) });
    expect(await testsAndCoverage(r.root, [src], config)).toEqual({ status: "error", reason: expect.stringMatching(new RegExp(`${name} not found in node_modules/\\.bin`)) });
  });

  it("the repo's own coverage directory is left untouched", async () => {
    const r = repo({ [src]: gradeSource(esm), [test]: gradeTest(esm, [9]) });
    await testsAndCoverage(r.root, [src], config);
    expect(r.git("status", "--porcelain", "--ignored")).not.toMatch(/coverage/);
  });
});

describe("tests and coverage: more", { timeout: 180_000 }, () => {
  it("no vitest or jest dependency: skipped", async () => {
    expect((await testsAndCoverage(makeRepo({ "package.json": "{}" }).root, ["a.ts"], config)).status).toBe("skipped");
  });

  it("commands.test overrides the command but keeps the result flags", async () => {
    const r = makeRepo({ "src/grade.ts": gradeSource(true), "src/grade.test.ts": gradeTest(true, [9]) }).withVitest();
    const cfg = parseConfig({ commands: { test: ["node", "node_modules/vitest/vitest.mjs", "run"] } });
    expect(messages(await testsAndCoverage(r.root, ["src/grade.ts"], cfg))).toEqual([expect.stringMatching(/coverage: 5\d/)]);
  });

  it("results but no coverage summary (e.g. no coverage provider installed): error, not fail", async () => {
    // A runner that writes passing results and nothing else. (A real fixture can't lose @vitest/coverage-v8:
    // the symlinked vitest resolves it from the harness's own node_modules.)
    const fake = "const f = process.argv.find((a) => a.startsWith('--outputFile=')).slice(13); require('fs').writeFileSync(f, JSON.stringify({ numFailedTests: 0, testResults: [] }));";
    const r = makeRepo({ "package.json": '{"devDependencies":{"vitest":"*"}}', "src/a.ts": "export const a = 1;\n" });
    const res = await testsAndCoverage(r.root, ["src/a.ts"], parseConfig({ commands: { test: ["node", "-e", fake, "--"] } }));
    expect(res).toEqual({ status: "error", reason: expect.stringMatching(/^vitest wrote no coverage summary \(is a coverage provider installed/) });
  });

  it("600 changed files with long names: no argument-length failure, every file reported", async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 600; i++) files[`src/area${i % 6}/a-long-module-name-${"z".repeat(100)}-${i}.ts`] = `export const v${i} = ${i};\n`;
    const r = makeRepo({ ...files, "src/grade.ts": gradeSource(true), "src/grade.test.ts": gradeTest(true, [1, 2, 3, 4, 5, 6, 7, 8, 9]) }).withVitest();
    const changed = Object.keys(files);
    expect(changed.reduce((n, f) => n + f.length, 0)).toBeGreaterThan(INCLUDE_BUDGET); // forces the directory-glob path
    const res = await testsAndCoverage(r.root, [...changed, "src/grade.ts"], config);
    expect(res.status).toBe("fail");
    const found = res.status === "fail" ? res.findings : [];
    expect(found).toHaveLength(600);
    expect(found.every((f) => f.message === "0% lines covered (min 85)")).toBe(true); // in the summary, not "missing"
  });
});
