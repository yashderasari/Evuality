import { describe, expect, it, vi } from "vitest";
import { runHook, type HookIO } from "../../src/core/hookIO.js";
import { makeRepo, stopInput, tsRepo, TSCONFIG, type Repo } from "../fixtures/repo.js";

// Every process the Stop hook starts goes through exec: spy on it to assert what ran.
vi.mock("../../src/core/exec.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/core/exec.js")>();
  return { ...real, exec: vi.fn(real.exec) };
});
const { exec } = await import("../../src/core/exec.js");
const { stopSpec } = await import("../../src/hooks/stop.js");

async function stop(repo: Repo, session = "s1") {
  vi.mocked(exec).mockClear();
  const out = { stdout: "", stderr: "" };
  const io: HookIO = { stdout: (s) => (out.stdout += s), stderr: (s) => (out.stderr += s), env: { CLAUDE_PROJECT_DIR: repo.root } };
  const code = await runHook(stopSpec, stopInput(repo.root, session), io);
  const spawned = vi.mocked(exec).mock.calls.map(([cmd]) => cmd.split("/").pop() ?? cmd);
  const systemMessage = out.stdout ? (JSON.parse(out.stdout) as { systemMessage: string }).systemMessage : "";
  return { code, ...out, systemMessage, spawned, nonGit: spawned.filter((c) => c !== "git") };
}

const TYPE_ERROR = "export const b: number = 'not a number';\n";

