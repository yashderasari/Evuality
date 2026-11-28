import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { baselineCommand } from "../../src/baselineCommand.js";
import { fragmentHash, jscpd, parseJscpd } from "../../src/checks/jscpd.js";
import { knip, parseKnip } from "../../src/checks/knip.js";
import { BASELINE_PATH, newFindings, readBaseline } from "../../src/core/baseline.js";
import { parseConfig } from "../../src/core/config.js";
import { runHook, type HookIO } from "../../src/core/hookIO.js";
import { stopSpec } from "../../src/hooks/stop.js";
import { makeRepo, stopInput, TSCONFIG, type Repo } from "../fixtures/repo.js";

// A small project for knip and jscpd: an entry that uses some of lib's exports, plus a block of code to duplicate.
const TS = JSON.stringify({ compilerOptions: { strict: true, noEmit: true, skipLibCheck: true, module: "esnext", moduleResolution: "bundler" }, include: ["src"] });
const PKG = JSON.stringify({ name: "fixture", type: "module", main: "src/index.ts" });
const INDEX = 'import { used } from "./lib";\nexport const main = used();\n';
const LIB = "export function used(): number {\n  return 1;\n}\nexport function legacyUnused(): number {\n  return 2;\n}\n";
const BLOCK = (name: string) =>
  `export function ${name}(values: number[]): number {\n  let total = 0;\n  for (const v of values) {\n    if (v > 10) {\n      total += v * 2;\n    } else if (v > 5) {\n      total += v + 3;\n    } else {\n      total -= v;\n    }\n  }\n  const scaled = total * 1.5 + values.length;\n  return Math.round(scaled * 100) / 100;\n}\n`;
const config = parseConfig({ thresholds: { duplicateMinTokens: 30 } });
const CONFIG = JSON.stringify({ thresholds: { duplicateMinTokens: 30 } });

/** Committed on main with knip, jscpd and tsc installed. index.ts re-exports dupA/dupB users so knip sees them as used. */
function project(files: Record<string, string> = {}): Repo {
  return makeRepo({
    ".gitignore": "node_modules/\n",
    "package.json": PKG,
    "tsconfig.json": TS,
    ".claude/evuality/config.json": CONFIG,
    "src/index.ts": INDEX,
    "src/lib.ts": LIB,
    ...files,
  })
    .withTsc()
    .withKnipJscpd();
}

async function stop(repo: Repo) {
  const out = { stdout: "", stderr: "" };
  const io: HookIO = { stdout: (s) => (out.stdout += s), stderr: (s) => (out.stderr += s), env: { CLAUDE_PROJECT_DIR: repo.root } };
  const code = await runHook(stopSpec, stopInput(repo.root, `s${Math.random()}`), io);
  return { code, ...out };
}

async function baseline(repo: Repo) {
  const lines: string[] = [];
  const code = await baselineCommand(repo.root, (s) => lines.push(s));
  return { code, out: lines.join("\n") };
}

const keys = (r: Awaited<ReturnType<typeof knip>>) => (r.status === "fail" ? r.findings.map((f) => f.key).sort() : []);

