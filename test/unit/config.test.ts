import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig, parseConfig } from "../../src/core/config.js";

function repoWith(config?: string): string {
  const root = mkdtempSync(join(tmpdir(), "evu-cfg-"));
  if (config !== undefined) {
    mkdirSync(join(root, ".claude/evuality"), { recursive: true });
    writeFileSync(join(root, ".claude/evuality/config.json"), config);
  }
  return root;
}

describe("config", () => {
  it("missing file applies all defaults", () => {
    const c = loadConfig(repoWith());
    expect(c.baseBranch).toBe("main");
    expect(c.toolErrorPolicy).toBe("warn");
    expect(c.thresholds).toEqual({
      maxLinesPerFile: 499,
      maxCyclomatic: 21,
      maxCognitive: 21,
      minCoverage: 85,
      duplicateMinTokens: 50,
    });
    expect(c.commands).toEqual({ typecheck: null, lint: null, test: null });
    expect(c.timeoutsSec.tests).toBe(300);
    expect(c.checks.knip).toBe(true);
    expect(c.protectedPaths).toContain("package.json");
  });

  it("partial nested objects keep sibling defaults", () => {
    const c = parseConfig({ thresholds: { maxCyclomatic: 10 }, commands: { lint: ["npm", "run", "lint"] } });
    expect(c.thresholds.maxCyclomatic).toBe(10);
    expect(c.thresholds.maxCognitive).toBe(21);
    expect(c.commands).toEqual({ typecheck: null, lint: ["npm", "run", "lint"], test: null });
  });

  it("rejects unknown keys at top level and nested", () => {
    expect(() => parseConfig({ bogus: 1 })).toThrow(/bogus/);
    expect(() => parseConfig({ thresholds: { maxCyclo: 3 } })).toThrow(/maxCyclo/);
    expect(() => parseConfig({ suppressionAllowlist: [{ file: "a", rule: "b", why: "c" }] })).toThrow(ConfigError);
  });

  it("rejects wrong types", () => {
    expect(() => parseConfig({ toolErrorPolicy: "ignore" })).toThrow(/toolErrorPolicy/);
    expect(() => parseConfig({ commands: { test: "npm test" } })).toThrow(/commands\.test/);
  });

  it("bad JSON gives a clear error naming the file", () => {
    expect(() => loadConfig(repoWith("{ nope"))).toThrow(/Invalid JSON in \.claude\/evuality\/config\.json/);
  });
});
