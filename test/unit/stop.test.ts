import { describe, expect, it, vi } from "vitest";
import { runHook, type HookIO } from "../../src/core/hookIO.js";
import { makeRepo, stopInput, tsRepo, TSCONFIG, type Repo } from "../fixtures/repo.js";

// Every process the Stop hook starts goes through exec: spy on it to assert what ran.
vi.mock("../../src/core/exec.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/core/exec.js")>();
  return { ...real, exec: vi.fn(real.exec) };
});
const { exec } = await import("../../src/core/exec.js");
const { exec: real } = await vi.importActual<typeof import("../../src/core/exec.js")>("../../src/core/exec.js");
const { stopSpec } = await import("../../src/hooks/stop.js");
const { sessionStartSpec } = await import("../../src/hooks/sessionStart.js");
const { guardSpec } = await import("../../src/hooks/guard.js");

/** A tool call as Claude would make it: the guard runs first and records whether it may change files. */
async function tool(repo: Repo, tool_name: string, tool_input: Record<string, string>, session = "s1") {
  const io: HookIO = { stdout: () => {}, stderr: () => {}, env: { CLAUDE_PROJECT_DIR: repo.root } };
  const input = JSON.stringify({ session_id: session, cwd: repo.root, hook_event_name: "PreToolUse", tool_name, tool_input });
  return runHook(guardSpec, input, io);
}