describe("knip and jscpd output shapes (installed knip 6, jscpd 5)", () => {
  it("parseKnip: every issue type, member namespaces, duplicate groups; keys carry no positions", () => {
    const json = {
      issues: [
        { file: "src/lib.ts", exports: [{ name: "x", line: 4, col: 1, pos: 9 }], enumMembers: [{ namespace: "E", name: "B", line: 8 }], duplicates: [[{ name: "b" }, { name: "a" }]], files: [] },
        { file: "src/orphan.ts", files: [{ name: "src/orphan.ts" }] },
        { file: "package.json", dependencies: [{ name: "left-pad", line: 1 }] },
      ],
    };
    expect(parseKnip(json).map((f) => [f.key, f.line, f.message])).toEqual([
      ["knip|exports|src/lib.ts|x", 4, "Unused export: x"],
      ["knip|enumMembers|src/lib.ts|E.B", 8, "Unused enum member: E.B"],
      ["knip|duplicates|src/lib.ts|a|b", undefined, "Duplicate export: a|b"],
      ["knip|files|src/orphan.ts|src/orphan.ts", undefined, "Unused file"],
      ["knip|dependencies|package.json|left-pad", 1, "Unused dependency: left-pad"],
    ]);
    expect(() => parseKnip({ nope: 1 })).toThrow(/issues/);
  });

  it("real knip: unused exports, files and dependencies", async () => {
    const repo = project({ "src/orphan.ts": "export const o = 1;\n", "package.json": JSON.stringify({ ...JSON.parse(PKG), dependencies: { "left-pad": "*" } }) });
    expect(keys(await knip(repo.root, config))).toEqual(["knip|dependencies|package.json|left-pad", "knip|exports|src/lib.ts|legacyUnused", "knip|files|src/orphan.ts|src/orphan.ts"]);
  });

  it("parseJscpd: sorted-file keys, changed-side reporting, ignore re-applied (brace globs)", () => {
    const dup = (a: string, b: string) => ({ lines: 14, tokens: 84, fragment: "code  here\n", firstFile: { name: a, start: 1 }, secondFile: { name: b, start: 5 } });
    const report = { duplicates: [dup("src/z.ts", "src/a.ts"), dup("src/x.gen.ts", "src/a.ts"), dup("src/p.ts", "src/q.ts")] };
    const excluded = (p: string) => /\.gen\.ts$/.test(p);
    const all = parseJscpd(report, "/r", null, excluded);
    expect(all.map((f) => f.key)).toEqual([`jscpd|src/a.ts|src/z.ts|${fragmentHash("code here")}`, `jscpd|src/p.ts|src/q.ts|${fragmentHash("code here")}`]);
    const onlyA = parseJscpd(report, "/r", new Set(["src/a.ts"]), excluded);
    expect(onlyA.map((f) => [f.file, f.line, f.message])).toEqual([["src/a.ts", 5, "14 lines (84 tokens) duplicated in src/z.ts:1"]]);
    expect(fragmentHash("a\n  b")).toBe(fragmentHash("a b")); // whitespace-insensitive
  });

  it("real jscpd: pairs where one side changed; test files and ignore globs skipped", async () => {
    const repo = project({ "src/dupA.ts": BLOCK("a"), "src/dupB.ts": BLOCK("b"), "src/dupA.test.ts": BLOCK("c"), "src/x.gen.ts": BLOCK("d") });
    const cfg = parseConfig({ thresholds: { duplicateMinTokens: 30 }, ignore: ["**/*.{gen,auto}.ts", "node_modules/**"] });
    const r = await jscpd(repo.root, new Set(["src/dupB.ts"]), cfg);
    expect(r.status === "fail" && r.findings.map((f) => f.key.split("|").slice(0, 3).join("|"))).toEqual(["jscpd|src/dupA.ts|src/dupB.ts"]);
    expect(await jscpd(repo.root, new Set(["src/index.ts"]), cfg)).toEqual({ status: "pass" }); // old pair, neither side changed
  });

  it("unparsable output and missing binaries are errors", async () => {
    const harnessKnip = readFileSync("node_modules/knip/bin/knip.js", "utf8");
    const garbage = project().fakeBin("knip", "echo 'not json'; exit 1");
    expect(readFileSync("node_modules/knip/bin/knip.js", "utf8")).toBe(harnessKnip); // faking a linked bin never writes through the link
    expect(await knip(garbage.root, config)).toEqual({ status: "error", reason: expect.stringMatching(/^knip output is not the expected JSON/) });
    const noReport = project().fakeBin("jscpd", "exit 0");
    expect(await jscpd(noReport.root, null, config)).toEqual({ status: "error", reason: expect.stringMatching(/^jscpd wrote no readable report/) });
    const bare = makeRepo({ "package.json": PKG });
    expect(await knip(bare.root, config)).toEqual({ status: "error", reason: expect.stringMatching(/knip not found in node_modules\/\.bin/) });
    expect(await jscpd(bare.root, null, config)).toEqual({ status: "error", reason: expect.stringMatching(/jscpd not found/) });
    const brokenConfig = project({ "knip.json": "{ broken" });
    expect((await knip(brokenConfig.root, config)).status).toBe("error");
  });
});

