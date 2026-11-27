import { spawn } from "node:child_process";

export type ExecResult = {
  code: number | null; // null when killed by a signal or never started
  stdout: string;
  stderr: string;
  timedOut: boolean;
  spawnError: string | null; // e.g. ENOENT for a missing binary
};

export type ExecOptions = { cwd: string; timeoutMs: number; env?: NodeJS.ProcessEnv };

/** Run a binary with an argument array (never a shell). Kills the whole process group on timeout. */
export function exec(cmd: string, args: string[], opts: ExecOptions): Promise<ExecResult> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let spawnError: string | null = null;
    let settled = false;

    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      env: opts.env ?? process.env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true, // own process group, so we can kill grandchildren too
    });
    child.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d));
    child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));

    const killGroup = (): void => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        // group already gone
      }
    };

    let grace: NodeJS.Timeout | undefined;
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup();
      // A process that left our group (setsid) can keep the pipes open forever: stop waiting for 'close'.
      grace = setTimeout(() => finish(null), 1000);
    }, opts.timeoutMs);

    const finish = (code: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(grace);
      child.stdout.destroy();
      child.stderr.destroy();
      resolve({ code, stdout, stderr, timedOut, spawnError });
    };

    // Child done: reap leftover grandchildren so they can't hold the pipes and turn a finished run into a timeout.
    child.on("exit", killGroup);

    child.on("error", (err: NodeJS.ErrnoException) => {
      spawnError = err.code ? `${err.code}: ${err.message}` : err.message;
      if (child.pid === undefined) finish(null); // never started; 'close' may not follow
    });
    child.on("close", (code) => finish(code));
  });
}
