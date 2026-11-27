#!/usr/bin/env node
import { existsSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_PATH, loadConfig } from "./core/config.js";
import { readStdin, runHook, type HookHandler } from "./core/hookIO.js";

const USAGE = "usage: evuality <hook guard|post-edit|stop | doctor>";
const BASELINE_PATH = ".claude/evuality/baseline.json";

// Filled in by later phases (guard, post-edit, stop).
const hooks: Record<string, HookHandler> = {};

async function hook(name: string | undefined): Promise<number> {
  const raw = await readStdin().catch(() => ""); // unreadable stdin -> handled as bad input, exit 0
  const handler = name ? hooks[name] : undefined;
  return runHook(name ?? "?", handler ?? (() => Promise.reject(new Error(`unknown hook '${name ?? ""}'`))), raw);
}

function doctor(root: string): number {
  let ok = true;
  const line = (status: "ok" | "warn" | "FAIL", label: string, detail: string): void =>
    console.log(`${status.padEnd(4)}  ${label.padEnd(12)} ${detail}`);

  line("ok", "node", process.version);
  line("ok", "root", root);
  try {
    const cfg = loadConfig(root);
    line("ok", "config", existsSync(join(root, CONFIG_PATH)) ? `${CONFIG_PATH} valid` : "no config file, using defaults");
    line("ok", "baseBranch", `${cfg.baseBranch} (configured; resolution not implemented yet)`);
  } catch (e) {
    ok = false;
    line("FAIL", "config", (e as Error).message);
  }
  if (existsSync(join(root, BASELINE_PATH))) line("ok", "baseline", BASELINE_PATH);
  else line("warn", "baseline", `missing ${BASELINE_PATH}: every knip/jscpd finding counts as new. Run \`evuality baseline\`.`);
  return ok ? 0 : 1;
}

async function main(argv: string[]): Promise<number> {
  const [cmd, sub] = argv;
  const root = process.env.CLAUDE_PROJECT_DIR || process.cwd();
  if (cmd === "hook") return hook(sub);
  if (cmd === "doctor") return doctor(root);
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
