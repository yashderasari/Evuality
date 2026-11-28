import { basename } from "node:path";
import picomatch from "picomatch";
import { loadConfigOrDefaults } from "../core/config.js";
import { repoPathCandidates } from "../core/paths.js";
import { withWarning, type HookInput, type HookOutcome, type HookSpec } from "../core/hookIO.js";
import { noteToolUse } from "../core/state.js";

// PreToolUse guard (PLAN §9.1). Pure in-process: no external commands; aim < 100ms.

const READ_ONLY = new Set(["cat", "head", "tail", "less", "grep", "rg", "wc", "ls", "jq"]);
const ALLOWED_GIT = new Set(["diff", "log", "show", "status", "add"]); // add only stages; restore/checkout stay blocked
const SHELLS = new Set(["sh", "bash", "zsh", "dash"]);

const blockedPath = (p: string) =>
  `Blocked: ${p} is protected by the quality harness. If this change is needed, stop and ask the user.`;
const NO_VERIFY = "Blocked: --no-verify skips git hooks. Fix what the hook reports instead, or stop and ask the user.";
const FORCE_PUSH = "Blocked: force push can overwrite remote history. Stop and ask the user.";
const REBASELINE =
  "Blocked: `evuality baseline` rewrites the list of accepted findings. Only the user runs it. Fix the new findings instead, or stop and ask the user.";
const DEP_CHANGE =
  "Blocked: adding or removing dependencies edits package.json, which is protected. Stop and ask the user to make the dependency change.";

// Package manager subcommands that edit package.json when given a package (npm aliases included).
const DEP_SUBCOMMANDS: Record<string, Set<string>> = {
  npm: new Set(["i", "in", "install", "add", "uninstall", "un", "remove", "rm", "r", "unlink"]),
  pnpm: new Set(["add", "remove", "rm", "uninstall", "un"]),
  yarn: new Set(["add", "remove"]),
};

export const guardSpec: HookSpec = {
  name: "guard",
  requires: ["tool_name", "tool_input"],
  handler: (input, root) => Promise.resolve(guard(input, root)),
};

export function guard(input: HookInput, root: string): HookOutcome {
  const { config, configError } = loadConfigOrDefaults(root);
  const isProtected = protectedMatcher(config.protectedPaths);
  const ti = input.tool_input ?? {};
  const reason =
    input.tool_name === "Bash"
      ? checkBash(ti.command ?? "", root, isProtected)
      : checkPath(ti.file_path ?? ti.notebook_path, root, isProtected);
  if (!reason) recordToolUse(root, input);
  return withWarning(reason ? { kind: "block", message: reason } : { kind: "pass" }, configError);
}

/** Tell Stop whether Claude may have changed a file since the last block (§9.3 yield rule). Never fails the guard. */
function recordToolUse(root: string, input: HookInput): void {
  const mayWrite = input.tool_name === "Bash" ? !bashOnlyReads(input.tool_input?.command ?? "") : true;
  try {
    noteToolUse(root, input.session_id, mayWrite);
  } catch {
    // state is best effort; the guard's decision doesn't depend on it
  }
}

// ---- paths -------------------------------------------------------------------------------

type Matcher = (repoPath: string) => boolean;

/** Protected if a glob matches, or if the path is a directory containing a literal protected path (e.g. `.claude`). */
function protectedMatcher(patterns: string[]): Matcher {
  const nocase = process.platform === "darwin"; // default macOS filesystems are case-insensitive
  const isMatch = picomatch(patterns, { dot: true, nocase });
  const fold = (s: string) => (nocase ? s.toLowerCase() : s);
  const bases = patterns.map((p) => fold(picomatch.scan(p).base)).filter((b) => b !== "");
  return (p) => isMatch(p) || bases.some((b) => b.startsWith(fold(p) + "/"));
}

/** The first name of `p` (as written or resolved, see repoPathCandidates) that is protected, or null. */
function protectedName(p: string, root: string, isProtected: Matcher): string | null {
  return repoPathCandidates(p, root).find((rel) => isProtected(rel)) ?? null;
}

function checkPath(p: string | undefined, root: string, isProtected: Matcher): string | null {
  const rel = p ? protectedName(p, root, isProtected) : null;
  return rel !== null ? blockedPath(rel) : null;
}

// ---- bash --------------------------------------------------------------------------------

type Segment = { words: string[]; targets: string[] }; // targets: output redirect destinations
type Lexed = { segments: Segment[]; opaque: boolean }; // opaque: $(…), `…` or <(…) we can't see into

