import { describe, expect, it, vi } from "vitest";
import { runHook, type HookIO } from "../../src/core/hookIO.js";
import { gradeSource, gradeTest } from "../fixtures/coverage.js";
import { makeRepo, stopInput, TSCONFIG, WITHOUT_KNIP_JSCPD, type Repo } from "../fixtures/repo.js";

vi.mock("../../src/core/exec.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/core/exec.js")>();
  return { ...real, exec: vi.fn(real.exec) };
});
const { exec } = await import("../../src/core/exec.js");
const { stopSpec } = await import("../../src/hooks/stop.js");
const { check } = await import("../../src/check.js");

// tsconfig that resolves `vitest` types from the fixture's node_modules
const TS = JSON.stringify({ ...JSON.parse(TSCONFIG), compilerOptions: { ...JSON.parse(TSCONFIG).compilerOptions, module: "esnext", moduleResolution: "bundler" } });
const vitestRepo = (files: Record<string, string> = {}) => makeRepo({ ...WITHOUT_KNIP_JSCPD, "tsconfig.json": TS, ...files }).withTsc().withVitest().commit("tools");

async function stop(repo: Repo) {
  vi.mocked(exec).mockClear();
  const out = { stdout: "", stderr: "" };
  const io: HookIO = { stdout: (s) => (out.stdout += s), stderr: (s) => (out.stderr += s), env: { CLAUDE_PROJECT_DIR: repo.root } };
  const code = await runHook(stopSpec, stopInput(repo.root), io);
  const ran = vi.mocked(exec).mock.calls.map(([cmd]) => cmd.split("/").pop() ?? cmd).filter((c) => c !== "git");
  return { code, ...out, ran };
}

async function runCheck(repo: Repo, args: string[] = []) {
  const lines: string[] = [];
  const code = await check(repo.root, args, (s) => lines.push(s));
  return { code, out: lines.join("\n") };
}

describe("Stop group B: tests and coverage", { timeout: 120_000 }, () => {
  it("a type error in one file and a new untested file: a single Stop reports both", async () => {
    const repo = vitestRepo();
    repo.write("src/broken.ts", "export const broken: number = 'x';\n"); // group A: type error
    repo.write("src/fresh.ts", "export const twice = (n: number): number => n * 2;\n"); // group B: 0% coverage
    const r = await stop(repo);
    expect(r.code).toBe(2);
    expect(r.ran).toEqual(expect.arrayContaining(["tsc", "vitest"])); // both groups ran
    expect(r.stderr).toMatch(/src\/broken\.ts\n(\s+-\s+coverage[^\n]*\n)?\s+1\s+TS2322/); // its own 0% coverage line may come first
    expect(r.stderr).toMatch(/src\/fresh\.ts\n\s+-\s+coverage\s+0% lines covered \(min 85\)/);
  });

  it("the combined report is still capped by maxFeedbackLines", async () => {
    const repo = vitestRepo({ ".claude/evuality/config.json": JSON.stringify({ maxFeedbackLines: 10, checks: { knip: false, jscpd: false } }) });
    for (let i = 0; i < 8; i++) repo.write(`src/t${i}.ts`, `export const t${i}: number = 'x';\n`);
    for (let i = 0; i < 8; i++) repo.write(`src/u${i}.ts`, `export const u${i} = ${i};\n`);
    const r = await stop(repo);
    const lines = r.stderr.trimEnd().split("\n");
    expect(lines.length).toBeLessThanOrEqual(10 + 3); // + the "Also:" protected-file warning (config.json is ignored here, so none)
    expect(r.stderr).toMatch(/…and \d+ more findings/);
  });

  it("a new source file without tests blocks Stop at 0%; adding a test that covers it passes", async () => {
    const repo = vitestRepo().write("src/math.ts", "export function half(n: number): number {\n  if (n === 0) {\n    throw new Error('zero');\n  }\n  return n / 2;\n}\n");
    const r = await stop(repo);
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/src\/math\.ts\n\s+-\s+coverage\s+0% lines covered \(min 85\)/);
    repo.write("src/math.test.ts", 'import { expect, it } from "vitest";\nimport { half } from "./math";\nit("halves", () => expect(half(4)).toBe(2));\nit("throws on zero", () => expect(() => half(0)).toThrow("zero"));\n');
    expect(await stop(repo)).toMatchObject({ code: 0, stdout: "", stderr: "" });
  });

  it("a failing test blocks Stop and names the test", async () => {
    const repo = vitestRepo().write("src/grade.ts", gradeSource(true)).write("src/grade.test.ts", gradeTest(true, [1]).replace('toBe("g1")', 'toBe("x")'));
    const r = await stop(repo);
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/src\/grade\.test\.ts\n\s+-\s+test-failed\s+grades: /);
  });

  it("checks.coverage: false skips group B", async () => {
    const repo = vitestRepo({ ".claude/evuality/config.json": '{"checks":{"coverage":false}}' }).write("src/x.ts", "export const x = 1;\n");
    const r = await stop(repo);
    expect(r).toMatchObject({ code: 0, stderr: "" });
    expect(r.ran).not.toContain("vitest");
  });

  it("installing the runner invalidates a remembered warning", async () => {
    // Same package.json before and after: only node_modules changes, which git (and so the diff) never sees.
    const repo = vitestRepo();
    for (const p of ["node_modules/vitest", "node_modules/@vitest/coverage-v8", "node_modules/.bin/vitest"]) repo.rm(p);
    repo.write("src/x.ts", "export const x = 1;\n");
    const first = await stop(repo);
    expect(first.stdout).toMatch(/tests could not run \(not blocking\): vitest not found/);
    expect((await stop(repo)).ran).toEqual([]); // unchanged: the warning is repeated without rerunning
    repo.withVitest();
    expect((await stop(repo)).ran).toContain("vitest");
  });
});

