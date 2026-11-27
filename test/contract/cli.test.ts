import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const CLI = resolve("dist/cli.js"); // built by `npm run check` before tests

function run(args: string[], input: string, cwd = tmpdir()) {
  return spawnSync("node", [CLI, ...args], { input, cwd, encoding: "utf8", env: { ...process.env, CLAUDE_PROJECT_DIR: cwd } });
}

describe("built CLI", () => {
  it("hook with bad stdin -> exit 0 + systemMessage", () => {
    const r = run(["hook", "guard"], "garbage");
    expect(r.status).toBe(0);
    expect(r.stderr).toBe("");
    expect(JSON.parse(r.stdout).systemMessage).toMatch(/not JSON/);
  });

  it("doctor reports defaults and missing baseline", () => {
    const r = run(["doctor"], "", mkdtempSync(join(tmpdir(), "evu-doc-")));
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/no config file, using defaults/);
    expect(r.stdout).toMatch(/warn\s+baseline/);
  });

  it("doctor fails on an invalid config", () => {
    const root = mkdtempSync(join(tmpdir(), "evu-doc-"));
    mkdirSync(join(root, ".claude/evuality"), { recursive: true });
    writeFileSync(join(root, ".claude/evuality/config.json"), '{"nope":1}');
    const r = run(["doctor"], "", root);
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/FAIL\s+config\s+Invalid config.*\n\s+\(root\): Unrecognized key.*nope/);
    expect(r.stdout).toMatch(/thresholds\s+maxLinesPerFile=499 maxCyclomatic=21/); // defaults in effect
  });

  it("doctor prints resolved thresholds from a partial config", () => {
    const root = mkdtempSync(join(tmpdir(), "evu-doc-"));
    mkdirSync(join(root, ".claude/evuality"), { recursive: true });
    writeFileSync(join(root, ".claude/evuality/config.json"), '{"thresholds":{"maxCyclomatic":15}}');
    const r = run(["doctor"], "", root);
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/thresholds\s+maxLinesPerFile=499 maxCyclomatic=15 maxCognitive=21 minCoverage=85 duplicateMinTokens=50/);
  });

  it("unknown command -> usage, exit 1", () => {
    expect(run(["frobnicate"], "").status).toBe(1);
  });
});
