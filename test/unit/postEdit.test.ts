import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { runHook, type HookIO } from "../../src/core/hookIO.js";

// ESLint import mocked to throw (plan Phase 2): post-edit must apply toolErrorPolicy, never crash or pass silently.
vi.mock("eslint", () => {
  throw new Error("simulated: cannot load eslint");
});

const { postEditSpec } = await import("../../src/hooks/postEdit.js");

function repo(policy: "warn" | "block"): string {
  const root = mkdtempSync(join(tmpdir(), "evu-post-unit-"));
  mkdirSync(join(root, ".claude/evuality"), { recursive: true });
  writeFileSync(join(root, ".claude/evuality/config.json"), JSON.stringify({ toolErrorPolicy: policy }));
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src/a.ts"), "export const a = 1;\n");
  return root;
}

async function run(root: string) {
  const out = { stdout: "", stderr: "" };
  const io: HookIO = { stdout: (s) => (out.stdout += s), stderr: (s) => (out.stderr += s), env: { CLAUDE_PROJECT_DIR: root } };
  const input = JSON.stringify({ tool_name: "Write", tool_input: { file_path: join(root, "src/a.ts") } });
  return { code: await runHook(postEditSpec, input, io), ...out };
}

describe("post-edit with ESLint unavailable", () => {
  it("warn policy -> exit 0 with a systemMessage naming the problem", async () => {
    const r = await run(repo("warn"));
    expect(r.code).toBe(0);
    expect(r.stderr).toBe("");
    const msg = JSON.parse(r.stdout).systemMessage as string;
    expect(msg).toMatch(/could not check src\/a\.ts: harness ESLint failed: .+Reinstall the harness/); // vitest wraps the mock's error text
    expect(msg).not.toMatch(/hook error/); // a tool error, not a harness crash
  });

  it("block policy -> exit 2 with the reason on stderr", async () => {
    const r = await run(repo("block"));
    expect(r.code).toBe(2);
    expect(r.stdout).toBe("");
    expect(r.stderr).toMatch(/could not check src\/a\.ts: harness ESLint failed/);
  });
});
