import type { RunnerArgs } from "./tests.js";

// Vitest 4.1 flags (checked against `vitest --help` and real runs, see PLAN §12.5):
// - JSON results: --reporter=json --outputFile=<file>
// - coverage: --coverage --coverage.reporter=json-summary --coverage.reportsDirectory=<dir> (keeps ./coverage untouched)
// - --coverage.include=<glob>, repeatable; without it only files loaded by tests are reported
// - no coverage report is written when a test fails (coverage.reportOnFailure defaults to false)
export function vitestArgs({ prefix, resultsFile, coverageDir, include }: RunnerArgs): string[] {
  return [
    ...prefix,
    "--coverage",
    "--coverage.reporter=json-summary",
    `--coverage.reportsDirectory=${coverageDir}`,
    "--reporter=json",
    `--outputFile=${resultsFile}`,
    "--passWithNoTests", // vitest 4 writes results and coverage without it; older versions exit first (not covered by fixtures)
    ...include.map((g) => `--coverage.include=${g}`),
  ];
}
