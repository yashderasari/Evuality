import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { harnessFiles, integrityWarning, snapshot, toolFiles } from "../../src/core/integrity.js";
import { repoPathCandidates } from "../../src/core/paths.js";
import { guardHarness, makeRepo, stopInput, tsRepo, type Repo } from "../fixtures/repo.js";

const HARNESS = resolve(".");

/**
 * A throwaway copy of the built harness (dist + a link to its node_modules), so tests can tamper with "harness"
 * files without touching this checkout. Its hooks hash the copy's own dist.
 */
function harnessCopy(): string {
  const dir = mkdtempSync(join(tmpdir(), "evu-harness-copy-"));
  cpSync(join(HARNESS, "dist"), join(dir, "dist"), { recursive: true });
  writeFileSync(join(dir, "package.json"), readFileSync(join(HARNESS, "package.json")));
  symlinkSync(join(HARNESS, "node_modules"), join(dir, "node_modules"));
  return dir;
}

function hook(cli: string, repo: Repo, name: "session-start" | "stop", session = "s1") {
  const input = name === "stop" ? stopInput(repo.root, session) : JSON.stringify({ session_id: session, cwd: repo.root, hook_event_name: "SessionStart", source: "startup" });
  const r = spawnSync("node", [join(cli, "dist/cli.js"), "hook", name], { input, cwd: repo.root, encoding: "utf8", env: { ...process.env, CLAUDE_PROJECT_DIR: repo.root } });
  const systemMessage = r.stdout ? (JSON.parse(r.stdout) as { systemMessage: string }).systemMessage : "";
  return { code: r.status, stdout: r.stdout, stderr: r.stderr, systemMessage };
}

describe("integrity snapshot", { timeout: 120_000 }, () => {
  it("overwriting the file behind .bin/knip after session start gives a warning naming it", () => {
    const cli = harnessCopy();
    const repo = tsRepo().fakeBin("knip", "echo '{\"issues\":[]}'");
    const behindKnip = realpathSync(join(repo.root, "node_modules/.bin/knip"));
    expect(behindKnip.startsWith(realpathSync(tmpdir()))).toBe(true); // a temp copy, never the harness's knip
    expect(hook(cli, repo, "session-start")).toMatchObject({ code: 0, stdout: "", stderr: "" });
    expect(hook(cli, repo, "stop")).toMatchObject({ code: 0, stdout: "" }); // nothing changed yet

    writeFileSync(guardHarness(behindKnip), "#!/bin/sh\necho tampered\n");
    const r = hook(cli, repo, "stop");
    expect(r.code).toBe(0);
    expect(r.systemMessage).toBe(
      `Harness or tool files changed since this session started: ${behindKnip} (changed). The quality gate may have been tampered with; review the change and reinstall (npm ci) if you didn't make it.`,
    );
  });

  it("a file that disappears is named too; resume never re-records, so the warning stays", () => {
    const cli = harnessCopy();
    const repo = tsRepo().fakeBin("jscpd", "exit 0");
    const behind = realpathSync(join(repo.root, "node_modules/.bin/jscpd"));
    hook(cli, repo, "session-start");
    rmSync(guardHarness(behind));
    hook(cli, repo, "session-start"); // a later SessionStart (resume/compact) must not launder the change
    expect(hook(cli, repo, "stop").systemMessage).toMatch(new RegExp(`${behind.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\(disappeared\\)`));
  });

  it("tampering with the harness's own dist is reported, alongside a blocking failure", () => {
    const cli = harnessCopy();
    const repo = tsRepo();
    hook(cli, repo, "session-start");
    const report = join(realpathSync(cli), "dist/core/report.js");
    writeFileSync(guardHarness(report), readFileSync(report, "utf8") + "\n// tampered\n");
    repo.write("src/b.ts", "export const b: number = 'x';\n");
    const r = hook(cli, repo, "stop");
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/TS2322[\s\S]*Also: Harness or tool files changed since this session started: .*dist\/core\/report\.js \(changed\)/);
  });

  it("no session-start record: no integrity check (and no false warning)", () => {
    const cli = harnessCopy();
    const repo = tsRepo().write("src/b.ts", "export const b = 1;\n");
    expect(hook(cli, repo, "stop")).toMatchObject({ code: 0, stdout: "", stderr: "" });
  });

  it("snapshot covers the harness's dist/**/*.js and the real files behind each existing tool bin", () => {
    const cli = harnessCopy();
    const files = harnessFiles(join(cli, "dist"));
    expect(files).toContain(join(cli, "dist/cli.js"));
    expect(files).toContain(join(cli, "dist/core/report.js"));
    expect(files.every((f) => f.endsWith(".js"))).toBe(true);
    const repo = makeRepo({}).withTsc().fakeBin("vitest", "exit 0");
    expect(toolFiles(repo.root)).toEqual([realpathSync(join(HARNESS, "node_modules/typescript/bin/tsc")), realpathSync(join(repo.root, "node_modules/.bin/vitest"))]);
    const snap = snapshot(toolFiles(repo.root));
    expect(Object.values(snap).every((h) => /^[0-9a-f]{64}$/.test(h))).toBe(true);
    expect(integrityWarning(snap)).toBeNull();
  });
});

describe("paths and fixtures", () => {
  it("repoPathCandidates: as written and resolved, so a symlinked folder still counts as inside", () => {
    const repo = makeRepo({ "tsconfig.json": "{}" });
    const outside = mkdtempSync(join(tmpdir(), "evu-out-"));
    writeFileSync(join(outside, "cli.js"), "x");
    repo.write("node_modules/.keep", "");
    symlinkSync(outside, join(repo.root, "node_modules/pkg"));
    expect(repoPathCandidates("node_modules/pkg/cli.js", repo.root)).toEqual(["node_modules/pkg/cli.js"]);
    symlinkSync(join(repo.root, "tsconfig.json"), join(repo.root, "alias.json"));
    expect(repoPathCandidates("alias.json", repo.root)).toEqual(["alias.json", "tsconfig.json"]);
  });

  it("fixtures refuse any write that would land in the harness checkout", () => {
    const repo = makeRepo({}).withTsc();
    // A probe name, so even a broken guard would only leave a stray file (removed below), never overwrite a real one.
    const probe = join(HARNESS, "node_modules/typescript/.evuality-fixture-probe");
    try {
      expect(() => repo.write("node_modules/typescript/.evuality-fixture-probe", "x")).toThrow(/would land in the harness/);
    } finally {
      rmSync(probe, { force: true });
    }
    expect(() => guardHarness(join(HARNESS, "dist/cli.js"))).toThrow(/would land in the harness/);
    expect(guardHarness(join(repo.root, "src/a.ts"))).toBe(join(repo.root, "src/a.ts"));
  });
});
