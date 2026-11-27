#!/usr/bin/env node
import { existsSync } from "node:fs";
import { enableCompileCache } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { benchPostEdit } from "./bench.js";
import { CONFIG_PATH, loadConfigOrDefaults } from "./core/config.js";
import { readStdin, runHook, type HookSpec } from "./core/hookIO.js";
import { guardSpec } from "./hooks/guard.js";
import { postEditSpec } from "./hooks/postEdit.js";

// Every hook is a fresh process; caching compiled ESLint/TypeScript code saves ~70ms per post-edit (Node >= 22.1).
enableCompileCache?.();

const USAGE = "usage: evuality <hook guard|post-edit|stop | doctor [--bench]>";
const BASELINE_PATH = ".claude/evuality/baseline.json";

// stop arrives in Phase 3.
const hooks: Record<string, HookSpec> = { guard: guardSpec, "post-edit": postEditSpec };

async function hook(name: string | undefined): Promise<number> {
  const raw = await readStdin().catch(() => ""); // unreadable stdin -> handled as bad input, exit 0
  const unknown: HookSpec = { name: name ?? "?", requires: [], handler: () => Promise.reject(new Error(`unknown hook '${name ?? ""}'`)) };
  return runHook((name && hooks[name]) || unknown, raw);
}

function doctor(root: string): number {
  let ok = true;
  const line = (status: "ok" | "warn" | "FAIL", label: string, detail: string): void =>
    console.log(`${status.padEnd(4)}  ${label.padEnd(12)} ${detail}`);

  line("ok", "node", process.version);
  line("ok", "root", root);
  const { config: cfg, configError } = loadConfigOrDefaults(root);
  if (configError) {
    ok = false;
    line("FAIL", "config", configError);
  } else {
    line("ok", "config", existsSync(join(root, CONFIG_PATH)) ? `${CONFIG_PATH} valid` : "no config file, using defaults");
  }
  line("ok", "baseBranch", `${cfg.baseBranch} (configured; resolution not implemented yet)`);
  line("ok", "thresholds", Object.entries(cfg.thresholds).map(([k, v]) => `${k}=${v}`).join(" "));
  if (existsSync(join(root, BASELINE_PATH))) line("ok", "baseline", BASELINE_PATH);
  else line("warn", "baseline", `missing ${BASELINE_PATH}: every knip/jscpd finding counts as new. Run \`evuality baseline\`.`);
  return ok ? 0 : 1;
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
  if (cmd === "doctor") {
    const code = doctor(root);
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