const SEPARATORS = new Set([";", "&", "|", "\n", "(", ")"]);

/** Minimal shell lexer: quotes, escapes, separators and output redirects. Best effort by design. */
export function lex(cmd: string): Lexed {
  const segments: Segment[] = [];
  let seg: Segment = { words: [], targets: [] };
  let word: string | null = null;
  let quote: "'" | '"' | null = null;
  let opaque = false;
  let target = false; // next word is a redirect destination
  const endWord = () => {
    if (word !== null) (target ? seg.targets : seg.words).push(word);
    if (word !== null) target = false;
    word = null;
  };
  const endSeg = () => {
    endWord();
    if (seg.words.length > 0 || seg.targets.length > 0) segments.push(seg);
    seg = { words: [], targets: [] };
    target = false;
  };

  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i] ?? "";
    const next = cmd[i + 1] ?? "";
    if (quote === "'") {
      if (c === "'") quote = null;
      else word += c;
    } else if (c === "\\") {
      word = (word ?? "") + next;
      i++;
    } else if (c === "`" || (c === "$" && next === "(")) {
      opaque = true;
      word = (word ?? "") + c;
    } else if (quote === '"') {
      if (c === '"') quote = null;
      else word += c;
    } else if (c === "'" || c === '"') {
      quote = c;
      word ??= "";
    } else if (c === ">" || (c === "&" && next === ">")) {
      endWord();
      target = true;
      if (next === "(") opaque = true;
      while (/[>&|]/.test(cmd[i + 1] ?? "")) i++; // >>, >|, &>, >&
    } else if (c === "<") {
      endWord();
      if (next === "(") opaque = true;
    } else if (SEPARATORS.has(c)) {
      endSeg();
    } else if (c === " " || c === "\t") {
      endWord();
    } else {
      word = (word ?? "") + c;
    }
  }
  endSeg();
  return { segments, opaque };
}

/** Segments, plus the segments of strings handed to `sh -c` / `eval`, which a shell will execute. */
function deepSegments(cmd: string, depth = 0): Lexed {
  const top = lex(cmd);
  if (depth >= 3) return top;
  const out: Lexed = { segments: [...top.segments], opaque: top.opaque };
  for (const s of top.segments) {
    const [w0 = "", w1] = s.words;
    const nested = SHELLS.has(basename(w0)) && w1 === "-c" ? s.words.slice(2, 3) : w0 === "eval" ? [s.words.slice(1).join(" ")] : [];
    for (const n of nested) {
      const inner = deepSegments(n, depth + 1);
      out.segments.push(...inner.segments);
      out.opaque ||= inner.opaque;
    }
  }
  return out;
}

const shortFlagWith = (letter: string) => new RegExp(`^-[a-zA-Z]*${letter}[a-zA-Z]*$`);

/** `npm i foo`, `pnpm add foo`, `yarn remove foo`, `npm pkg set …`. Bare `npm install` / `npm ci` pass; so do global installs. */
function changesDependencies(words: string[]): boolean {
  const [pm = "", ...rest] = words;
  const subs = DEP_SUBCOMMANDS[basename(pm)];
  if (!subs) return false;
  const args = rest.filter((w) => !w.startsWith("-"));
  const [sub = "", ...pkgs] = args;
  if (basename(pm) === "npm" && sub === "pkg") return pkgs[0] === "set" || pkgs[0] === "delete";
  const global = rest.includes("-g") || rest.includes("--global");
  return subs.has(sub) && (basename(pm) !== "npm" || pkgs.length > 0) && !global;
}

/** `npx evuality baseline`, `node_modules/.bin/evuality baseline`, `node …/evuality/dist/cli.js baseline`. */
const runsBaseline = (words: string[]) =>
  words.includes("baseline") && words.some((w) => /(^|\/)evuality$/.test(w) || /evuality\/dist\/cli\.js$/.test(w));

function alwaysBlocked({ words }: Segment): string | null {
  if (words.includes("--no-verify")) return NO_VERIFY;
  if (runsBaseline(words)) return REBASELINE;
  if (changesDependencies(words)) return DEP_CHANGE;
  if (basename(words[0] ?? "") !== "git") return null;
  if (words.includes("commit") && words.some((w) => shortFlagWith("n").test(w))) return NO_VERIFY; // -n = --no-verify
  const forced = (w: string) => /^--force(-with-lease)?(=.*)?$/.test(w) || shortFlagWith("f").test(w) || /^\+./.test(w);
  return words.includes("push") && words.some(forced) ? FORCE_PUSH : null;
}

