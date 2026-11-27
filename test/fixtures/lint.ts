// Source generators for harness ESLint fixtures, calibrated against eslint 10 / sonarjs 4.

/** `handle` with cyclomatic complexity n (n-1 flat ifs), cognitive n-1. */
export const cyclomatic = (n: number): string =>
  `export function handle(x: number): number {\n${Array.from({ length: n - 1 }, (_, k) => `  if (x === ${k}) return ${k};`).join("\n")}\n  return -1;\n}\n`;

const NEST = "  for (const a of xs) {\n    if (a > 0) {\n      if (a > 1) {\n        if (a > 2) {\n          total++;\n        }\n      }\n    }\n  }\n";

/** `tangled` with cognitive complexity 20 + extraFlat (two nested blocks of 10), cyclomatic only 9 + extraFlat. */
export const cognitive = (score: number): string =>
  `export function tangled(xs: number[], y: number): number {\n  let total = 0;\n${NEST}${NEST}${Array.from({ length: score - 20 }, (_, k) => `  if (y === ${k}) total--;`).join("\n")}\n  return total;\n}\n`;

export const lines = (n: number): string => Array.from({ length: n }, (_, i) => `export const v${i} = ${i};`).join("\n") + "\n";
