#!/usr/bin/env node
import { existsSync } from "node:fs";
import { enableCompileCache } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { benchPostEdit } from "./bench.js";
import { baselineCommand } from "./baselineCommand.js";
import { check } from "./check.js";
import { typecheckCommand } from "./checks/typecheck.js";
import { BASELINE_PATH, readBaseline } from "./core/baseline.js";
import { CONFIG_PATH, loadConfigOrDefaults, type Config } from "./core/config.js";
import { exec } from "./core/exec.js";
import { NotARepo, resolveBase } from "./core/git.js";
import { readStdin, runHook, type HookSpec } from "./core/hookIO.js";
import { scriptCommand } from "./core/resolve.js";
import { guardSpec } from "./hooks/guard.js";
import { postEditSpec } from "./hooks/postEdit.js";
import { sessionStartSpec } from "./hooks/sessionStart.js";
import { stopSpec } from "./hooks/stop.js";

// Every hook is a fresh process; caching compiled ESLint/TypeScript code saves ~70ms per post-edit (Node >= 22.1).
enableCompileCache?.();

const USAGE = "usage: evuality <hook guard|post-edit|stop|session-start | check [--all | --files <path>…] | baseline | doctor [--bench]>";

const hooks: Record<string, HookSpec> = { guard: guardSpec, "post-edit": postEditSpec, stop: stopSpec, "session-start": sessionStartSpec };

async function hook(name: string | undefined): Promise<number> {
  const raw = await readStdin().catch(() => ""); // unreadable stdin -> handled as bad input, exit 0
  const unknown: HookSpec = { name: name ?? "?", requires: [], handler: () => Promise.reject(new Error(`unknown hook '${name ?? ""}'`)) };
  return runHook((name && hooks[name]) || unknown, raw);
}

type Line = (status: "ok" | "warn" | "FAIL", label: string, detail: string) => void;
const line: Line = (status, label, detail) => console.log(`${status.padEnd(4)}  ${label.padEnd(12)} ${detail}`);

async function doctor(root: string): Promise<number> {
  let ok = true;

  line("ok", "node", process.version);
  line("ok", "root", root);
  const { config: cfg, configError } = loadConfigOrDefaults(root);
  if (configError) {
    ok = false;
    line("FAIL", "config", configError);
  } else {
    line("ok", "config", existsSync(join(root, CONFIG_PATH)) ? `${CONFIG_PATH} valid` : "no config file, using defaults");
  }
  await doctorBase(root, cfg);
  await doctorTools(root, cfg);
  line("ok", "thresholds", Object.entries(cfg.thresholds).map(([k, v]) => `${k}=${v}`).join(" "));
  const b = readBaseline(root);
  if (b.error) {
    ok = false;
    line("FAIL", "baseline", b.error);
  } else if (b.exists) {
    const k = b.baseline.keys;
    line("ok", "baseline", `${BASELINE_PATH} created ${b.baseline.createdAt} (knip ${k.knip.length}, jscpd ${k.jscpd.length}, tsc ${k.tsc.length} keys)`);
  } else {
    line("warn", "baseline", `missing ${BASELINE_PATH}: every knip, jscpd and type-error finding counts as new. Run \`evuality baseline\`.`);
  }
  return ok ? 0 : 1;
}

async function doctorBase(root: string, cfg: Config): Promise<void> {
  try {
    const base = await resolveBase(root, cfg.baseBranch);
    line(base.via.startsWith("merge-base") ? "ok" : "warn", "base", `${base.sha.slice(0, 12)} via ${base.via} (baseBranch: ${cfg.baseBranch})`);
  } catch (e) {
    line("warn", "base", e instanceof NotARepo ? "not a git repo: hooks exit 0 without checking" : (e as Error).message);
  }
}

/** The commands Stop would run, resolved from this repo (never the harness's own copies). */
async function doctorTools(root: string, cfg: Config): Promise<void> {
  const tc = typecheckCommand(root, cfg);
  if ("argv" in tc) {
    let version = "";
    const [bin = ""] = tc.argv;
    if (bin.endsWith("/tsc")) {
      const r = await exec(bin, ["--version"], { cwd: root, timeoutMs: 10_000 });
      version = r.code === 0 ? ` [${r.stdout.trim()}]` : ` [--version failed: ${r.spawnError ?? r.stderr.trim()}]`;
    }
    line("ok", "typecheck", tc.argv.join(" ") + version);
  } else {
    line("warn", "typecheck", "skip" in tc ? `skipped: ${tc.skip}` : tc.error);
  }
  const lint = scriptCommand(root, cfg.commands.lint, "lint");
  line("ok", "lint", lint ? lint.join(" ") : "skipped: no lint command or script");
}

async function bench(): Promise<number> {
  const { ms, lines } = await benchPostEdit(fileURLToPath(import.meta.url));
  const [first = 0, ...rest] = ms;
  const median = [...rest].sort((a, b) => a - b)[Math.floor(rest.length / 2)] ?? first;
  console.log(`\nbench post-edit (${lines}-line file, whole hook process, ${ms.length} runs)`);
  console.log(`  first ${first.toFixed(0)}ms, then median ${median.toFixed(0)}ms  [${ms.map((m) => m.toFixed(0)).join(", ")}]  budget 1500ms`);
  return median > 1500 ? 1 : 0;
}

async function main(argv: string[]): Promise<number> {
  const [cmd, sub] = argv;
  const root = process.env.CLAUDE_PROJECT_DIR || process.cwd();
  if (cmd === "hook") return hook(sub);
  if (cmd === "check") return check(root, argv.slice(1));
  if (cmd === "baseline") return baselineCommand(root);
  if (cmd === "doctor") {
    const code = await doctor(root);
    return sub === "--bench" ? Math.max(code, await bench()) : code;
  }
  console.error(USAGE);
  return 1;
}

main(process.argv.slice(2)).then(
  (code) => (process.exitCode = code),
  (e: unknown) => {
    console.error(e);
    process.exitCode = 1;
  },
);
