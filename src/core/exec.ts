import { spawn } from "node:child_process";

export type ExecResult = {
  code: number | null; // null when killed by a signal or never started
  stdout: string;
  stderr: string;
  timedOut: boolean;
  spawnError: string | null; // e.g. ENOENT for a missing binary
  truncated: boolean; // stdout or stderr hit maxBytes; adapters must treat the result as an error
};

export type ExecOptions = { cwd: string; timeoutMs: number; env?: NodeJS.ProcessEnv; maxBytes?: number };

export const MAX_OUTPUT_BYTES = 10 * 1024 * 1024; // per stream

/** Collects a stream up to `max` bytes; decodes once at the end so multi-byte characters never split. */
function capture(max: number) {
  const chunks: Buffer[] = [];
  let bytes = 0;
  let truncated = false;
  return {
    add(chunk: Buffer): void {
      if (bytes >= max) return void (truncated = true);
      const room = max - bytes;
      if (chunk.length > room) truncated = true;
      const kept = chunk.length > room ? chunk.subarray(0, room) : chunk;
      chunks.push(kept);
      bytes += kept.length;
    },
    text: () => Buffer.concat(chunks).toString("utf8"),
    get truncated() {
      return truncated;
    },
  };
}

/** Run a binary with an argument array (never a shell). Kills the whole process group on timeout. */
export function exec(cmd: string, args: string[], opts: ExecOptions): Promise<ExecResult> {
  return new Promise((resolve) => {
    const out = capture(opts.maxBytes ?? MAX_OUTPUT_BYTES);
    const err = capture(opts.maxBytes ?? MAX_OUTPUT_BYTES);
    let timedOut = false;
    let spawnError: string | null = null;
    let settled = false;

    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      env: opts.env ?? process.env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true, // own process group, so we can kill grandchildren too
    });
    child.stdout.on("data", (d: Buffer) => out.add(d));
    child.stderr.on("data", (d: Buffer) => err.add(d));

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
      const truncated = out.truncated || err.truncated;
      resolve({ code, stdout: out.text(), stderr: err.text(), timedOut, spawnError, truncated });
    };

    // Child done: reap leftover grandchildren so they can't hold the pipes and turn a finished run into a timeout.
    child.on("exit", killGroup);

    child.on("error", (e: NodeJS.ErrnoException) => {
      spawnError = e.code ? `${e.code}: ${e.message}` : e.message;
      if (child.pid === undefined) finish(null); // never started; 'close' may not follow
    });
    child.on("close", (code) => finish(code));
  });
}
