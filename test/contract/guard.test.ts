import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";

const CLI = resolve("dist/cli.js");
let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "evu-guard-"));
  writeFileSync(join(root, "tsconfig.json"), "{}");
});

function guard(input: object, env: NodeJS.ProcessEnv = { CLAUDE_PROJECT_DIR: root }) {
  const r = spawnSync("node", [CLI, "hook", "guard"], {
    input: JSON.stringify(input),
    cwd: root,
    encoding: "utf8",
    env: { PATH: process.env.PATH, ...env },
  });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}
const base = { session_id: "s", cwd: "/elsewhere", hook_event_name: "PreToolUse" };
const write = (file_path: string) => guard({ ...base, tool_name: "Write", tool_input: { file_path, content: "x" } });
const bash = (command: string) => guard({ ...base, tool_name: "Bash", tool_input: { command } });
const setConfig = (text: string) => {
  mkdirSync(join(root, ".claude/evuality"), { recursive: true });
  writeFileSync(join(root, ".claude/evuality/config.json"), text);
};

describe("guard: file tools", () => {
  it.each([".claude/settings.json", "tsconfig.json", ".claude/evuality/config.json", "package.json"])("write %s -> exit 2", (p) => {
    const r = write(p);
    expect(r.code).toBe(2);
    expect(r.stdout).toBe("");
    expect(r.stderr).toBe(`Blocked: ${p} is protected by the quality harness. If this change is needed, stop and ask the user.\n`);
  });

  it.each(["packages/a/tsconfig.json", "packages/a/package.json", "apps/web/vite.config.ts", "apps/web/.eslintrc.cjs"])(
    "nested config %s -> exit 2",
    (p) => expect(write(p).code).toBe(2),
  );

  it("harness files are protected only at the root", () => {
    expect(write("packages/a/.claude/settings.json").code).toBe(0);
    expect(write("packages/a/.claude/evuality/config.json").code).toBe(0);
  });

  it("write src/a.ts -> exit 0, no output", () => {
    expect(write("src/a.ts")).toEqual({ code: 0, stdout: "", stderr: "" });
  });

  it("normalizes absolute, dotted and outside-project paths", () => {
    expect(write(join(root, "tsconfig.json")).code).toBe(2);
    expect(write("./src/../tsconfig.json").code).toBe(2);
    expect(write("/tmp/elsewhere/tsconfig.json").code).toBe(0);
  });

  it("NotebookEdit on a protected notebook_path -> exit 2", () => {
    const r = guard({ ...base, tool_name: "NotebookEdit", tool_input: { notebook_path: ".claude/evuality/n.ipynb", new_source: "x" } });
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/Blocked: \.claude\/evuality\/n\.ipynb/);
  });

  it("input with no session_id (or cwd) still blocks a protected write", () => {
    const r = guard({ tool_name: "Edit", tool_input: { file_path: "tsconfig.json" } });
    expect(r.code).toBe(2);
    // no CLAUDE_PROJECT_DIR, no cwd: root falls back to process.cwd() (spawned in root)
    expect(guard({ tool_name: "Edit", tool_input: { file_path: "tsconfig.json" } }, {}).code).toBe(2);
  });

  it("invalid config: protected write still exits 2 and names the config error", () => {
    setConfig("{ broken");
    const r = write("tsconfig.json");
    expect(r.code).toBe(2);
    expect(r.stdout).toBe("");
    expect(r.stderr).toMatch(/^Blocked: tsconfig\.json is protected/);
    expect(r.stderr).toMatch(/Invalid JSON in \.claude\/evuality\/config\.json[\s\S]*built-in defaults/);
  });

  it("invalid config: allowed write exits 0 with a systemMessage naming the config error", () => {
    setConfig('{"protectedPaths": []}, "x"');
    const r = write("src/a.ts");
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout).systemMessage).toMatch(/config\.json/);
  });

  it("an invalid config cannot empty protectedPaths: defaults apply", () => {
    setConfig('{"protectedPaths": [], "typo": 1}');
    expect(write("tsconfig.json").code).toBe(2);
  });

  it("a valid config's protectedPaths are honored", () => {
    setConfig('{"protectedPaths": ["secrets/**"]}');
    expect(write("secrets/key.txt").code).toBe(2);
    expect(write("tsconfig.json").code).toBe(0);
  });

  it("bad stdin -> exit 0 with systemMessage", () => {
    const r = guard({ tool_input: { file_path: "tsconfig.json" } });
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout).systemMessage).toMatch(/missing tool_name/);
  });
});

