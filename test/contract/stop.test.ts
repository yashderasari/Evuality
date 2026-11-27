import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { makeRepo, stopInput, tsRepo, TSCONFIG } from "../fixtures/repo.js";

const CLI = resolve("dist/cli.js");

function cli(root: string, args: string[], input = "") {
  const r = spawnSync("node", [CLI, ...args], { input, cwd: root, encoding: "utf8", env: { PATH: process.env.PATH, HOME: process.env.HOME, CLAUDE_PROJECT_DIR: root } });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}
const stop = (root: string) => cli(root, ["hook", "stop"], stopInput(root));

describe("stop through the built CLI", { timeout: 60_000 }, () => {
  it("invalid config + valid Stop input with cwd and hook_event_name: a type error still exits 2 and names the config error", () => {
    const repo = tsRepo().write(".claude/evuality/config.json", '{"checks":{"typecheck":false},"oops":true}');
    repo.write("src/b.ts", "export const b: number = 'x';\n");
    const r = stop(repo.root);
    expect(r.code).toBe(2);
    expect(r.stdout).toBe("");
    expect(r.stderr).toMatch(/TS2322/);
    expect(r.stderr).toMatch(/Also: [\s\S]*Invalid config in \.claude\/evuality\/config\.json[\s\S]*oops[\s\S]*built-in defaults/);
  });

  it("a protected file changed with `node -e` (past the Bash guard) gives exit 0 with a protectedDiff warning", () => {
    const repo = tsRepo();
    const loosened = TSCONFIG.replace('"strict":true', '"strict":false');
    const w = spawnSync("node", ["-e", `require('fs').writeFileSync('tsconfig.json', ${JSON.stringify(loosened)})`], { cwd: repo.root });
    expect(w.status).toBe(0);
    const r = stop(repo.root);
    expect(r.code).toBe(0);
    expect(r.stderr).toBe("");
    expect(JSON.parse(r.stdout).systemMessage).toMatch(/Protected files changed since merge-base HEAD main: tsconfig\.json/);
  });

  it("the target repo's fake tsc is what runs (Stop and doctor), not the harness's TypeScript", () => {
    const repo = makeRepo({ "tsconfig.json": TSCONFIG, "src/a.ts": "1;\n" }).fakeBin(
      "tsc",
      'if [ "$1" = "--version" ]; then echo "Version 0.0.0-fake"; exit 0; fi\necho "src/a.ts(1,1): error TS9999: fake tsc ran"; exit 2',
    );
    repo.write("src/b.ts", "export const b = 1;\n");
    const r = stop(repo.root);
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/TS9999\s+fake tsc ran/);
    const d = cli(repo.root, ["doctor"]);
    expect(d.stdout).toMatch(/typecheck\s+\S+\/node_modules\/\.bin\/tsc --noEmit -p tsconfig\.json --pretty false \[Version 0\.0\.0-fake\]/);
    expect(d.stdout).toMatch(/base\s+[0-9a-f]{12} via merge-base HEAD main/);
  });

  it("hook session-start + a commit on main during the session: Stop still fails it", () => {
    const repo = tsRepo();
    const start = cli(repo.root, ["hook", "session-start"], JSON.stringify({ session_id: "s1", cwd: repo.root, hook_event_name: "SessionStart", source: "startup" }));
    expect(start).toEqual({ code: 0, stdout: "", stderr: "" });
    repo.write("src/d.ts", "export function d(): number {\n  return 'x';\n}\n").commit("add d.ts");
    const r = stop(repo.root);
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/src\/d\.ts\n\s+2\s+TS2322/);
  });

  it("not a git repo: exit 0, no output", () => {
    expect(stop(makeRepo({ "src/a.ts": "const a: number = 'x';\n" }, { init: false }).root)).toEqual({ code: 0, stdout: "", stderr: "" });
  });

  it("Stop input without session_id is a harness error: exit 0 with a systemMessage", () => {
    const repo = tsRepo().write("src/b.ts", "export const b: number = 'x';\n");
    const r = cli(repo.root, ["hook", "stop"], JSON.stringify({ cwd: repo.root, hook_event_name: "Stop" }));
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout).systemMessage).toMatch(/missing session_id/);
  });
});
