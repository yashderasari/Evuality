import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

export const CONFIG_PATH = ".claude/evuality/config.json";

const command = z.array(z.string().min(1)).min(1).nullable().default(null);
const sec = (d: number) => z.number().positive().max(86400).default(d); // setTimeout overflows past ~24.8 days
const on = z.boolean().default(true);

const schema = z.strictObject({
  baseBranch: z.string().regex(/^[^-]/, "must not start with '-'").default("main"), // passed to git as an argument
  toolErrorPolicy: z.enum(["warn", "block"]).default("warn"),
  maxStopRetries: z.number().int().nonnegative().default(3),
  maxFeedbackLines: z.number().int().min(5).default(40),
  thresholds: z
    .strictObject({
      maxLinesPerFile: z.number().int().positive().default(499),
      maxCyclomatic: z.number().int().positive().default(21),
      maxCognitive: z.number().int().positive().default(21),
      minCoverage: z.number().min(0).max(100).default(85),
      duplicateMinTokens: z.number().int().positive().default(50),
    })
    .prefault({}),
  sourceExtensions: z
    .array(z.string().startsWith("."))
    .default([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]),
  ignore: z
    .array(z.string())
    .default(["dist/**", "build/**", "coverage/**", "node_modules/**", "**/*.d.ts", "**/generated/**"]),
  testGlobs: z.array(z.string()).default(["**/*.test.*", "**/*.spec.*", "**/__tests__/**"]),
  coverageExclude: z.array(z.string()).default([]), // left out of coverage only; every other check still applies
  // Config files are protected at any depth (monorepos); harness files only at the root.
  protectedPaths: z
    .array(z.string())
    .default([
      ".claude/settings.json",
      ".claude/settings.local.json",
      ".claude/evuality/**",
      "**/eslint.config.*",
      "**/.eslintrc*",
      "**/tsconfig*.json",
      "**/vitest.config.*",
      "**/vite.config.*",
      "**/jest.config.*",
      "**/knip.json",
      "**/knip.config.*",
      "**/.jscpd.json",
      "**/package.json",
      "node_modules/**", // the installed harness and tools: editing them would switch the gate off
    ]),
  suppressionAllowlist: z.array(z.strictObject({ file: z.string(), rule: z.string() })).default([]),
  commands: z.strictObject({ typecheck: command, lint: command, test: command }).prefault({}),
  timeoutsSec: z
    .strictObject({
      eslint: sec(30),
      typecheck: sec(120),
      lint: sec(120),
      knip: sec(120),
      jscpd: sec(60),
      tests: sec(300),
    })
    .prefault({}),
  checks: z
    .strictObject({ typecheck: on, projectLint: on, knip: on, jscpd: on, coverage: on })
    .prefault({}),
});

export type Config = z.infer<typeof schema>;

export class ConfigError extends Error {}

/** Validate a parsed config object and apply defaults. Throws ConfigError. */
export function parseConfig(raw: unknown, source = CONFIG_PATH): Config {
  const r = schema.safeParse(raw);
  if (r.success) return r.data;
  const issues = r.error.issues.map((i) => `  ${i.path.join(".") || "(root)"}: ${i.message}`);
  throw new ConfigError(`Invalid config in ${source}:\n${issues.join("\n")}`);
}

/** Load `.claude/evuality/config.json` under root. Missing file means defaults. */
export function loadConfig(root: string): Config {
  const path = join(root, CONFIG_PATH);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return parseConfig({});
    throw new ConfigError(`Cannot read ${CONFIG_PATH}: ${(e as Error).message}`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw new ConfigError(`Invalid JSON in ${CONFIG_PATH}: ${(e as Error).message}`);
  }
  return parseConfig(raw);
}

/** For hooks: an invalid config never disables checks. Fall back to built-in defaults and report the error. */
export function loadConfigOrDefaults(root: string): { config: Config; configError: string | null } {
  try {
    return { config: loadConfig(root), configError: null };
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e;
    return { config: parseConfig({}), configError: `${e.message}\n(using built-in defaults until fixed)` };
  }
}