describe("baseline (plan Phase 5 acceptance, through Stop)", { timeout: 120_000 }, () => {
  it("an unused export that existed before baselining: pass. A new unused export: exit 2", async () => {
    const repo = project();
    expect((await baseline(repo)).code).toBe(0);
    repo.write("src/index.ts", INDEX + "export const touched = 1;\n"); // a change, so Stop runs; `touched` is the entry's own export
    expect(await stop(repo)).toMatchObject({ code: 0, stderr: "" });
    repo.write("src/lib.ts", LIB + "export function newlyUnused(): number {\n  return 3;\n}\n");
    const r = await stop(repo);
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/src\/lib\.ts\n\s+7\s+knip-exports\s+Unused export: newlyUnused/);
    expect(r.stderr).not.toMatch(/legacyUnused/);
  });

  it("a new duplicate block in a changed file: exit 2. An old duplicate between unchanged files: pass", async () => {
    const repo = project({ "src/index.ts": `${INDEX}export { a } from "./oldA";\nexport { b } from "./oldB";\nexport { c } from "./newC";\n`, "src/oldA.ts": BLOCK("a"), "src/oldB.ts": BLOCK("b"), "src/newC.ts": "export const c = 1;\n" });
    expect((await baseline(repo)).code).toBe(0);
    repo.write("src/newC.ts", BLOCK("c"));
    const r = await stop(repo);
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/src\/newC\.ts\n\s+1\s+duplicate\s+14 lines \(\d+ tokens\) duplicated in src\/old[AB]\.ts:1/);
    expect(r.stderr).not.toMatch(/src\/oldA\.ts\n|src\/oldB\.ts\n/); // the old pair isn't reported

    const fresh = project({ "src/index.ts": `${INDEX}export { a } from "./oldA";\nexport { b } from "./oldB";\n`, "src/oldA.ts": BLOCK("a"), "src/oldB.ts": BLOCK("b") });
    fresh.write("src/lib.ts", LIB.replace("return 1;", "return 10;")); // unrelated change; no baseline at all
    expect((await stop(fresh)).stderr).not.toMatch(/duplicate/);
  });

  it("a type error that existed before baselining: pass. A new type error: exit 2", async () => {
    const repo = project({ "src/old.ts": "export const old: number = 'x';\n", "src/index.ts": `${INDEX}export { old } from "./old";\n` });
    expect((await baseline(repo)).out).toMatch(/tsc 1 keys/);
    repo.write("src/lib.ts", LIB + "export const fresh: string = 1;\n");
    repo.write("src/index.ts", `${INDEX}export { old } from "./old";\nexport { fresh, legacyUnused } from "./lib";\n`);
    const r = await stop(repo);
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/src\/lib\.ts\n\s+7\s+TS2322/);
    expect(r.stderr).not.toMatch(/src\/old\.ts/);
  });

  it("a third identical type error in a file with two baselined ones is new (keys are a multiset)", () => {
    const f = (line: number) => ({ checkId: "typecheck", file: "a.ts", line, rule: "TS2322", message: "m", key: "tsc|TS2322|a.ts|h" });
    expect(newFindings([f(9), f(1), f(5)], ["tsc|TS2322|a.ts|h", "tsc|TS2322|a.ts|h"]).map((x) => x.line)).toEqual([9]);
  });
});