describe("evuality check", { timeout: 120_000 }, () => {
  it("prints every result and every finding (no feedback cap), exit 1", async () => {
    const repo = vitestRepo();
    for (let i = 0; i < 50; i++) repo.write(`src/m${i}.ts`, `export const m${i} = ${i};\n`);
    const r = await runCheck(repo);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/^evuality check: 50 source and 0 test files \(changed since merge-base HEAD main\)/);
    expect(r.out).toMatch(/ {2}pass {5}suppressions\n {2}pass {5}eslint\n {2}pass {5}typecheck\n {2}skipped {2}projectLint: no lint command or script\n {2}skipped {2}knip: disabled in config\n {2}skipped {2}jscpd: disabled in config\n {2}FAIL {5}tests \(50\)/);
    expect(r.out.match(/coverage\s+0% lines covered/g)).toHaveLength(50);
    expect(r.out).not.toMatch(/more findings/);
  });

  it("no retry counter: the same failure keeps exiting 1, and Stop's counter is untouched", async () => {
    const repo = vitestRepo().write("src/b.ts", "export const b: number = 'x';\n");
    for (let i = 0; i < 5; i++) expect((await runCheck(repo)).code).toBe(1);
    expect((await stop(repo)).stderr).toMatch(/attempt 1\/3/);
  });

  it("a group A failure doesn't skip group B: both are run and listed", async () => {
    const r = await runCheck(vitestRepo().write("src/b.ts", "export const b: number = 'x';\n"));
    expect(r.out).toMatch(/FAIL {5}typecheck \(1\)\n[\s\S]*\n {2}FAIL {5}tests \(1\)/); // src/b.ts is also uncovered
    expect(r.out).not.toMatch(/group A failed/);
  });

  it("--all checks unchanged files too; --files checks only the named ones", async () => {
    const repo = vitestRepo({ "src/old.ts": "export const old: any = 1;\n" });
    repo.write("src/new.ts", "export const n = 1;\n");
    const changed = await runCheck(repo);
    expect(changed.out).not.toMatch(/src\/old\.ts/);
    const all = await runCheck(repo, ["--all"]);
    expect(all.out).toMatch(/^evuality check: 2 source and 0 test files \(--all\)/);
    expect(all.out).toMatch(/src\/old\.ts\n(\s+-\s+coverage[^\n]*\n)?\s+1\s+no-explicit-any/);
    const one = await runCheck(repo, ["--files", "src/old.ts"]);
    expect(one.out).toMatch(/^evuality check: 1 source and 0 test files \(--files\)/);
    expect(one.out).not.toMatch(/src\/new\.ts/);
  });

  it("passing repo: exit 0; nothing changed: exit 0; bad args: exit 1", async () => {
    const repo = vitestRepo().write("src/grade.ts", gradeSource(true)).write("src/grade.test.ts", gradeTest(true, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]));
    expect(await runCheck(repo)).toMatchObject({ code: 0, out: expect.stringMatching(/All checks passed\.$/) });
    expect((await runCheck(vitestRepo())).out).toMatch(/nothing to check/);
    expect((await runCheck(repo, ["--bogus"])).code).toBe(1);
    expect((await runCheck(makeRepo({}, { init: false }))).code).toBe(1);
  });
});