async function sessionStart(repo: Repo, source: "startup" | "resume" | "clear" | "compact", session = "s1") {
  const out = { stdout: "", stderr: "" };
  const io: HookIO = { stdout: (s) => (out.stdout += s), stderr: (s) => (out.stderr += s), env: { CLAUDE_PROJECT_DIR: repo.root } };
  const input = JSON.stringify({ session_id: session, cwd: repo.root, hook_event_name: "SessionStart", source });
  return { code: await runHook(sessionStartSpec, input, io), ...out };
}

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
    // Each attempt changes something (still failing), as a real fix attempt would; unchanged repeats yield instead.
    const attempt = (n: number) => repo.write("src/b.ts", `${TYPE_ERROR}// attempt ${n}\n`);
    for (const n of [1, 2, 3]) {
      attempt(n);
      const r = await stop(repo);
      expect(r.code).toBe(2);
      expect(r.stderr).toMatch(new RegExp(`^Quality gate failed \\(attempt ${n}/3\\)\\. Fix the root cause\\.`));
      expect(r.stderr).toMatch(/src\/b\.ts\n\s+1\s+TS2322\s+Type 'string' is not assignable to type 'number'\./);
    }
    attempt(4);
    const fourth = await stop(repo);
    expect(fourth).toMatchObject({ code: 0, stderr: "" });
    expect(fourth.systemMessage).toMatch(/^Quality gate still failing after 3 retries\. Review manually: typecheck: 1 \(src\/b\.ts\)/);

    attempt(5);
    expect((await stop(repo)).stderr).toMatch(/attempt 1\/3/); // cap resets the counter too
    attempt(6);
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

  it("a second failing Stop with no change yields: exit 0 with a warning, retry counter reset", async () => {
    const repo = tsRepo().write("src/b.ts", TYPE_ERROR);
    expect((await stop(repo)).stderr).toMatch(/attempt 1\/3/);
    const again = await stop(repo);
    expect(again).toMatchObject({ code: 0, stderr: "" });
    expect(again.systemMessage).toBe("No changes since the last block. Review manually: typecheck: 1 (src/b.ts)");
    expect((await stop(repo)).systemMessage).toMatch(/^No changes since the last block/); // still unchanged: still yields
    repo.write("src/b.ts", `${TYPE_ERROR}// a change, still failing\n`);
    expect((await stop(repo)).stderr).toMatch(/attempt 1\/3/); // counter was reset by the yield
  });

  it("three Stops in a row on an unchanged failing repo: block, yield, yield", async () => {
    const repo = tsRepo().write("src/b.ts", TYPE_ERROR);
    const outcomes = [];
    for (let i = 0; i < 3; i++) {
      const r = await stop(repo);
      outcomes.push(r.code === 2 ? "block" : /^No changes since the last block/.test(r.systemMessage) ? "yield" : `other(${r.code})`);
    }
    expect(outcomes).toEqual(["block", "yield", "yield"]);
  });

  it("live-run cause: an unrelated file changed outside Claude between Stops re-blocks at attempt 1/3; rewriting identical content doesn't", async () => {
    // The live run's turn 2: src/clamp.ts rewritten (a revert of an earlier edit) seconds before the prompt.
    // The fingerprint covers the whole working tree, so the same old failure blocks again, and the yield had
    // reset the counter. Turn 6: a file rewritten with identical content changes nothing, so it yields.
    const repo = tsRepo({ "src/clamp.ts": "export const clamp = (n: number): number => Math.max(0, n);\n" }).write("src/b.ts", TYPE_ERROR);
    repo.write("src/clamp.ts", "export const clamp = (n: number): number => Math.max(0, Math.min(1, n));\n"); // an outside edit before turn 1
    expect((await stop(repo)).stderr).toMatch(/attempt 1\/3/);
    expect((await stop(repo)).systemMessage).toMatch(/^No changes since the last block/);
    repo.git("checkout", "--", "src/clamp.ts"); // the outside revert: an unrelated file, same failure
    const reblock = await stop(repo);
    expect(reblock.code).toBe(2);
    expect(reblock.stderr).toMatch(/attempt 1\/3[\s\S]*src\/b\.ts\n\s+1\s+TS2322/);
    expect((await stop(repo)).systemMessage).toMatch(/^No changes since the last block/);
    repo.write("src/b.ts", TYPE_ERROR); // same bytes, new mtime: not a change
    expect((await stop(repo)).systemMessage).toMatch(/^No changes since the last block/);
  });

  it("a failing Stop after a change still exits 2", async () => {
    const repo = tsRepo().write("src/b.ts", TYPE_ERROR);
    expect((await stop(repo)).code).toBe(2);
    repo.write("src/c.ts", TYPE_ERROR);
    const r = await stop(repo);
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/attempt 2\/3/);
  });

  it("a passing Stop clears the stored fail fingerprint", async () => {
    const repo = tsRepo().write("src/b.ts", TYPE_ERROR);
    expect((await stop(repo)).code).toBe(2);
    repo.write("src/b.ts", "export const b: number = 1;\n");
    expect((await stop(repo)).code).toBe(0);
    repo.write("src/b.ts", TYPE_ERROR); // back to exactly the state that blocked before
    const r = await stop(repo);
    expect(r.code).toBe(2); // a fresh failure, not "no changes since the last block"
    expect(r.stderr).toMatch(/attempt 1\/3/);
  });

  it("after the retry cap, an unchanged repo yields instead of starting over at attempt 1", async () => {
    const repo = tsRepo({ ".claude/evuality/config.json": '{"maxStopRetries":1}' }).write("src/b.ts", TYPE_ERROR);
    expect((await stop(repo)).code).toBe(2);
    repo.write("src/b.ts", `${TYPE_ERROR}// x\n`);
    expect((await stop(repo)).systemMessage).toMatch(/still failing after 1 retries/);
    expect((await stop(repo)).systemMessage).toMatch(/^No changes since the last block/);
  });

  it("the feedback header tells Claude it may ask the user and stop", async () => {
    const r = await stop(tsRepo().write("src/b.ts", TYPE_ERROR));
    expect(r.stderr.split("\n").slice(0, 3)).toEqual([
      "Quality gate failed (attempt 1/3). Fix the root cause.",
      "Do not add suppression comments, skip tests, or edit harness/lint/test configs.",
      "If fixing this needs a decision from the user, such as code they wrote on purpose, ask them and end your turn without changes.",
    ]);
  });

  it("retry cap message names maxStopRetries", async () => {
    const repo = tsRepo({ ".claude/evuality/config.json": '{"maxStopRetries":1}' }).write("src/b.ts", TYPE_ERROR);
    expect((await stop(repo)).code).toBe(2);
    repo.write("src/b.ts", `${TYPE_ERROR}// changed, still failing\n`);
    expect((await stop(repo)).systemMessage).toMatch(/^Quality gate still failing after 1 retries\./);
  });

  it("not a git repo: exit 0 silently", async () => {
    expect(await stop(makeRepo({ "src/a.ts": TYPE_ERROR }, { init: false }))).toMatchObject({ code: 0, stdout: "", stderr: "" });
  });
});

