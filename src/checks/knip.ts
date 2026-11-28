import type { Config } from "../core/config.js";
import { exec } from "../core/exec.js";
import { execProblem, resolveBin } from "../core/resolve.js";
import { tail } from "./typecheck.js";
import type { CheckResult, Finding } from "./types.js";

// knip (PLAN §12.3): whole repo, the target repo's own knip. Checked against knip 6.49: `--reporter json` prints
// `{ issues: [{ file, <issueType>: [{ name, namespace?, line, col, pos }] | [[{ name }, …]] , … }] }` and exits 1
// when there are issues (2 on a config error, with no JSON).

const LABELS: Record<string, string> = {
  files: "Unused file",
  dependencies: "Unused dependency",
  devDependencies: "Unused devDependency",
  optionalPeerDependencies: "Referenced optional peerDependency",
  unlisted: "Unlisted dependency",
  binaries: "Unlisted binary",
  unresolved: "Unresolved import",
  exports: "Unused export",
  types: "Unused exported type",
  enumMembers: "Unused enum member",
  namespaceMembers: "Unused namespace member",
  duplicates: "Duplicate export",
};

type Item = { name?: string; namespace?: string; line?: number };

/** Symbol for the key: `name`, `Namespace.name` for members, `a|b` (sorted) for duplicate-export groups. No positions. */
function symbol(item: Item | Item[]): { name: string; line?: number } {
  if (Array.isArray(item)) {
    const line = item[0]?.line;
    return { name: item.map((i) => i.name ?? "").sort().join("|"), ...(line !== undefined && { line }) };
  }
  return { name: [item.namespace, item.name].filter(Boolean).join("."), ...(item.line !== undefined && { line: item.line }) };
}

/** Normalize knip's JSON into findings with key `knip|<issueType>|<file>|<symbol>`. Throws on an unexpected shape. */
export function parseKnip(json: unknown): Finding[] {
  const issues = (json as { issues?: unknown }).issues;
  if (!Array.isArray(issues)) throw new Error("no `issues` array");
  const out: Finding[] = [];
  for (const entry of issues as Record<string, unknown>[]) {
    const file = typeof entry.file === "string" ? entry.file : "";
    for (const [type, items] of Object.entries(entry)) {
      if (!Array.isArray(items)) continue;
      for (const item of items as (Item | Item[])[]) {
        const s = symbol(item);
        const what = type === "files" ? "" : `: ${s.name}`;
        out.push({ checkId: "knip", file, ...(s.line !== undefined && { line: s.line }), rule: `knip-${type}`, message: `${LABELS[type] ?? type}${what}`, key: `knip|${type}|${file}|${s.name}` });
      }
    }
  }
  return out;
}

export async function knip(root: string, config: Config): Promise<CheckResult> {
  const bin = resolveBin(root, "knip");
  if (!bin.ok) return { status: "error", reason: bin.reason };
  const argv = [...bin.argv, "--reporter", "json", "--no-progress"];
  const [cmd = "", ...args] = argv;
  const r = await exec(cmd, args, { cwd: root, timeoutMs: config.timeoutsSec.knip * 1000 });
  const problem = execProblem(r, root, ["knip", ...args], config.timeoutsSec.knip);
  if (problem) return { status: "error", reason: problem };
  let findings: Finding[];
  try {
    findings = parseKnip(JSON.parse(r.stdout));
  } catch (e) {
    return { status: "error", reason: `knip output is not the expected JSON (${(e as Error).message}); exit ${r.code}:\n${tail(r.stderr || r.stdout, 10)}` };
  }
  return findings.length > 0 ? { status: "fail", findings } : { status: "pass" };
}