describe("baseline keys survive code moving within a file", { timeout: 120_000 }, () => {
  const SHIFT = "// a comment\n// and another\nexport const pad = 0;\n\n";

  it("knip", async () => {
    const repo = project({ "src/index.ts": `${INDEX}export { pad } from "./lib";\n` });
    const before = keys(await knip(repo.root, config));
    repo.write("src/lib.ts", SHIFT + LIB);
    expect(keys(await knip(repo.root, config))).toEqual(before);
    expect(before).toEqual(["knip|exports|src/lib.ts|legacyUnused"]);
  });

  it("jscpd", async () => {
    const repo = project({ "src/dupA.ts": BLOCK("a"), "src/dupB.ts": BLOCK("b") });
    const before = keys(await jscpd(repo.root, null, config));
    repo.write("src/dupB.ts", `${SHIFT}${BLOCK("b")}`);
    const after = await jscpd(repo.root, null, config);
    expect(keys(after)).toEqual(before);
    expect(after.status === "fail" && after.findings[0]?.message).toMatch(/duplicated in src\/dupB\.ts:5|duplicated in src\/dupA\.ts:1/);
  });

  it("tsc (and Stop passes when the baselined error only moved)", async () => {
    const repo = project({ "src/old.ts": "export const old: number = 'x';\n", "src/index.ts": `${INDEX}export { old } from "./old";\n` });
    expect((await baseline(repo)).code).toBe(0);
    repo.write("src/old.ts", "// moved down\n// by these comments\n\nexport const old: number = 'x';\n");
    expect(await stop(repo)).toMatchObject({ code: 0, stderr: "" });
  });
});

describe("evuality baseline command", { timeout: 120_000 }, () => {
  it("writes sorted keys with counts and a timestamp", async () => {
    const repo = project({ "src/orphan.ts": "export const o = 1;\n" });
    const r = await baseline(repo);
    expect(r).toEqual({ code: 0, out: expect.stringMatching(/^evuality baseline: wrote \.claude\/evuality\/baseline\.json \(knip 2, jscpd 0, tsc 0 keys\)\./) });
    const b = JSON.parse(readFileSync(join(repo.root, BASELINE_PATH), "utf8"));
    expect(b).toEqual({ version: 1, createdAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT/), keys: { knip: ["knip|exports|src/lib.ts|legacyUnused", "knip|files|src/orphan.ts|src/orphan.ts"], jscpd: [], tsc: [] } });
  });

  it("refuses when a tool errors (missing knip, missing tsc, broken output) and writes nothing", async () => {
    const noKnip = makeRepo({ "package.json": PKG, "src/a.ts": "1;\n" }).withTsc();
    noKnip.fakeBin("jscpd", "exit 0");
    const r = await baseline(noKnip);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/refusing to write[\s\S]*knip: knip not found[\s\S]*jscpd: jscpd wrote no readable report/);
    expect(readBaseline(noKnip.root).exists).toBe(false);

    const noTsc = project();
    noTsc.rm("node_modules/.bin/tsc");
    const t = await baseline(noTsc);
    expect(t).toMatchObject({ code: 1, out: expect.stringMatching(/typecheck: tsc not found/) });
    expect(readBaseline(noTsc.root).exists).toBe(false);

    const badLint = project({ "package.json": JSON.stringify({ ...JSON.parse(PKG), scripts: { lint: "exit 1" } }), ".claude/evuality/config.json": JSON.stringify({ commands: { lint: ["evuality-no-such-linter"] } }) });
    expect((await baseline(badLint)).out).toMatch(/projectLint: could not start/);
  });

  it("refuses on an invalid config", async () => {
    const repo = project({ ".claude/evuality/config.json": '{"oops":1}' });
    const r = await baseline(repo);
    expect(r).toMatchObject({ code: 1, out: expect.stringMatching(/refusing to write[\s\S]*Invalid config/) });
  });

  it("an existing failing type check is recorded, not refused (fail is not error)", async () => {
    const repo = project({ "src/old.ts": "export const old: number = 'x';\n" });
    expect((await baseline(repo)).code).toBe(0);
  });

  it("the baseline is part of Stop's fingerprint, even when it's gitignored", async () => {
    const repo = project({ ".gitignore": "node_modules/\n.claude/evuality/baseline.json\n" });
    await baseline(repo);
    repo.write("src/index.ts", INDEX + "export const touched = 1;\n");
    const session = { session_id: "same", cwd: repo.root, hook_event_name: "Stop" };
    const io = () => ({ out: { stdout: "", stderr: "" }, h: null as unknown as HookIO });
    const run = async () => {
      const o = io();
      o.h = { stdout: (x) => (o.out.stdout += x), stderr: (x) => (o.out.stderr += x), env: { CLAUDE_PROJECT_DIR: repo.root } };
      return { code: await runHook(stopSpec, JSON.stringify(session), o.h), ...o.out };
    };
    expect((await run()).code).toBe(0);
    repo.rm(BASELINE_PATH); // no diff change: only the fingerprint's baseline input notices
    const r = await run();
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/legacyUnused/);
  });

  it("a corrupt baseline counts as empty, with a warning", async () => {
    const repo = project({ ".claude/evuality/baseline.json": "{ corrupt" });
    repo.write("src/lib.ts", LIB.replace("return 1;", "return 11;"));
    const r = await stop(repo);
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/legacyUnused[\s\S]*Also: [\s\S]*baseline\.json is invalid/);
  });
});

