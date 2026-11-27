export type Finding = {
  checkId: string; // "eslint", "knip", ...
  file?: string; // repo relative POSIX path
  line?: number;
  rule: string; // "complexity", "unused-export", ...
  message: string;
  key: string; // stable identity for baselines, no line numbers
};

export type CheckResult =
  | { status: "pass" }
  | { status: "fail"; findings: Finding[] }
  | { status: "error"; reason: string } // missing, crashed, timed out, unparsable output
  | { status: "skipped"; reason: string }; // not applicable