describe("session-start: commits made during the session stay checked", { timeout: 60_000 }, () => {
  it("on main with no remote, a type error committed during the session still fails Stop", async () => {
    const repo = tsRepo();
    expect(await sessionStart(repo, "startup")).toEqual({ code: 0, stdout: "", stderr: "" });
    repo.write("src/d.ts", TYPE_ERROR).commit("add d.ts on main");
    const r = await stop(repo);
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/src\/d\.ts\n\s+1\s+TS2322/);
    // Stop's own state writes keep the recorded HEAD: the unchanged repeat still sees d.ts (and yields on it)
    expect((await stop(repo)).systemMessage).toMatch(/^No changes since the last block\. Review manually: typecheck: 1 \(src\/d\.ts\)/);
  });

  it("without a SessionStart record, the base is HEAD and the committed error is invisible (the gap this closes)", async () => {
    const repo = tsRepo();
    repo.write("src/d.ts", TYPE_ERROR).commit("add d.ts on main");
    expect(await stop(repo)).toMatchObject({ code: 0, nonGit: [] });
  });

  it("a commit made before a compact SessionStart is still checked; resume never overwrites the record", async () => {
    const repo = tsRepo();
    await sessionStart(repo, "startup");
    repo.write("src/d.ts", TYPE_ERROR).commit("before compact");
    await sessionStart(repo, "compact");
    await sessionStart(repo, "resume");
    expect((await stop(repo)).code).toBe(2);
  });

  it("each session keeps its own start; a later session doesn't see earlier commits", async () => {
    const repo = tsRepo();
    await sessionStart(repo, "startup", "early");
    repo.write("src/d.ts", TYPE_ERROR).commit("x");
    await sessionStart(repo, "startup", "late");
    expect((await stop(repo, "early")).code).toBe(2);
    expect((await stop(repo, "late")).code).toBe(0);
  });

  it("the older base wins: a feature branch's merge base is kept when it's older than the session start", async () => {
    const repo = tsRepo();
    repo.git("checkout", "-q", "-b", "feature");
    repo.write("src/old.ts", TYPE_ERROR).commit("before the session");
    await sessionStart(repo, "startup");
    expect((await stop(repo)).stderr).toMatch(/src\/old\.ts/);
  });

  it("history rewritten so the recorded HEAD is gone: falls back to the computed base", async () => {
    const repo = tsRepo();
    await sessionStart(repo, "startup");
    const { readState, stateDir, writeState } = await import("../../src/core/state.js");
    const dir = await stateDir(repo.root);
    writeState(dir, "s1", { sessionHead: "0123456789abcdef0123456789abcdef01234567" });
    expect(readState(dir, "s1").sessionHead).toMatch(/^0123/);
    repo.write("src/b.ts", "export const b = 1;\n");
    expect(await stop(repo)).toMatchObject({ code: 0, stdout: "", stderr: "" }); // a clean pass, not a swallowed harness error
  });

  it("not a git repo or no commits yet: session-start records nothing and passes", async () => {
    expect(await sessionStart(makeRepo({}, { init: false }), "startup")).toEqual({ code: 0, stdout: "", stderr: "" });
    expect(await sessionStart(makeRepo({ "a.ts": "1;\n" }, { commit: false }), "startup")).toEqual({ code: 0, stdout: "", stderr: "" });
  });
});

describe("lastWarnFingerprint: an unchanged repo repeats the saved warning without rerunning", { timeout: 60_000 }, () => {
  it("missing tsc under warn: the second Stop spawns only git and repeats the warning", async () => {
    const repo = makeRepo({ "tsconfig.json": TSCONFIG, "src/a.ts": "1;\n" }).write("src/b.ts", "export const b = 1;\n");
    const first = await stop(repo);
    expect(first.systemMessage).toMatch(/typecheck could not run/);
    const second = await stop(repo);
    expect(second).toMatchObject({ code: 0, stderr: "", nonGit: [] });
    expect(second.systemMessage).toBe(first.systemMessage);
  });

  it("installing the missing tool reruns the checks on the same code", async () => {
    const repo = makeRepo({ "tsconfig.json": TSCONFIG, "src/a.ts": "1;\n" }).write("src/b.ts", TYPE_ERROR);
    expect((await stop(repo)).code).toBe(0);
    repo.withTsc();
    expect((await stop(repo)).code).toBe(2);
  });

  it("a protected-file warning is repeated too, and a code change reruns the checks", async () => {
    const repo = tsRepo().write("tsconfig.json", TSCONFIG.replace('"strict":true', '"strict":false'));
    const first = await stop(repo);
    expect(first.nonGit).toContain("tsc");
    const second = await stop(repo);
    expect(second).toMatchObject({ code: 0, nonGit: [], systemMessage: first.systemMessage });
    repo.write("src/b.ts", "export const b = 1;\n");
    expect((await stop(repo)).nonGit).toContain("tsc");
  });
});