describe("coverageExclude", { timeout: 120_000 }, () => {
  it("a matching file at 0% coverage passes, and still fails lint rules", async () => {
    const { testsAndCoverage } = await import("../../src/checks/coverage/tests.js");
    const repo = makeRepo({ "src/gen/api.ts": "export const api = (n: number): number => n;\n" }).withVitest();
    const cfg = parseConfig({ coverageExclude: ["src/gen/**"] });
    expect(await testsAndCoverage(repo.root, ["src/gen/api.ts"], cfg)).toEqual({ status: "pass" });
    expect((await testsAndCoverage(repo.root, ["src/gen/api.ts"], parseConfig({}))).status).toBe("fail");
    const { runHarnessEslint } = await import("../../src/checks/eslintRules.js");
    repo.write("src/gen/api.ts", "export const api = (n: any): number => n;\n");
    expect((await runHarnessEslint(repo.root, ["src/gen/api.ts"], cfg)).status).toBe("fail");
  });

  it("defaults to empty and is validated like every other key", () => {
    expect(parseConfig({}).coverageExclude).toEqual([]);
    expect(() => parseConfig({ coverageExclude: "src/**" })).toThrow(/coverageExclude/);
  });
});

describe("guard and doctor", { timeout: 60_000 }, () => {
  it("the guard blocks Claude from re-baselining; reading the baseline is fine", async () => {
    const { guard } = await import("../../src/hooks/guard.js");
    const root = makeRepo({ "tsconfig.json": TSCONFIG }).root;
    const bash = (command: string) => guard({ tool_name: "Bash", tool_input: { command } }, root).kind;
    expect(bash("npx evuality baseline")).toBe("block");
    expect(bash("node node_modules/evuality/dist/cli.js baseline")).toBe("block");
    expect(bash("./node_modules/.bin/evuality baseline && git add -A")).toBe("block");
    expect(bash("npx evuality check --all")).toBe("pass");
    expect(bash("cat .claude/evuality/baseline.json")).toBe("pass");
  });

  it("doctor shows whether a baseline exists, when it was made, and its key counts", async () => {
    const { spawnSync } = await import("node:child_process");
    const { resolve } = await import("node:path");
    const repo = project({ "src/orphan.ts": "export const o = 1;\n" });
    const doctor = () => spawnSync("node", [resolve("dist/cli.js"), "doctor"], { cwd: repo.root, encoding: "utf8", env: { ...process.env, CLAUDE_PROJECT_DIR: repo.root } });
    expect(doctor().stdout).toMatch(/warn\s+baseline\s+missing \.claude\/evuality\/baseline\.json/);
    await baseline(repo);
    const created = (JSON.parse(readFileSync(join(repo.root, BASELINE_PATH), "utf8")) as { createdAt: string }).createdAt;
    expect(doctor().stdout).toMatch(new RegExp(`ok\\s+baseline\\s+\\.claude/evuality/baseline\\.json created ${created.replace(/\./g, "\\.")} \\(knip 2, jscpd 0, tsc 0 keys\\)`));
    repo.write(BASELINE_PATH, '{"version":2}');
    const bad = doctor();
    expect(bad.status).toBe(1);
    expect(bad.stdout).toMatch(/FAIL\s+baseline\s+\.claude\/evuality\/baseline\.json is invalid/);
  });
});
