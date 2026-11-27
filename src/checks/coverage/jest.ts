import type { RunnerArgs } from "./tests.js";

// Jest 30 flags (checked against `jest --help` and real runs, see PLAN §12.5):
// - JSON results: --json --outputFile=<file>
// - coverage: --coverage --coverageReporters=json-summary --coverageDirectory=<dir> (keeps ./coverage untouched)
// - --collectCoverageFrom=<glob>, repeatable, relative to rootDir; replaces the config's list for this run
// - unlike Vitest, Jest still writes the coverage summary when tests fail
export function jestArgs({ prefix, resultsFile, coverageDir, include }: RunnerArgs): string[] {
  return [
    ...prefix,
    "--ci",
    "--json",
    `--outputFile=${resultsFile}`,
    "--coverage",
    "--coverageReporters=json-summary",
    `--coverageDirectory=${coverageDir}`,
    "--passWithNoTests",
    ...include.map((g) => `--collectCoverageFrom=${g}`),
  ];
}