// §9.3 yield rule with the guard running: what re-arms the block is Claude trying something, not any file changing.
describe("stop yield rule with the guard (no fix attempted vs a fix attempt)", { timeout: 60_000 }, () => {
  const yields = (r: { code: number; systemMessage: string }) => r.code === 0 && /^No (fix attempted|changes) since the last block/.test(r.systemMessage);

  it("an unrelated outside edit after a block yields when Claude made no writes", async () => {
    const repo = tsRepo({ "src/clamp.ts": "export const clamp = (n: number): number => Math.max(0, n);\n" }).write("src/b.ts", TYPE_ERROR);
    await tool(repo, "Bash", { command: "cat src/b.ts && git status --short" }); // Claude looks around, then asks
    expect((await stop(repo)).stderr).toMatch(/attempt 1\/3/);
    repo.write("src/clamp.ts", "export const clamp = (n: number): number => Math.max(0, Math.min(1, n));\n"); // the user's own edit
    const r = await stop(repo);
    expect(yields(r)).toBe(true);
    expect(r.systemMessage).toBe("No fix attempted since the last block. Review manually: typecheck: 1 (src/b.ts)");
    repo.git("checkout", "--", "src/clamp.ts"); // another outside change, still no attempt: still yields
    expect(yields(await stop(repo))).toBe(true);
  });

  it("Claude edits the failing file and the same error comes back: counts a retry", async () => {
    const repo = tsRepo().write("src/b.ts", TYPE_ERROR);
    expect((await stop(repo)).stderr).toMatch(/attempt 1\/3/);
    await tool(repo, "Edit", { file_path: `${repo.root}/src/b.ts` });
    repo.write("src/b.ts", `${TYPE_ERROR}// tried something\n`);
    expect((await stop(repo)).stderr).toMatch(/attempt 2\/3/);
  });

  it("an attempt in another file (a fix can live elsewhere) also counts a retry", async () => {
    const repo = tsRepo().write("src/b.ts", TYPE_ERROR);
    expect((await stop(repo)).code).toBe(2);
    await tool(repo, "Write", { file_path: `${repo.root}/src/helper.ts` });
    repo.write("src/helper.ts", "export const h = 1;\n");
    expect((await stop(repo)).stderr).toMatch(/attempt 2\/3/);
  });

  it("a Bash command that can write counts as an attempt; one that only reads doesn't", async () => {
    const repo = tsRepo({ "src/c.ts": "export const c = 1;\n" }).write("src/b.ts", TYPE_ERROR);
    expect((await stop(repo)).code).toBe(2);
    await tool(repo, "Bash", { command: "sed -i s/x/y/ src/c.ts" });
    repo.write("src/c.ts", "export const c = 2;\n");
    expect((await stop(repo)).stderr).toMatch(/attempt 2\/3/);
    await tool(repo, "Bash", { command: "grep -n b src/b.ts; git diff" });
    repo.write("src/c.ts", "export const c = 3;\n"); // changed outside Claude
    expect(yields(await stop(repo))).toBe(true);
  });

  it("a new finding blocks even with no attempt", async () => {
    const repo = tsRepo().write("src/b.ts", TYPE_ERROR);
    await tool(repo, "Bash", { command: "ls" });
    expect((await stop(repo)).code).toBe(2);
    repo.write("src/c.ts", TYPE_ERROR); // the user adds a second problem
    const r = await stop(repo);
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/attempt 2\/3[\s\S]*src\/c\.ts/);
  });

  it("the same finding at a new line is the same finding: no attempt, yields", async () => {
    const repo = tsRepo().write("src/b.ts", TYPE_ERROR);
    await tool(repo, "Bash", { command: "ls" });
    expect((await stop(repo)).code).toBe(2);
    repo.write("src/b.ts", `// a comment the user added\n${TYPE_ERROR}`); // TS2322 moves to line 2
    expect(yields(await stop(repo))).toBe(true);
  });

  it("findings with no file (a failing lint script) follow the same rule", async () => {
    const pkg = JSON.stringify({ name: "fixture", scripts: { lint: "node -e \"process.exit(1)\"" } });
    const repo = tsRepo({ "package.json": pkg }).write("src/b.ts", "export const b = 1;\n");
    await tool(repo, "Bash", { command: "cat package.json" });
    expect((await stop(repo)).stderr).toMatch(/attempt 1\/3[\s\S]*lint/);
    repo.write("src/b.ts", "export const b = 2;\n"); // outside edit, lint still fails the same way
    expect(yields(await stop(repo))).toBe(true);
    await tool(repo, "Edit", { file_path: `${repo.root}/src/b.ts` });
    repo.write("src/b.ts", "export const b = 3;\n");
    expect((await stop(repo)).stderr).toMatch(/attempt 1\/3/); // an attempt: blocks again (the yield reset the count)
  });

  it("a passing Stop clears the stored findings", async () => {
    const repo = tsRepo().write("src/b.ts", TYPE_ERROR);
    await tool(repo, "Bash", { command: "ls" });
    expect((await stop(repo)).code).toBe(2);
    repo.write("src/b.ts", "export const b: number = 1;\n");
    expect((await stop(repo)).code).toBe(0);
    repo.write("src/b.ts", TYPE_ERROR); // the same failure again, from outside
    expect((await stop(repo)).stderr).toMatch(/attempt 1\/3/);
  });

  it("writes in another session don't count for this one", async () => {
    const repo = tsRepo({ "src/c.ts": "export const c = 1;\n" }).write("src/b.ts", TYPE_ERROR);
    await tool(repo, "Bash", { command: "ls" });
    expect((await stop(repo)).code).toBe(2);
    await tool(repo, "Edit", { file_path: `${repo.root}/src/c.ts` }, "other-session");
    repo.write("src/c.ts", "export const c = 2;\n");
    expect(yields(await stop(repo))).toBe(true);
  });

  it("a blocked tool call isn't an attempt", async () => {
    const repo = tsRepo({ "src/c.ts": "export const c = 1;\n" }).write("src/b.ts", TYPE_ERROR);
    await tool(repo, "Bash", { command: "ls" });
    expect((await stop(repo)).code).toBe(2);
    expect(await tool(repo, "Edit", { file_path: `${repo.root}/tsconfig.json` })).toBe(2); // the guard blocks it
    repo.write("src/c.ts", "export const c = 2;\n");
    expect(yields(await stop(repo))).toBe(true);
  });
});