/** Segments allowed to mention a protected path: read-only commands, plus `git add` (staging doesn't change the file). */
function isAllowed(s: Segment): boolean {
  if (s.words.some((w) => w.startsWith("--output"))) return false;
  const w0 = basename(s.words[0] ?? "");
  return READ_ONLY.has(w0) || (w0 === "git" && ALLOWED_GIT.has(s.words[1] ?? ""));
}

// Commands that only read or print, for the yield rule. Output redirects still count as writes.
const PRINTS = new Set(["pwd", "echo", "printf", "cd", "true", "which", "type", "stat", "basename", "dirname"]);
const READ_GIT = new Set(["diff", "log", "show", "status", "ls-files", "rev-parse", "blame", "grep"]);

/** True when every segment of `cmd` only reads: a read-only command, no output redirect, nothing opaque. */
export function bashOnlyReads(cmd: string): boolean {
  const { segments, opaque } = deepSegments(cmd);
  if (opaque) return false;
  return segments.every((s) => {
    if (s.targets.length > 0 || s.words.some((w) => w.startsWith("--output"))) return false;
    if (s.words.length === 0) return true;
    const w0 = basename(s.words[0] ?? "");
    return READ_ONLY.has(w0) || PRINTS.has(w0) || (w0 === "git" && READ_GIT.has(s.words[1] ?? ""));
  });
}

// `--file=x` style words; with opaque substitutions also split "$(sed -i x tsconfig.json)" into its parts.
const PLAIN_SPLIT = /=/;
const OPAQUE_SPLIT = /[=\s()`$]+/;

function firstProtected(words: string[], root: string, isProtected: Matcher, split = PLAIN_SPLIT): string | null {
  for (const w of words.flatMap((w) => w.split(split))) {
    const rel = w ? protectedName(w, root, isProtected) : null;
    if (rel !== null) return rel;
  }
  return null;
}

const INTERPRETERS = new Set(["node", "sh", "bash", "zsh", "dash"]);

/** Flags whose value a tool only reads (its config file). Every other argument still counts as a mention. */
const READ_ONLY_CONFIG_FLAGS: Record<string, string[]> = {
  tsc: ["-p", "--project"],
  eslint: ["-c", "--config"],
  vitest: ["-c", "--config"],
  jest: ["-c", "--config"],
  knip: ["-c", "--config"],
  jscpd: ["-c", "--config"],
};

/** Drop the values of a tool's read-only config flags (`-p x`, `--project=x`), wherever the tool sits in the first
 * three words: `tsc`, `npx tsc`, `pnpm exec tsc`, `node_modules/.bin/tsc`, `node node_modules/typescript/bin/tsc`. */
function withoutConfigReads(words: string[]): string[] {
  const at = words.slice(0, 3).findIndex((w) => basename(w) in READ_ONLY_CONFIG_FLAGS);
  if (at < 0) return words;
  const flags = READ_ONLY_CONFIG_FLAGS[basename(words[at] ?? "")] ?? [];
  const out = words.slice(0, at + 1);
  for (let i = at + 1; i < words.length; i++) {
    const w = words[i] ?? "";
    if (flags.includes(w)) i++; // skip its value
    else if (!flags.some((f) => f.startsWith("--") && w.startsWith(`${f}=`))) out.push(w);
  }
  return out;
}

/**
 * The words that count as mentioning a path: running a file isn't writing it, so the command itself
 * (`./node_modules/.bin/vitest run`) and the script handed to an interpreter (`node node_modules/x/cli.js`)
 * are skipped, and so are the config files tools only read (`tsc -p tsconfig.json`). Other arguments still count.
 */
function mentionWords(words: string[]): string[] {
  const skip = INTERPRETERS.has(basename(words[0] ?? "")) && !(words[1] ?? "").startsWith("-") ? 2 : 1;
  return withoutConfigReads(words).slice(skip);
}

export function checkBash(cmd: string, root: string, isProtected: Matcher): string | null {
  const { segments, opaque } = deepSegments(cmd);
  for (const s of segments) {
    const hard = alwaysBlocked(s);
    if (hard) return hard;
  }
  for (const s of segments) {
    const written = firstProtected(s.targets, root, isProtected); // `… > tsconfig.json`
    if (written !== null) return blockedPath(written);
    const p = firstProtected(mentionWords(s.words), root, isProtected, opaque ? OPAQUE_SPLIT : PLAIN_SPLIT);
    if (p !== null && (opaque || !isAllowed(s))) return blockedPath(p);
  }
  return null;
}
