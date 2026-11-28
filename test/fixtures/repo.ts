import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

// Temp git repos with a `main` branch for Stop / git tests. Git runs with isolated config so the
// developer's global hooks, signing or default branch can't leak in.

const HARNESS = resolve(".");
const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
};

export const TSCONFIG = JSON.stringify({ compilerOptions: { strict: true, noEmit: true, skipLibCheck: true }, include: ["src"] });

export type Repo = {
  root: string;
  git: (...args: string[]) => string;
  write: (rel: string, text: string) => Repo;
  rm: (rel: string) => Repo;
  commit: (msg?: string) => Repo;
  /** Link a real tsc (the harness's TypeScript, standing in for the repo's own) into node_modules/.bin. */
  withTsc: () => Repo;
  /** A fake node_modules/.bin/<name> shell script. */
  fakeBin: (name: string, script: string) => Repo;
  /** Link the harness's vitest + @vitest/coverage-v8 (standing in for the repo's own) and declare the dependency. */
  withVitest: () => Repo;
  /** Link the harness's jest and declare the dependency. */
  withJest: () => Repo;
  /** Link the harness's knip and jscpd into node_modules/.bin (standing in for the repo's own). */
  withKnipJscpd: () => Repo;
};

function link(root: string, pkg: string, bin?: [string, string]): void {
  mkdirSync(dirname(join(root, "node_modules", pkg)), { recursive: true });
  symlinkSync(join(HARNESS, "node_modules", pkg), join(root, "node_modules", pkg));
  if (bin) {
    mkdirSync(join(root, "node_modules/.bin"), { recursive: true });
    symlinkSync(bin[1], join(root, "node_modules/.bin", bin[0]));
  }
}

export function makeRepo(files: Record<string, string> = {}, opts: { init?: boolean; commit?: boolean } = {}): Repo {
  const root = mkdtempSync(join(tmpdir(), "evu-repo-"));
  const repo: Repo = {
    root,
    git: (...args) => {
      const r = spawnSync("git", args, { cwd: root, encoding: "utf8", env: GIT_ENV });
      if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
      return r.stdout;
    },
    write: (rel, text) => {
      mkdirSync(dirname(join(root, rel)), { recursive: true });
      writeFileSync(join(root, rel), text);
      return repo;
    },
    rm: (rel) => {
      rmSync(join(root, rel));
      return repo;
    },
    commit: (msg = "change") => {
      repo.git("add", "-A");
      repo.git("commit", "-q", "--allow-empty", "-m", msg);
      return repo;
    },
    withTsc: () => {
      mkdirSync(join(root, "node_modules/.bin"), { recursive: true });
      symlinkSync(join(HARNESS, "node_modules/typescript"), join(root, "node_modules/typescript"));
      symlinkSync("../typescript/bin/tsc", join(root, "node_modules/.bin/tsc"));
      return repo;
    },
    withVitest: () => {
      link(root, "vitest", ["vitest", "../vitest/vitest.mjs"]);
      link(root, "@vitest/coverage-v8");
      return repo.write("package.json", JSON.stringify({ name: "fixture", type: "module", devDependencies: { vitest: "*", "@vitest/coverage-v8": "*" } }));
    },
    withJest: () => {
      link(root, "jest", ["jest", "../jest/bin/jest.js"]);
      return repo.write("package.json", JSON.stringify({ name: "fixture", devDependencies: { jest: "*" } }));
    },
    withKnipJscpd: () => {
      link(root, "knip", ["knip", "../knip/bin/knip.js"]);
      link(root, "jscpd", ["jscpd", "../jscpd/run-jscpd.js"]);
      return repo;
    },
    fakeBin: (name, script) => {
      // Remove first: if .bin/<name> is a symlink into the harness (withKnipJscpd, withTsc…), writing through it
      // would overwrite the harness's own tool. rmSync on a symlink removes the link, never its target.
      rmSync(join(root, "node_modules/.bin", name), { force: true });
      repo.write(`node_modules/.bin/${name}`, `#!/bin/sh\n${script}\n`);
      chmodSync(join(root, "node_modules/.bin", name), 0o755);
      return repo;
    },
  };
  if (opts.init === false) return repo;
  repo.git("init", "-q", "-b", "main");
  repo.write(".gitignore", "node_modules/\n");
  for (const [rel, text] of Object.entries(files)) repo.write(rel, text);
  if (opts.commit !== false) repo.commit("base");
  return repo;
}

/**
 * knip and jscpd off, in a gitignored config: fixtures for other checks shouldn't need them installed, and an
 * ignored config isn't a "changed protected file". Tests that write their own config.json replace this.
 */
export const WITHOUT_KNIP_JSCPD = {
  ".gitignore": "node_modules/\n.claude/evuality/config.json\n",
  ".claude/evuality/config.json": JSON.stringify({ checks: { knip: false, jscpd: false } }),
};

/** A typical TS repo: tsconfig, one clean source file, committed on main; tsc linked in; knip and jscpd off. */
export function tsRepo(extra: Record<string, string> = {}): Repo {
  return makeRepo({ ...WITHOUT_KNIP_JSCPD, "tsconfig.json": TSCONFIG, "src/a.ts": "export const a: number = 1;\n", ...extra }).withTsc();
}

export function stopInput(root: string, session = "s1"): string {
  return JSON.stringify({ session_id: session, cwd: root, hook_event_name: "Stop", stop_hook_active: false });
}