// Review fixes for the yield rule: what must still block, and jscpd identity.
describe("stop yield rule: passes reset, per-session guard, yielded tree", { timeout: 60_000 }, () => {
  it("a clean tree after a block clears the failure: the same error reintroduced later blocks at attempt 1", async () => {
    const repo = tsRepo().write("src/b.ts", TYPE_ERROR);
    await tool(repo, "Bash", { command: "ls" });
    expect((await stop(repo)).stderr).toMatch(/attempt 1\/3/);
    repo.rm("src/b.ts");
    expect(await stop(repo)).toMatchObject({ code: 0, stdout: "" }); // clean tree: the early pass
    repo.write("src/b.ts", `// moved\n${TYPE_ERROR}`); // same finding, new line, no attempt recorded
    expect((await stop(repo)).stderr).toMatch(/attempt 1\/3/);
  });

  it("a remembered pass clears the failure too", async () => {
    const repo = tsRepo().write("src/b.ts", "export const b: number = 1;\n");
    await tool(repo, "Bash", { command: "ls" });
    expect((await stop(repo)).code).toBe(0); // pass at A
    repo.write("src/b.ts", TYPE_ERROR);
    expect((await stop(repo)).stderr).toMatch(/attempt 1\/3/); // block at B
    repo.write("src/b.ts", "export const b: number = 1;\n");
    expect((await stop(repo)).nonGit).toEqual([]); // back to A: remembered pass, nothing rerun
    repo.write("src/b.ts", TYPE_ERROR);
    expect((await stop(repo)).stderr).toMatch(/attempt 1\/3/);
  });

  it("the guard running in one session doesn't make another, unguarded session yield on a changed tree", async () => {
    const repo = tsRepo({ "src/c.ts": "export const c = 1;\n" }).write("src/b.ts", TYPE_ERROR);
    await tool(repo, "Bash", { command: "ls" }, "guarded");
    expect((await stop(repo, "plain")).stderr).toMatch(/attempt 1\/3/);
    repo.write("src/c.ts", "export const c = 2;\n");
    expect((await stop(repo, "plain")).stderr).toMatch(/attempt 2\/3/); // fingerprint rule alone
  });

  it("A -> outside edit to B (yield) -> Claude edits back to A: blocks", async () => {
    const repo = tsRepo({ "src/c.ts": "export const c = 1;\n" }).write("src/b.ts", TYPE_ERROR);
    await tool(repo, "Bash", { command: "ls" });
    expect((await stop(repo)).stderr).toMatch(/attempt 1\/3/); // A
    repo.write("src/c.ts", "export const c = 2;\n"); // B, from outside
    expect((await stop(repo)).systemMessage).toMatch(/^No fix attempted since the last block/);
    await tool(repo, "Edit", { file_path: `${repo.root}/src/c.ts` });
    repo.write("src/c.ts", "export const c = 1;\n"); // back to A, by Claude
    expect((await stop(repo)).stderr).toMatch(/attempt 1\/3/);
    expect((await stop(repo)).systemMessage).toMatch(/^No changes since the last block/); // then nothing changes
  });

  it("jscpd: moving the other copy keeps the finding's identity", async () => {
    const { parseJscpd } = await import("../../src/checks/jscpd.js");
    const { findingIdentities } = await import("../../src/hooks/stop.js");
    const report = (otherStart: number) => ({
      duplicates: [{ lines: 8, tokens: 60, fragment: "const x = 1;\nconst y = 2;", firstFile: { name: "/r/src/a.ts", start: 3 }, secondFile: { name: "/r/src/b.ts", start: otherStart } }],
    });
    const at = (n: number) => parseJscpd(report(n), "/r", new Set(["src/a.ts"]), () => false);
    expect(at(10)[0]?.message).not.toBe(at(11)[0]?.message);
    expect(findingIdentities(at(11))).toEqual(findingIdentities(at(10)));
  });
});