describe("guard: Bash", () => {
  it.each([
    // plan cases
    ["cat tsconfig.json", 0],
    ["sed -i s/x/y/ tsconfig.json", 2],
    ["echo {} > tsconfig.json", 2],
    ["git commit --no-verify -m x", 2],
    ["npm test", 0],
    // read-only variants
    ["cat tsconfig.json | jq .compilerOptions", 0],
    ["cat tsconfig.json > /tmp/out.json", 0],
    ["git diff tsconfig.json && git log -- package.json", 0],
    ["ls .claude", 0],
    ["jq . < tsconfig.json", 0],
    ['git commit -m "tweak tsconfig.json paths"', 0],
    ["git add tsconfig.json .claude/settings.json && git commit -m x", 0],
    ["git add packages/a/package.json", 0],
    ["git restore tsconfig.json", 2],
    ["git checkout -- tsconfig.json", 2],
    ["git checkout main -- package.json", 2],
    ["git add tsconfig.json > tsconfig.json", 2],
    // dependency changes edit package.json
    ["npm install", 0],
    ["npm i", 0],
    ["npm ci", 0],
    ["npm install --no-audit", 0],
    ["npm i -g typescript", 0],
    ["npm pkg get scripts", 0],
    ["npm i lodash", 2],
    ["npm install -D vitest", 2],
    ["npm uninstall lodash", 2],
    ["npm remove lodash", 2],
    ["npm rm lodash", 2],
    ["npm pkg set scripts.test=true", 2],
    ["npm pkg delete scripts.lint", 2],
    ["pnpm add zod", 2],
    ["pnpm remove zod", 2],
    ["pnpm install", 0],
    ["yarn add -D zod", 2],
    ["yarn remove zod", 2],
    ["yarn", 0],
    ["cd packages/a && npm i zod", 2],
    // nested configs
    ["sed -i s/x/y/ packages/a/tsconfig.json", 2],
    ["git push origin main", 0],
    // writes to protected paths
    ["cat src/a.ts >> ./tsconfig.json", 2],
    ["cat tsconfig.json | tee tsconfig.json", 2],
    ["npm test; rm .claude/settings.json", 2],
    ["rm -rf .claude", 2],
    ["cp /tmp/x .claude/evuality/config.json", 2],
    ["git diff --output=tsconfig.json", 2],
    ['bash -c "sed -i s/x/y/ tsconfig.json"', 2],
    ["eval 'rm tsconfig.json'", 2],
    ["cat $(echo tsconfig.json)", 2],
    ['cat "$(sed -i x tsconfig.json)"', 2],
    ["cat `rm tsconfig.json`", 2],
    ['echo "$(date)" && cat tsconfig.json', 2], // can't see into substitutions: any mention blocks
    ["(rm tsconfig.json)", 2],
    // always blocked
    ["git commit -n -m x", 2],
    ["git push --force", 2],
    ["git push -f origin main", 2],
    ["git push origin main --force-with-lease", 2],
    ["git push origin +main", 2],
    ['sh -c "git push --force"', 2],
  ] as const)("%s -> exit %i", (cmd, code) => {
    const r = bash(cmd);
    expect(r.code, r.stderr || r.stdout).toBe(code);
    if (code === 0) expect(r.stdout + r.stderr).toBe("");
  });

  it("messages say why", () => {
    expect(bash("git commit --no-verify").stderr).toMatch(/--no-verify skips git hooks/);
    expect(bash("git push -f").stderr).toMatch(/force push/);
    expect(bash("sed -i x tsconfig.json").stderr).toMatch(/Blocked: tsconfig\.json is protected/);
    expect(bash("npm i zod").stderr).toMatch(/dependencies edits package\.json/);
  });

  it.runIf(process.platform === "darwin")("case-insensitive filesystem: TSCONFIG.JSON is protected", () => {
    expect(bash("sed -i x TSCONFIG.JSON").code).toBe(2);
  });

  it("symlink to a protected file is protected", () => {
    rmSync(join(root, "link.json"), { force: true });
    spawnSync("ln", ["-s", "tsconfig.json", join(root, "link.json")]);
    expect(write("link.json").code).toBe(2);
  });
});

