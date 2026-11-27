import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi, type Mock } from "vitest";

// Every child_process entry point becomes a spy; the guard must never call one (§9.1: no external processes).
const spies = vi.hoisted(() => [] as { name: string; fn: Mock }[]);
const spyAll = async (load: () => Promise<Record<string, unknown>>) => {
  const real = await load();
  const out: Record<string, unknown> = {};
  for (const [name, v] of Object.entries(real)) {
    if (typeof v !== "function") continue;
    const fn = vi.fn(() => {
      throw new Error(`guard spawned via child_process.${name}`);
    });
    spies.push({ name, fn });
    out[name] = fn;
  }
  return { ...out, default: out };
};
vi.mock("node:child_process", () => spyAll(() => vi.importActual("node:child_process")));
vi.mock("child_process", () => spyAll(() => vi.importActual("child_process")));

const { guard } = await import("../../src/hooks/guard.js");

describe("guard (in-process)", () => {
  it("never spawns a process", async () => {
    const root = mkdtempSync(join(tmpdir(), "evu-guard-unit-"));
    writeFileSync(join(root, "tsconfig.json"), "{}");
    const bash = (command: string) => guard({ tool_name: "Bash", tool_input: { command } }, root);
    const write = (file_path: string) => guard({ tool_name: "Write", tool_input: { file_path } }, root);

    expect(write("tsconfig.json").kind).toBe("block");
    expect(write("src/a.ts").kind).toBe("pass");
    expect(bash("cat tsconfig.json").kind).toBe("pass");
    expect(bash('bash -c "sed -i x tsconfig.json" && cat "$(echo x)"').kind).toBe("block");
    expect(bash("npm i zod; git push -f").kind).toBe("block");

    // Prove the mock is live: anything importing child_process (as the guard would have to) gets the spies.
    const cp = await import("node:child_process");
    expect(vi.isMockFunction(cp.spawn) && vi.isMockFunction(cp.execFileSync)).toBe(true);
    expect(spies.filter((s) => s.fn.mock.calls.length > 0).map((s) => s.name)).toEqual([]);
  });
});
