import { z } from "zod";

const inputSchema = z.object({
  session_id: z.string().min(1),
  cwd: z.string().min(1),
  hook_event_name: z.string().min(1),
  tool_name: z.string().optional(),
  tool_input: z
    .object({ file_path: z.string().optional(), command: z.string().optional() })
    .loose()
    .optional(),
});

export type HookInput = z.infer<typeof inputSchema>;

/** What a hook decided. `warn` passes with a systemMessage; `block` exits 2 with stderr. */
export type HookOutcome =
  | { kind: "pass" }
  | { kind: "warn"; message: string }
  | { kind: "block"; message: string };

export type HookIO = {
  stdout: (s: string) => void;
  stderr: (s: string) => void;
  env: NodeJS.ProcessEnv;
};

const defaultIO: HookIO = {
  stdout: (s) => process.stdout.write(s),
  stderr: (s) => process.stderr.write(s),
  env: process.env,
};

export function parseHookInput(raw: string): HookInput {
  if (raw.trim() === "") throw new Error("empty hook input on stdin");
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (e) {
    throw new Error(`hook input is not JSON: ${(e as Error).message}`);
  }
  const r = inputSchema.safeParse(json);
  if (!r.success) throw new Error(`unexpected hook input: ${r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
  return r.data;
}

export function projectRoot(input: HookInput, env: NodeJS.ProcessEnv): string {
  return env.CLAUDE_PROJECT_DIR || input.cwd;
}

/** Write the outcome per the exit-code contract and return the exit code. Never mixes exit 2 with stdout JSON. */
export function emit(outcome: HookOutcome, io: HookIO = defaultIO): number {
  switch (outcome.kind) {
    case "pass":
      return 0;
    case "warn":
      io.stdout(JSON.stringify({ systemMessage: outcome.message }) + "\n");
      return 0;
    case "block":
      io.stderr(outcome.message.endsWith("\n") ? outcome.message : outcome.message + "\n");
      return 2;
  }
}

export type HookHandler = (input: HookInput, root: string) => Promise<HookOutcome>;

/** Top-level wrapper for every hook: any harness failure (bad stdin, throw) exits 0 with a systemMessage. */
export async function runHook(name: string, handler: HookHandler, raw: string, io: HookIO = defaultIO): Promise<number> {
  try {
    const input = parseHookInput(raw);
    return emit(await handler(input, projectRoot(input, io.env)), io);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return emit({ kind: "warn", message: `evuality ${name} hook error (not blocking): ${msg}` }, io);
  }
}

export async function readStdin(): Promise<string> {
  let data = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) data += chunk as string;
  return data;
}
