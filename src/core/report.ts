import type { Finding } from "../checks/types.js";

export type ReportOptions = {
  maxLines: number;
  attempt?: { n: number; max: number };
  header?: string[]; // replaces the default "Quality gate failed…" lines (e.g. for `evuality check`)
};

const PROJECT = "(project)"; // group for findings with no file

/** Format findings for Claude: header, grouped by file, sorted by line, capped at maxLines total. */
export function formatFindings(findings: Finding[], opts: ReportOptions): string {
  const attempt = opts.attempt ? ` (attempt ${opts.attempt.n}/${opts.attempt.max})` : "";
  const header = opts.header ?? [
    `Quality gate failed${attempt}. Fix the root cause.`,
    "Do not add suppression comments, skip tests, or edit harness/lint/test configs.",
    "If fixing this needs a decision from the user, such as code they wrote on purpose, ask them and end your turn without changes.",
    "",
  ];

  const byFile = new Map<string, Finding[]>();
  for (const f of findings) {
    const k = f.file ?? PROJECT;
    byFile.set(k, [...(byFile.get(k) ?? []), f]);
  }
  const files = [...byFile.keys()].sort((a, b) => (a === PROJECT ? 1 : b === PROJECT ? -1 : a < b ? -1 : a > b ? 1 : 0)); // not localeCompare: same order on every machine

  // kind: file header, first line of a finding, or a continuation line of a multi-line message
  const body: { text: string; kind: "file" | "finding" | "more" }[] = [];
  for (const file of files) {
    body.push({ text: file, kind: "file" });
    const sorted = [...(byFile.get(file) ?? [])].sort((a, b) => (a.line ?? 0) - (b.line ?? 0));
    for (const f of sorted) {
      const [first = "", ...rest] = f.message.trimEnd().split("\n");
      body.push({ text: `${String(f.line ?? "-").padStart(4)}  ${f.rule.padEnd(20)} ${first}`, kind: "finding" });
      for (const r of rest) body.push({ text: `${" ".repeat(6)}${r.trimEnd()}`, kind: "more" });
    }
  }

  if (header.length + body.length <= opts.maxLines) {
    return [...header, ...body.map((b) => b.text)].join("\n");
  }

  const room = Math.max(0, opts.maxLines - header.length - 2); // reserve blank + "more" line
  const kept = body.slice(0, room);
  while (kept.length > 0 && kept[kept.length - 1]?.kind === "file") kept.pop(); // no dangling file header
  const shown = kept.filter((b) => b.kind === "finding").length;
  return [
    ...header,
    ...kept.map((b) => b.text),
    "",
    `…and ${findings.length - shown} more findings (run \`npx evuality check\` to see all)`,
  ].join("\n");
}
