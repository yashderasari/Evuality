import { describe, expect, it } from "vitest";
import { exec } from "../../src/core/exec.js";

const cwd = process.cwd();

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("exec", () => {
  it("captures stdout, stderr and exit code", async () => {
    const r = await exec("sh", ["-c", "echo out; echo err >&2; exit 3"], { cwd, timeoutMs: 5000 });
    expect(r).toEqual({ code: 3, stdout: "out\n", stderr: "err\n", timedOut: false, spawnError: null });
  });

  it("passes args without a shell", async () => {
    const r = await exec("echo", ["a; rm -rf /", "$HOME"], { cwd, timeoutMs: 5000 });
    expect(r.stdout).toBe("a; rm -rf / $HOME\n");
  });

  it("missing binary returns spawnError", async () => {
    const r = await exec("evuality-no-such-binary", [], { cwd, timeoutMs: 5000 });
    expect(r.spawnError).toMatch(/ENOENT/);
    expect(r.code).toBeNull();
    expect(r.timedOut).toBe(false);
  });

  it("timeout kills the whole process group", async () => {
    const start = Date.now();
    // child shell prints its background grandchild's pid, then waits
    const r = await exec("sh", ["-c", "sleep 30 & echo $!; wait"], { cwd, timeoutMs: 300 });
    expect(r.timedOut).toBe(true);
    expect(Date.now() - start).toBeLessThan(5000);
    const grandchild = Number(r.stdout.trim());
    expect(grandchild).toBeGreaterThan(0);
    for (let i = 0; i < 20 && alive(grandchild); i++) await new Promise((res) => setTimeout(res, 50));
    expect(alive(grandchild)).toBe(false);
  });
});