describe("guard: node_modules is protected, also through symlinks", () => {
  // node_modules/evuality links to a folder outside the project (as a `file:` install does)
  function linkedHarness(): string {
    const outside = mkdtempSync(join(tmpdir(), "evu-outside-"));
    mkdirSync(join(outside, "dist"), { recursive: true });
    writeFileSync(join(outside, "dist/cli.js"), "// harness\n");
    mkdirSync(join(root, "node_modules"), { recursive: true });
    symlinkSync(outside, join(root, "node_modules/evuality"));
    return outside;
  }

  it("an Edit to node_modules/evuality/dist/cli.js exits 2 (relative, absolute and real paths)", () => {
    const outside = linkedHarness();
    const edit = (file_path: string) => guard({ ...base, tool_name: "Edit", tool_input: { file_path, old_string: "a", new_string: "b" } });
    for (const p of ["node_modules/evuality/dist/cli.js", join(root, "node_modules/evuality/dist/cli.js"), join(realpathSync(root), "node_modules/evuality/dist/cli.js")]) {
      const r = edit(p);
      expect(r.code, p).toBe(2);
      expect(r.stderr).toMatch(/^Blocked: node_modules\/evuality\/dist\/cli\.js is protected/);
    }
    expect(edit(join(outside, "dist/cli.js")).code).toBe(0); // the outside folder itself isn't this project
  });

  it.each([
    ["sed -i s/a/b/ node_modules/evuality/dist/cli.js", 2],
    ["cp /tmp/evil.js node_modules/evuality/dist/cli.js", 2],
    ["echo x > node_modules/evuality/dist/cli.js", 2],
    ["rm -rf node_modules", 2],
    ["./node_modules/.bin/vitest run", 0],
    ["node node_modules/evuality/dist/cli.js hook stop", 0],
    ["node_modules/.bin/tsc --noEmit", 0],
    ["ls node_modules/evuality/dist && cat node_modules/evuality/package.json", 0],
    ["npm ci", 0],
    ["npm install", 0],
  ] as const)("Bash %s -> exit %i", (cmd, code) => {
    linkedHarness();
    expect(bash(cmd).code).toBe(code);
  });

  it.each([
    ["npx tsc -p tsconfig.json --noEmit", 0],
    ["tsc --project tsconfig.build.json", 0],
    ["tsc --project=packages/a/tsconfig.json --noEmit", 0],
    ["node_modules/.bin/tsc -p tsconfig.json", 0],
    ["node node_modules/typescript/bin/tsc -p tsconfig.json", 0],
    ["pnpm exec tsc -p tsconfig.json", 0],
    ["npx eslint -c eslint.config.js src", 0],
    ["npx vitest run --config vitest.config.ts", 0],
    ["npx jest -c jest.config.js", 0],
    ["npx knip --config knip.json", 0],
    ["npx jscpd -c .jscpd.json src", 0],
    ["tsc --outFile tsconfig.json", 2],
    ["npx tsc -p tsconfig.json --outFile tsconfig.json", 2],
    ["tsc -p tsconfig.json tsconfig.base.json", 2], // only the flag's value is a read
    ["npx tsc -c tsconfig.json", 2], // -c isn't tsc's config flag
    ["npx eslint -p eslint.config.js", 2], // -p isn't eslint's
    ["npx tsc -p tsconfig.json > tsconfig.json", 2], // redirect targets are still writes
    ["sed -i x tsconfig.json -p tsconfig.json", 2], // not one of the tools
    ["npx tsc -p tsconfig.json && sed -i s/a/b/ tsconfig.json", 2], // the read in one segment doesn't excuse a write in the next
  ] as const)("read-only config flag: %s -> exit %i", (cmd, code) => {
    expect(bash(cmd).code).toBe(code);
  });

  it("running a protected file isn't writing it, but its arguments still count", () => {
    expect(bash("node_modules/.bin/tsc --outFile tsconfig.json").code).toBe(2);
    expect(bash("node node_modules/x/cli.js --out .claude/settings.json").code).toBe(2);
  });
});

describe("guard: budget", () => {
  // Target is < 100ms (§9.1). The ceiling applies to the fastest of 5 runs, so other test files spawning vitest/jest
  // in parallel can't flake it, while a real regression (e.g. the guard loading ESLint, ~+300ms) fails every run.
  // No-spawn is asserted in unit/guard.
  it("whole hook process finishes under 250ms", () => {
    const times = Array.from({ length: 5 }, () => {
      const t = performance.now();
      expect(bash("sed -i x tsconfig.json && npm test | grep ok").code).toBe(2);
      return performance.now() - t;
    });
    expect(Math.min(...times)).toBeLessThan(250);
  });

  it("an allowed edit in a git repo with session state (records its markers) also finishes under 250ms", () => {
    expect(spawnSync("git", ["init", "-q"], { cwd: root }).status).toBe(0);
    const dir = join(root, ".git/evuality");
    mkdirSync(dir);
    const findings = Array.from({ length: 200 }, (_, i) => `typecheck\0TS2322\0src/f${i}.ts\0Type 'string' is not assignable to type 'number'.`);
    writeFileSync(join(dir, "stop-s.json"), JSON.stringify({ failures: 1, lastFailFingerprint: "f".repeat(64), lastFailFindings: findings }));
    const times = Array.from({ length: 5 }, () => {
      const t = performance.now();
      expect(write("src/a.ts")).toEqual({ code: 0, stdout: "", stderr: "" });
      return performance.now() - t;
    });
    expect(existsSync(join(dir, "stop-s.guard")) && existsSync(join(dir, "stop-s.writes"))).toBe(true);
    expect(Math.min(...times)).toBeLessThan(250);
  });
});
