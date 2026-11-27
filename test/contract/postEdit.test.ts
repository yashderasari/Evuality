import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { cognitive, cyclomatic, lines } from "../fixtures/lint.js";

const HARNESS = resolve(".");
let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "evu-post-"));
});

function put(rel: string, text: string): string {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), text);
  return rel;
}

function postEdit(file_path: string | undefined, cli = join(HARNESS, "dist/cli.js")) {
  const input = { session_id: "s", cwd: root, hook_event_name: "PostToolUse", tool_name: "Write", tool_input: { file_path } };
  const r = spawnSync("node", [cli, "hook", "post-edit"], {
    input: JSON.stringify(input),
    cwd: root,
    encoding: "utf8",
    env: { PATH: process.env.PATH, CLAUDE_PROJECT_DIR: root },
  });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}
const check = (rel: string, text: string) => postEdit(join(root, put(rel, text)));

describe("post-edit (plan acceptance)", () => {
  it("clean file -> exit 0, no output", () => {
    expect(check("src/clean.ts", "export const add = (a: number, b: number): number => a + b;\n")).toEqual({ code: 0, stdout: "", stderr: "" });
  });

  it("500 line file -> exit 2 max-lines; 499 -> exit 0", () => {
    const r = check("src/long.ts", lines(500));
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/500\s+max-lines\s+File has too many lines \(500\)\. Maximum allowed is 499\./);
    expect(check("src/ok.ts", lines(499)).code).toBe(0);
  });

  it("cyclomatic 22 -> exit 2; 21 -> exit 0", () => {
    const r = check("src/c22.ts", cyclomatic(22));
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/complexity\s+Function 'handle' has a complexity of 22\. Maximum allowed is 21\./);
    expect(check("src/c21.ts", cyclomatic(21))).toEqual({ code: 0, stdout: "", stderr: "" });
  });

  it("cognitive 22 -> exit 2; 21 -> exit 0", () => {
    const r = check("src/g22.ts", cognitive(22));
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/cognitive-complexity\s+Refactor this function to reduce its Cognitive Complexity from 22 to the 21 allowed/);
    expect(r.stderr).not.toMatch(/ complexity /); // cyclomatic stays low
    expect(check("src/g21.ts", cognitive(21)).code).toBe(0);
  });

  it("any -> exit 2; unknown -> exit 0", () => {
    const r = check("src/any.ts", "export const x: any = 1;\n");
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/1\s+no-explicit-any\s+Unexpected any/);
    expect(check("src/unknown.ts", "export const x: unknown = 1;\n").code).toBe(0);
  });

  it("eslint-disable comments have no effect", () => {
    const text = [
      "/* eslint-disable */",
      "// eslint-disable-next-line @typescript-eslint/no-explicit-any",
      "export const x: any = 1; // eslint-disable-line",
      "",
    ].join("\n");
    const r = check("src/disabled.ts", text);
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/3\s+no-explicit-any/);
    expect(check("src/cfg.ts", "/* eslint complexity: off */\n" + cyclomatic(22)).code).toBe(2); // inline rule config ignored too
  });

  it("README.md and dist/ paths -> exit 0, no output", () => {
    expect(check("README.md", "# x\n")).toEqual({ code: 0, stdout: "", stderr: "" });
    expect(check("dist/a.ts", "export const x: any = 1;\n")).toEqual({ code: 0, stdout: "", stderr: "" });
    expect(check("src/types.d.ts", "export const x: any;\n")).toEqual({ code: 0, stdout: "", stderr: "" });
  });

  it("missing file or no file_path -> exit 0, no output", () => {
    expect(postEdit(join(root, "src/nope.ts"))).toEqual({ code: 0, stdout: "", stderr: "" });
    expect(postEdit(undefined)).toEqual({ code: 0, stdout: "", stderr: "" });
  });

  it("syntax error -> exit 2 parse-error", () => {
    const r = check("src/bad.ts", "export function (\n");
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/parse-error\s+Parsing error/);
  });
});

describe("post-edit (more)", () => {
  it("ts-ignore and short ts-expect-error descriptions are flagged; a real description passes", () => {
    const r = check("src/ts.ts", "// @ts-ignore\nexport const a = 1;\n// @ts-expect-error: short\nexport const b: string = 2;\n");
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/1\s+ban-ts-comment/);
    expect(r.stderr).toMatch(/3\s+ban-ts-comment/);
    expect(check("src/ts2.ts", "// @ts-expect-error: legacy API returns a number here\nexport const b: string = 2;\n").code).toBe(0);
  });

  it("lints .js, .tsx and .mjs files", () => {
    expect(check("src/a.js", cyclomatic(22)).code).toBe(2);
    expect(check("src/a.mjs", cyclomatic(22)).code).toBe(2);
    expect(check("src/a.tsx", "export const A = (p: { n: any }) => <div>{p.n}</div>;\n").code).toBe(2);
    expect(check("src/b.tsx", "export const B = (p: { n: number }) => <div>{p.n}</div>;\n").code).toBe(0);
  });

  it("output is for that file only, grouped under its path", () => {
    put("src/other.ts", "export const y: any = 1;\n");
    const r = check("src/one.ts", "export const x: any = 1;\n");
    expect(r.stderr).toMatch(/^src\/one\.ts$/m);
    expect(r.stderr).not.toMatch(/other/);
  });

  it("thresholds come from config", () => {
    put(".claude/evuality/config.json", JSON.stringify({ thresholds: { maxCyclomatic: 5 } }));
    expect(check("src/c6.ts", cyclomatic(6)).code).toBe(2);
    expect(check("src/c5.ts", cyclomatic(5)).code).toBe(0);
  });

  it("invalid config: still checks with defaults and names the config error", () => {
    put(".claude/evuality/config.json", '{"thresholds":{"maxCyclomatic":99},"oops":1}');
    const r = check("src/c22.ts", cyclomatic(22));
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/Maximum allowed is 21/);
    expect(r.stderr).toMatch(/Also: Invalid config in \.claude\/evuality\/config\.json/);
  });

  it("uses the harness's ESLint, not the target repo's, through a file: symlink install", () => {
    // Target repo with a poisoned eslint, typescript-eslint, sonarjs and its own eslint.config.js.
    for (const pkg of ["eslint", "typescript-eslint", "eslint-plugin-sonarjs"]) {
      put(`node_modules/${pkg}/package.json`, JSON.stringify({ name: pkg, version: "0.0.0", type: "module", main: "index.js", exports: "./index.js" }));
      put(`node_modules/${pkg}/index.js`, `throw new Error("target repo ${pkg} was loaded");\n`);
    }
    put("eslint.config.js", 'throw new Error("project eslint config was loaded");\n');
    symlinkSync(HARNESS, join(root, "node_modules/evuality"));
    const cli = join(root, "node_modules/evuality/dist/cli.js");
    const r = postEdit(join(root, put("src/c22.ts", cyclomatic(22))), cli);
    expect(r.stdout).toBe("");
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/complexity of 22/);
    expect(postEdit(join(root, put("src/ok.ts", "export const a = 1;\n")), cli)).toEqual({ code: 0, stdout: "", stderr: "" });
  });
});