// Each Stop run spawns git and tsc; the retry test runs Stop 9 times, so allow for a loaded machine.
describe("stop (plan Phase 3 acceptance)", { timeout: 60_000 }, () => {
  it("no changes: exit 0 without spawning anything but git", async () => {
    const r = await stop(tsRepo());
    expect(r).toMatchObject({ code: 0, stdout: "", stderr: "", nonGit: [] });
    expect(r.spawned.length).toBeGreaterThan(0); // it did look
  });

  it("type error: exit 2 three times, exit 0 with a systemMessage on the 4th; after a fix the counter resets", async () => {
    const repo = tsRepo().write("src/b.ts", TYPE_ERROR);
    for (const n of [1, 2, 3]) {
      const r = await stop(repo);
      expect(r.code).toBe(2);
      expect(r.stderr).toMatch(new RegExp(`^Quality gate failed \\(attempt ${n}/3\\)\\. Fix the root cause\\.`));
      expect(r.stderr).toMatch(/src\/b\.ts\n\s+1\s+TS2322\s+Type 'string' is not assignable to type 'number'\./);
    }
    const fourth = await stop(repo);
    expect(fourth).toMatchObject({ code: 0, stderr: "" });
    expect(fourth.systemMessage).toMatch(/^Quality gate still failing after 4 attempts\. Review manually: typecheck: 1 \(src\/b\.ts\)/);

    expect((await stop(repo)).stderr).toMatch(/attempt 1\/3/); // cap resets the counter too
    expect((await stop(repo)).stderr).toMatch(/attempt 2\/3/);
    repo.write("src/b.ts", "export const b: number = 1;\n");
    expect(await stop(repo)).toMatchObject({ code: 0, stdout: "", stderr: "" });
    repo.write("src/b.ts", TYPE_ERROR);
    expect((await stop(repo)).stderr).toMatch(/attempt 1\/3/); // pass reset it
  });

  it("same fingerprint after a pass: no checks run; any change reruns them", async () => {
    const repo = tsRepo().write("src/b.ts", "export const b = 1;\n");
    expect((await stop(repo)).nonGit).toContain("tsc");
    const again = await stop(repo);
    expect(again).toMatchObject({ code: 0, stdout: "", stderr: "", nonGit: [] });
    repo.write("src/c.ts", "export const c = 1;\n"); // untracked file changes the fingerprint
    expect((await stop(repo)).nonGit).toContain("tsc");
    repo.commit("commit doesn't skip the gate");
    expect((await stop(repo)).nonGit).toEqual([]); // same content, same diff vs base: still a pass
  });

  it("the resolved config is part of the fingerprint, even when the config file isn't in git", async () => {
    const repo = tsRepo({ ".gitignore": "node_modules/\n.claude/evuality/\n" }).write("src/b.ts", "export const b = 1;\n");
    expect((await stop(repo)).nonGit).toContain("tsc");
    expect((await stop(repo)).nonGit).toEqual([]);
    repo.write(".claude/evuality/config.json", JSON.stringify({ maxFeedbackLines: 30 })); // ignored: no diff change
    expect((await stop(repo)).nonGit).toContain("tsc");
  });

  it("fingerprints are per session", async () => {
    const repo = tsRepo().write("src/b.ts", "export const b = 1;\n");
    await stop(repo, "one");
    expect((await stop(repo, "two")).nonGit).toContain("tsc");
  });

  it("an added @ts-ignore exits 2; the same line in the base commit is not flagged", async () => {
    const added = await stop(tsRepo().write("src/b.ts", "// @ts-ignore\nexport const b: number = 1;\n"));
    expect(added.code).toBe(2);
    expect(added.stderr).toMatch(/1\s+no-ts-suppress\s+Added suppression comment: \/\/ @ts-ignore/);

    const old = tsRepo({ "src/b.ts": "// @ts-ignore\nexport const b: number = 1;\n" }).write("src/b.ts", "// @ts-ignore\nexport const b: number = 2;\n");
    const r = await stop(old);
    expect(r.stderr).not.toMatch(/no-ts-suppress/);
    expect(r.stderr).toMatch(/ban-ts-comment/); // harness ESLint still flags it in any changed file (§17: touched code is checked)
  });

  it("an old coverage-ignore comment in a touched file passes", async () => {
    const repo = tsRepo({ "src/b.ts": "/* istanbul ignore next */\nexport const b = 1;\n" }).write("src/b.ts", "/* istanbul ignore next */\nexport const b = 2;\n");
    expect(await stop(repo)).toMatchObject({ code: 0, stderr: "" });
  });

  it(".skip( in a test exits 2", async () => {
    const test = 'declare const it: { skip(n: string, f: () => void): void };\nit.skip("works", () => {});\n';
    const r = await stop(tsRepo().write("src/a.test.ts", test));
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/src\/a\.test\.ts\n\s+2\s+no-test-skip/);
  });

  it("a changed protected file: exit 0 with a warning", async () => {
    const r = await stop(tsRepo().write("tsconfig.json", TSCONFIG.replace('"strict":true', '"strict":false')));
    expect(r).toMatchObject({ code: 0, stderr: "" });
    expect(r.systemMessage).toMatch(/Protected files changed since merge-base HEAD main: tsconfig\.json\./);
    expect(r.nonGit).toContain("tsc"); // a config change can still break the build: group A runs
  });

  it("a deleted protected file is reported too", async () => {
    const repo = tsRepo({ ".claude/settings.json": "{}" }).rm(".claude/settings.json").write("src/b.ts", "export const b = 1;\n");
    expect((await stop(repo)).systemMessage).toMatch(/\.claude\/settings\.json \(deleted\)/);
  });

  it("missing tsc under warn: exit 0 with a systemMessage naming typecheck", async () => {
    const repo = makeRepo({ "tsconfig.json": TSCONFIG, "src/a.ts": "1;\n" }).write("src/b.ts", "export const b = 1;\n");
    const r = await stop(repo);
    expect(r).toMatchObject({ code: 0, stderr: "" });
    expect(r.systemMessage).toMatch(/typecheck could not run \(not blocking\): tsc not found in node_modules\/\.bin/);
  });

  it("a tool error never records a pass: once the tool is fixed, the same code is checked", async () => {
    const repo = makeRepo({ "tsconfig.json": TSCONFIG, "src/a.ts": "1;\n" }).write("src/b.ts", TYPE_ERROR);
    expect((await stop(repo)).code).toBe(0); // tsc missing, warn policy
    repo.withTsc();
    expect((await stop(repo)).code).toBe(2);
  });

  it("missing tsc under block: exit 2 and counts as an attempt", async () => {
    const repo = makeRepo({ "tsconfig.json": TSCONFIG, "src/a.ts": "1;\n", ".claude/evuality/config.json": '{"toolErrorPolicy":"block"}' }).write("src/b.ts", "1;\n");
    const r = await stop(repo);
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/attempt 1\/3[\s\S]*tool-error\s+typecheck could not run: tsc not found/);
  });

  it("harness ESLint runs on files written outside post-edit (e.g. through Bash)", async () => {
    const r = await stop(tsRepo().write("src/b.ts", "export const b: any = 1;\n"));
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/no-explicit-any/);
  });

  it("project lint script runs when present; group B doesn't run in this phase", async () => {
    const repo = tsRepo().write("src/b.ts", "export const b = 1;\n");
    repo.write("package.json", JSON.stringify({ scripts: { lint: "echo lint-ran; exit 1", test: "exit 1" } }));
    const r = await stop(repo);
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/lint\s+`npm run --silent lint` exited 1:\n\s+lint-ran/);
    expect(r.nonGit.sort()).toEqual(["npm", "tsc"]); // no knip, jscpd, vitest/jest
  });

  it("checks disabled in config don't run", async () => {
    const repo = tsRepo({ ".claude/evuality/config.json": '{"checks":{"typecheck":false}}' }).write("src/b.ts", TYPE_ERROR);
    expect(await stop(repo)).toMatchObject({ code: 0, nonGit: [] });
  });

  it("not a git repo: exit 0 silently", async () => {
    expect(await stop(makeRepo({ "src/a.ts": TYPE_ERROR }, { init: false }))).toMatchObject({ code: 0, stdout: "", stderr: "" });
  });
});
