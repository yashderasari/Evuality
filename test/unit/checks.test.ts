import { mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { projectLint } from "../../src/checks/projectLint.js";
import { scanSuppressions, splitComment } from "../../src/checks/suppressions.js";
import { parseTsc, typecheck } from "../../src/checks/typecheck.js";
import { parseConfig } from "../../src/core/config.js";
import { exec } from "../../src/core/exec.js";
import type { AddedLine } from "../../src/core/git.js";
import { execProblem, resolveBin } from "../../src/core/resolve.js";
import { cleanOldState, readState, writeState } from "../../src/core/state.js";
import { makeRepo, tsRepo } from "../fixtures/repo.js";

const config = parseConfig({});
const lines = (...texts: string[]): AddedLine[] => texts.map((text, i) => ({ line: i + 1, text }));
const rules = (r: ReturnType<typeof scanSuppressions>) => (r.status === "fail" ? r.findings.map((f) => `${f.file}:${f.line}:${f.rule}`) : []);

describe("suppressions", () => {
  it("flags every pattern in §11", () => {
    const added = new Map([
      ["src/a.ts", lines("// eslint-disable-next-line x", "/* eslint-disable */", "x; // @ts-ignore", "// @ts-nocheck", "/* istanbul ignore next */", "// c8 ignore start", " * v8 ignore next")],
      ["src/a.test.ts", lines('it.skip("x", f);', 'describe.only("x", f);', 'it.todo("x");', 'xit("x", f);', 'xdescribe("x", f);', 'test.fails("x", f);')],
    ]);
    expect(rules(scanSuppressions(added, new Set(["src/a.test.ts"]), config))).toEqual([
      "src/a.ts:1:no-eslint-disable",
      "src/a.ts:2:no-eslint-disable",
      "src/a.ts:3:no-ts-suppress",
      "src/a.ts:4:no-ts-suppress",
      "src/a.ts:5:no-coverage-ignore",
      "src/a.ts:6:no-coverage-ignore",
      "src/a.ts:7:no-coverage-ignore",
      ...[1, 2, 3, 4, 5, 6].map((n) => `src/a.test.ts:${n}:no-test-skip`),
    ]);
  });

  it("keeps false positives low", () => {
    const added = new Map([
      ["src/a.ts", lines('const s = "eslint-disable";', "const url = 'http://x/@ts-ignore';", "stream.skip(2);", "list.only(1);")],
      ["src/b.test.ts", lines("// remember: never use .only( in commits", 'const msg = "skip";')],
    ]);
    expect(scanSuppressions(added, new Set(["src/b.test.ts"]), config)).toEqual({ status: "pass" });
  });

  it("allowlist exempts by file glob and rule", () => {
    const added = new Map([["gen/x.ts", lines("/* eslint-disable */", "// @ts-ignore")]]);
    const cfg = parseConfig({ suppressionAllowlist: [{ file: "gen/**", rule: "no-eslint-disable" }] });
    expect(rules(scanSuppressions(added, new Set(), cfg))).toEqual(["gen/x.ts:2:no-ts-suppress"]);
  });

  it("splitComment", () => {
    expect(splitComment("a(); // b")).toEqual({ code: "a(); ", comment: "// b" });
    expect(splitComment("  * doc line")).toEqual({ code: "", comment: "  * doc line" });
    expect(splitComment("fetch('https://x')")).toEqual({ code: "fetch('https://x')", comment: "" });
  });
});

describe("typecheck", () => {
  it("parses diagnostics, continuation lines and global errors", () => {
    const out = [
      "src/a.ts(3,7): error TS2322: Type 'string' is not assignable to type 'number'.",
      "src/b c.ts(10,1): error TS2345: Argument of type 'X' is not assignable to parameter of type 'Y'.",
      "  Types of property 'a' are incompatible.",
      "error TS5083: Cannot read file 'base.json'.",
      "Found 3 errors.",
    ].join("\n");
    expect(parseTsc(out).map((f) => [f.file, f.line, f.rule, f.message])).toEqual([
      ["src/a.ts", 3, "TS2322", "Type 'string' is not assignable to type 'number'."],
      ["src/b c.ts", 10, "TS2345", "Argument of type 'X' is not assignable to parameter of type 'Y'.\n  Types of property 'a' are incompatible."],
      [undefined, undefined, "TS5083", "Cannot read file 'base.json'."],
    ]);
  });

  it("reports all type errors, including unchanged files", async () => {
    const r = tsRepo({ "src/old.ts": "export const o: number = 'x';\n" });
    const res = await typecheck(r.root, config);
    expect(res.status === "fail" && res.findings.map((f) => f.file)).toEqual(["src/old.ts"]);
  });

  it("command order: commands.typecheck, then the typecheck script, then node_modules/.bin/tsc", async () => {
    const r = tsRepo({ "src/bad.ts": "export const b: number = 'x';\n" });
    r.write("package.json", JSON.stringify({ scripts: { typecheck: "echo 'src/s.ts(1,1): error TS1: from script'; exit 2" } }));
    const viaScript = await typecheck(r.root, config);
    expect(viaScript.status === "fail" && viaScript.findings[0]?.message).toBe("from script");
    const cfg = parseConfig({ commands: { typecheck: ["sh", "-c", "echo 'src/c.ts(1,1): error TS1: from config'; exit 1"] } });
    const viaConfig = await typecheck(r.root, cfg);
    expect(viaConfig.status === "fail" && viaConfig.findings[0]?.message).toBe("from config");
  });

  it("the target repo's tsc runs, not the harness's TypeScript", async () => {
    const r = makeRepo({ "tsconfig.json": "{}", "src/a.ts": "1;\n" }).fakeBin(
      "tsc",
      'if [ "$1" = "--version" ]; then echo "Version 0.0.0-fake"; exit 0; fi\necho "src/a.ts(1,1): error TS9999: fake tsc ran with: $*"; exit 2',
    );
    const res = await typecheck(r.root, config);
    expect(res.status === "fail" && res.findings[0]?.message).toBe("fake tsc ran with: --noEmit -p tsconfig.json --pretty false");
    expect((await exec(join(r.root, "node_modules/.bin/tsc"), ["--version"], { cwd: r.root, timeoutMs: 5000 })).stdout).toBe("Version 0.0.0-fake\n");
  });

  it("skipped without command, script or tsconfig.json; error when tsc is missing", async () => {
    expect((await typecheck(makeRepo({ "a.ts": "1;\n" }).root, config)).status).toBe("skipped");
    const res = await typecheck(makeRepo({ "tsconfig.json": "{}" }).root, config);
    expect(res).toEqual({ status: "error", reason: expect.stringMatching(/tsc not found in node_modules\/\.bin/) });
  });

  it("nonzero exit without diagnostics, timeout, truncated output and spawn failure are errors", async () => {
    const root = makeRepo({}).root;
    const run = (argv: string[], extra = {}) => typecheck(root, parseConfig({ commands: { typecheck: argv }, ...extra }));
    expect(await run(["sh", "-c", "echo boom; exit 3"])).toEqual({ status: "error", reason: expect.stringMatching(/exited 3 without type errors:\nboom/) });
    expect(await run(["sh", "-c", "sleep 5"], { timeoutsSec: { typecheck: 0.2 } })).toEqual({ status: "error", reason: expect.stringMatching(/timed out after 0\.2s/) });
    expect(await run(["sh", "-c", "head -c 11000000 /dev/zero; echo 'a.ts(1,1): error TS1: x'"])).toEqual({ status: "error", reason: expect.stringMatching(/more than 10 MB/) });
    expect(await run(["evuality-no-such-tool"])).toEqual({ status: "error", reason: expect.stringMatching(/could not start `evuality-no-such-tool`: ENOENT/) });
  });
});

describe("projectLint", () => {
  it("lint script: exit 0 passes, nonzero fails with the last 30 lines, none is skipped", async () => {
    const r = makeRepo({});
    expect((await projectLint(r.root, config)).status).toBe("skipped");
    r.write("package.json", JSON.stringify({ scripts: { lint: "exit 0" } }));
    expect(await projectLint(r.root, config)).toEqual({ status: "pass" });
    r.write("package.json", JSON.stringify({ scripts: { lint: "for i in $(seq 1 40); do echo line$i; done; exit 1" } }));
    const res = await projectLint(r.root, config);
    const msg = res.status === "fail" ? (res.findings[0]?.message ?? "") : "";
    expect(msg.split("\n")[0]).toBe("`npm run --silent lint` exited 1:");
    expect(msg.split("\n").slice(1)).toEqual(Array.from({ length: 30 }, (_, i) => `line${i + 11}`));
  });

  it("configured command overrides; spawn failure and timeout are errors", async () => {
    const root = makeRepo({}).root;
    expect((await projectLint(root, parseConfig({ commands: { lint: ["evuality-no-such-linter"] } }))).status).toBe("error");
    const slow = parseConfig({ commands: { lint: ["sleep", "5"] }, timeoutsSec: { lint: 0.2 } });
    expect(await projectLint(root, slow)).toEqual({ status: "error", reason: expect.stringMatching(/timed out/) });
  });
});

describe("resolve", () => {
  it("bad working directory is reported separately from a missing binary", async () => {
    expect(resolveBin("/nonexistent/evu", "tsc")).toEqual({ ok: false, reason: expect.stringMatching(/working directory does not exist/) });
    expect(resolveBin(makeRepo({}).root, "tsc")).toEqual({ ok: false, reason: expect.stringMatching(/tsc not found/) });
    const r = await exec("tsc", [], { cwd: "/nonexistent/evu", timeoutMs: 5000 });
    expect(execProblem(r, "/nonexistent/evu", ["tsc"], 1)).toMatch(/working directory does not exist/);
    const missing = await exec("evuality-nope", [], { cwd: tmpdir(), timeoutMs: 5000 });
    expect(execProblem(missing, tmpdir(), ["evuality-nope"], 1)).toMatch(/could not start `evuality-nope`/);
  });

  it("never falls back to PATH or the harness's own node_modules", () => {
    expect(resolveBin(makeRepo({}).root, "vitest").ok).toBe(false); // harness has vitest; target doesn't
  });
});

describe("state", () => {
  it("round-trips atomically, survives corruption, hashes unsafe session ids", () => {
    const dir = mkdtempSync(join(tmpdir(), "evu-state-"));
    const fresh = { failures: 0, lastPassFingerprint: null, lastWarnFingerprint: null, lastWarning: null, lastFailFingerprint: null, lastFailFindings: null, sessionHead: null, integrity: null };
    expect(readState(dir, "s")).toEqual(fresh);
    writeState(dir, "s", { failures: 2, lastPassFingerprint: "abc" });
    expect(readState(dir, "s")).toEqual({ ...fresh, failures: 2, lastPassFingerprint: "abc" });
    writeState(dir, "s", { sessionHead: "h1" });
    writeState(dir, "s", { failures: 0 }); // updates merge: other fields survive
    expect(readState(dir, "s")).toEqual({ ...fresh, lastPassFingerprint: "abc", sessionHead: "h1" });
    writeFileSync(join(dir, "stop-s.json"), "{ corrupt");
    expect(readState(dir, "s")).toEqual(fresh);
    writeState(dir, "../../escape", { failures: 1, lastPassFingerprint: null });
    expect(readState(dir, "../../escape").failures).toBe(1);
  });

  it("deletes state files older than 7 days", () => {
    const dir = mkdtempSync(join(tmpdir(), "evu-state-"));
    writeState(dir, "old", { failures: 1, lastPassFingerprint: null });
    writeState(dir, "new", { failures: 1, lastPassFingerprint: null });
    const eightDaysAgo = (Date.now() - 8 * 86400_000) / 1000;
    utimesSync(join(dir, "stop-old.json"), eightDaysAgo, eightDaysAgo);
    cleanOldState(dir);
    expect(readState(dir, "old").failures).toBe(0);
    expect(readState(dir, "new").failures).toBe(1);
  });
});
