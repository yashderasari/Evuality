import { describe, expect, it } from "vitest";
import { runHook, withWarning, type HookHandler, type HookIO, type HookOutcome } from "../../src/core/hookIO.js";

function io(env: NodeJS.ProcessEnv = {}) {
  const out = { stdout: "", stderr: "" };
  const h: HookIO = { stdout: (s) => (out.stdout += s), stderr: (s) => (out.stderr += s), env };
  return { h, out };
}

const valid = JSON.stringify({
  session_id: "s1",
  cwd: "/repo",
  hook_event_name: "PreToolUse",
  tool_name: "Edit",
  tool_input: { file_path: "src/a.ts", old_string: "x" },
});
const returning = (o: HookOutcome) => () => Promise.resolve(o);
const spec = (name: string, handler: HookHandler, requires: ("session_id" | "cwd" | "tool_name")[] = ["session_id", "cwd"]) => ({ name, requires, handler });

describe("hookIO", () => {
  it.each(["", "   ", "not json", "[]", '{"cwd":"/x"}', '{"session_id":5,"cwd":"/x"}'])("bad stdin %j -> exit 0 with systemMessage", async (raw) => {
    const { h, out } = io();
    let called = false;
    const code = await runHook(spec("guard", () => ((called = true), Promise.resolve({ kind: "block", message: "x" }))), raw, h);
    expect(code).toBe(0);
    expect(called).toBe(false);
    expect(out.stderr).toBe("");
    expect(JSON.parse(out.stdout).systemMessage).toMatch(/evuality guard hook error/);
  });

  it("pass -> exit 0, no output", async () => {
    const { h, out } = io();
    expect(await runHook(spec("stop", returning({ kind: "pass" })), valid, h)).toBe(0);
    expect(out).toEqual({ stdout: "", stderr: "" });
  });

  it("warn -> exit 0, stdout systemMessage only", async () => {
    const { h, out } = io();
    expect(await runHook(spec("stop", returning({ kind: "warn", message: "careful" })), valid, h)).toBe(0);
    expect(JSON.parse(out.stdout)).toEqual({ systemMessage: "careful" });
    expect(out.stderr).toBe("");
  });

  it("block -> exit 2, stderr only", async () => {
    const { h, out } = io();
    expect(await runHook(spec("stop", returning({ kind: "block", message: "bad" })), valid, h)).toBe(2);
    expect(out).toEqual({ stdout: "", stderr: "bad\n" });
  });

  it("handler throw -> exit 0 with systemMessage", async () => {
    const { h, out } = io();
    expect(await runHook(spec("stop", () => Promise.reject(new Error("boom"))), valid, h)).toBe(0);
    expect(JSON.parse(out.stdout).systemMessage).toMatch(/boom/);
  });

  it("root is CLAUDE_PROJECT_DIR, then cwd, then process.cwd()", async () => {
    const roots: string[] = [];
    const rec = spec("x", (_, root) => (roots.push(root), Promise.resolve<HookOutcome>({ kind: "pass" })), []);
    await runHook(rec, valid, io({ CLAUDE_PROJECT_DIR: "/proj" }).h);
    await runHook(rec, valid, io({}).h);
    await runHook(rec, '{"tool_name":"Edit"}', io({}).h);
    expect(roots).toEqual(["/proj", "/repo", process.cwd()]);
  });

  it("requires only the fields a hook names", async () => {
    const { h, out } = io();
    const noSession = JSON.stringify({ tool_name: "Edit", tool_input: {} });
    expect(await runHook(spec("guard", returning({ kind: "block", message: "b" }), ["tool_name"]), noSession, h)).toBe(2);
    expect(await runHook(spec("stop", returning({ kind: "block", message: "b" }), ["session_id"]), noSession, h)).toBe(0);
    expect(JSON.parse(out.stdout).systemMessage).toMatch(/missing session_id/);
  });

  it("withWarning keeps the exit kind and appends the warning", () => {
    expect(withWarning({ kind: "pass" }, null)).toEqual({ kind: "pass" });
    expect(withWarning({ kind: "pass" }, "w")).toEqual({ kind: "warn", message: "w" });
    expect(withWarning({ kind: "warn", message: "a" }, "w")).toEqual({ kind: "warn", message: "a\nw" });
    expect(withWarning({ kind: "block", message: "a" }, "w")).toEqual({ kind: "block", message: "a\n\nAlso: w" });
  });
});