// A guard write that lands while Stop is running its checks must survive for the next Stop (§8 `.writes`).
describe("stop: write marker vs a running Stop", { timeout: 60_000 }, () => {
  it("an edit recorded during Stop's checks is seen by the next Stop", async () => {
    const repo = tsRepo({ "src/c.ts": "export const c = 1;\n" }).write("src/b.ts", TYPE_ERROR);
    await tool(repo, "Bash", { command: "ls" });
    expect((await stop(repo)).stderr).toMatch(/attempt 1\/3/);
    repo.write("src/c.ts", "export const c = 2;\n"); // outside edit
    let paused = false;
    vi.mocked(exec).mockImplementation(async (cmd, ...rest) => {
      if (!paused && cmd.endsWith("tsc")) {
        paused = true; // mid-check: Claude's next Edit passes the guard
        expect(await tool(repo, "Edit", { file_path: `${repo.root}/src/c.ts` })).toBe(0);
      }
      return real(cmd, ...rest);
    });
    try {
      expect((await stop(repo)).systemMessage).toMatch(/^No fix attempted since the last block/); // no attempt before it began
    } finally {
      vi.mocked(exec).mockImplementation(real);
    }
    expect(paused).toBe(true);
    repo.write("src/c.ts", "export const c = 3;\n"); // the edit lands
    expect((await stop(repo)).stderr).toMatch(/attempt 1\/3/);
  });

  it("if Stop throws before deciding, the attempt it took is put back", async () => {
    const repo = tsRepo({ "src/c.ts": "export const c = 1;\n" }).write("src/b.ts", TYPE_ERROR);
    await tool(repo, "Bash", { command: "ls" });
    expect((await stop(repo)).stderr).toMatch(/attempt 1\/3/);
    await tool(repo, "Edit", { file_path: `${repo.root}/src/c.ts` });
    repo.write("src/c.ts", "export const c = 2;\n");
    let thrown = false;
    vi.mocked(exec).mockImplementation(async (cmd, args, ...rest) => {
      if (!thrown && args.includes("--others")) {
        thrown = true; // git ls-files in changedFiles: nothing catches this, so Stop itself throws
        throw new Error("boom");
      }
      return real(cmd, args, ...rest);
    });
    try {
      expect((await stop(repo)).systemMessage).toMatch(/boom/); // harness error: exit 0, reported
    } finally {
      vi.mocked(exec).mockImplementation(real);
    }
    expect((await stop(repo)).stderr).toMatch(/attempt 2\/3/); // the Edit still counts
  });
});
