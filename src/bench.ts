import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exec } from "./core/exec.js";

// `doctor --bench`: time the real hook process (what Claude Code waits for) on a typical 200-line file.

/** A clean ~200-line TypeScript file: types, a class, loops and branches below every threshold. */
export function sampleSource(lines = 200): string {
  const out = ['import { readFileSync } from "node:fs";', "", "export type Row = { id: number; name: string; tags: string[] };", ""];
  for (let i = 0; out.length < lines - 12; i++) {
    out.push(
      `export function step${i}(rows: Row[], limit: number): Row[] {`,
      "  const kept: Row[] = [];",
      "  for (const row of rows) {",
      "    if (row.id > limit || row.tags.length === 0) continue;",
      `    kept.push({ ...row, name: row.name.trim() + "${i}" });`,
      "  }",
      "  return kept.sort((a, b) => a.id - b.id);",
      "}",
      "",
    );
  }
  out.push(
    "export class Store {",
    "  private rows = new Map<number, Row>();",
    "  load(path: string): void {",
    '    const data = JSON.parse(readFileSync(path, "utf8")) as unknown;',
    "    if (!Array.isArray(data)) throw new Error(`bad file: ${path}`);",
    "    for (const r of data as Row[]) this.rows.set(r.id, r);",
    "  }",
    "  get(id: number): Row | undefined {",
    "    return this.rows.get(id);",
    "  }",
    "}",
  );
  return out.join("\n") + "\n";
}

export async function benchPostEdit(cliPath: string, runs = 5): Promise<{ ms: number[]; lines: number }> {
  const root = mkdtempSync(join(tmpdir(), "evu-bench-"));
  try {
    const src = sampleSource();
    writeFileSync(join(root, "sample.ts"), src);
    const input = JSON.stringify({ session_id: "bench", cwd: root, hook_event_name: "PostToolUse", tool_name: "Write", tool_input: { file_path: join(root, "sample.ts") } });
    const ms: number[] = [];
    for (let i = 0; i < runs; i++) {
      const t = performance.now();
      const r = await exec("sh", ["-c", 'printf "%s" "$EVU_INPUT" | "$EVU_NODE" "$EVU_CLI" hook post-edit'], {
        cwd: root,
        timeoutMs: 60_000,
        env: { ...process.env, EVU_INPUT: input, EVU_NODE: process.execPath, EVU_CLI: cliPath, CLAUDE_PROJECT_DIR: root },
      });
      if (r.code !== 0 || r.stdout !== "") throw new Error(`bench run failed (exit ${r.code}): ${r.stderr || r.stdout || r.spawnError}`);
      ms.push(performance.now() - t);
    }
    return { ms, lines: src.split("\n").length - 1 };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
