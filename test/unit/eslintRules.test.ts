import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runHarnessEslint } from "../../src/checks/eslintRules.js";
import { parseConfig } from "../../src/core/config.js";
import { cognitive, cyclomatic } from "../fixtures/lint.js";

const config = parseConfig({});

function repo(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "evu-eslint-"));
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(join(root, rel, ".."), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  return root;
}

describe("runHarnessEslint", () => {
  it("keys use the function name, not the line, so they survive edits above", async () => {
    const shifted = "\n\n\n" + cyclomatic(22);
    const root = repo({ "src/c.ts": cyclomatic(22), "src/d.ts": shifted, "src/g.ts": cognitive(22), "src/m.ts": `class K {\n  run(x: number) {\n${cyclomatic(22).split("\n").slice(1, -3).join("\n")}\n    return 0;\n  }\n}\nexport { K };\n` });
    const r = await runHarnessEslint(root, ["src/c.ts", "src/d.ts", "src/g.ts", "src/m.ts"], config);
    expect(r.status).toBe("fail");
    const keys = r.status === "fail" ? r.findings.map((f) => f.key).sort() : [];
    expect(keys).toEqual([
      "eslint|cognitive-complexity|src/g.ts|tangled",
      "eslint|complexity|src/c.ts|handle",
      "eslint|complexity|src/d.ts|handle",
      "eslint|complexity|src/m.ts|K.run",
    ].sort().map((k) => (k.endsWith("K.run") ? expect.stringMatching(/^eslint\|complexity\|src\/m\.ts\|(K\.run|run)$/) : k)));
  });

  it("findings carry checkId, repo-relative POSIX file, line and short rule", async () => {
    const root = repo({ "src/deep/a.ts": "export const x: any = 1;\n" });
    const r = await runHarnessEslint(root, ["src/deep/a.ts"], config);
    expect(r).toEqual({
      status: "fail",
      findings: [
        { checkId: "eslint", file: "src/deep/a.ts", line: 1, rule: "no-explicit-any", message: expect.stringMatching(/^Unexpected any/), key: "eslint|no-explicit-any|src/deep/a.ts|1" },
      ],
    });
  });

  it("no files -> skipped; clean -> pass", async () => {
    expect((await runHarnessEslint(repo({}), [], config)).status).toBe("skipped");
    expect(await runHarnessEslint(repo({ "a.ts": "export const a = 1;\n" }), ["a.ts"], config)).toEqual({ status: "pass" });
  });

  it("timeout -> error", async () => {
    const files = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`src/f${i}.ts`, cyclomatic(30)]));
    const r = await runHarnessEslint(repo(files), Object.keys(files), parseConfig({ timeoutsSec: { eslint: 0.001 } }));
    expect(r).toEqual({ status: "error", reason: expect.stringMatching(/timed out/) });
  });
});
