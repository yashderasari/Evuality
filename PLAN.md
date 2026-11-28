# Claude Code Quality Harness: v1 Plan

## 0. Instructions for the coding agent

- Build one phase at a time. Stop after each phase and report what was built, what was tested and anything left unresolved.
- Write tests for each module before or alongside it. A phase is done only when its acceptance tests pass and `npm run check` passes.
- Don't add features, languages, commands or config options that aren't in this plan. If something looks missing, list it in your phase report.
- Run external tools with `spawn` and an argument array, never a shell string.
- Every external tool can be missing, crash, hang or change its output format. Handle all four.
- Where this plan names a CLI flag or JSON output shape, check it against the installed tool version first. If they differ, adapt and note it in your report.
- Platform: macOS and Linux. Windows is out of scope for v1.

## 1. Goal

A deterministic quality gate for Claude Code, built on hooks, for TypeScript and JavaScript repos. It:

1. Blocks Claude from loosening the gate (editing configs, adding suppression comments)
2. Checks each file right after Claude edits it
3. Stops Claude from ending a turn while changed code fails the checks
4. Reports tool problems visibly instead of silently skipping them

Not in v1: an interactive setup wizard, global install, CI generation, Git hook integration, mutation testing in hooks, Halstead, CRAP and other languages.

## 2. Thresholds

All `max` values are inclusive. A value equal to `max` passes.

| Metric | Config key | Default | Where |
|---|---|---|---|
| Lines per file | `maxLinesPerFile` | 499 | post-edit, stop |
| Cyclomatic complexity per function | `maxCyclomatic` | 21 | post-edit, stop |
| Cognitive complexity per function | `maxCognitive` | 21 | post-edit, stop |
| Explicit `any` | (always 0) | 0 | post-edit, stop |
| Type errors | (always 0) | 0 | stop |
| New suppression comments | (always 0, allowlist available) | 0 | stop |
| New dead code (knip) | (always 0 new) | 0 | stop |
| New duplicate blocks (jscpd) | `duplicateMinTokens` | 50 tokens | stop |
| Line coverage per changed source file | `minCoverage` | 85 | stop |
| Failing tests | (always 0) | 0 | stop |

`unknown` is allowed. It's the safe alternative to `any`.

## 3. Architecture

One Node CLI, `evuality`, with three hook entry points that share the same core.

```
Claude Code hook ──stdin JSON──▶ evuality hook <guard|post-edit|stop>
                                    │
                    ┌───────────────┼────────────────┐
                    ▼               ▼                ▼
                 config.ts       git.ts           state.ts
                    │               │                │
                    └──────▶ checks/* (adapters) ◀───┘
                                    │
                                 report.ts ──▶ exit code + stderr/stdout
```

Installation: the harness is its own package. Target repos install it as a dev dependency, using `npm i -D file:../evuality` during development. ESLint, typescript-eslint and the sonarjs plugin are dependencies of the **harness**, not the target repo. They load from the harness's own `node_modules` (resolved from the harness's real path, so a `file:` symlink install works). The harness also ships its own `typescript` (pinned `~6.0`, the newest typescript-eslint 8 supports) because the parser needs it at runtime. The `typecheck` check still uses the **target repo's** TypeScript. Vitest or Jest, knip and jscpd are resolved from the **target repo's** `node_modules`.

## 4. Package layout

```
evuality/
├── package.json            # "bin": { "evuality": "dist/cli.js" }, type: module
├── tsconfig.json           # strict: true
├── src/
│   ├── cli.ts              # command routing
│   ├── hooks/
│   │   ├── guard.ts        # PreToolUse
│   │   ├── postEdit.ts     # PostToolUse
│   │   └── stop.ts         # Stop
│   ├── core/
│   │   ├── config.ts       # load, validate (zod), apply defaults
│   │   ├── git.ts          # base resolution, changed files
│   │   ├── state.ts        # retry counter, last pass fingerprint
│   │   ├── exec.ts         # spawn with timeout, kill tree, capture output
│   │   ├── resolve.ts      # find binaries in target node_modules
│   │   ├── baseline.ts     # read/write/diff baseline findings
│   │   ├── hookIO.ts       # parse stdin, emit exit codes and JSON
│   │   └── report.ts       # format findings, cap length
│   ├── checks/
│   │   ├── types.ts        # Finding, CheckResult
│   │   ├── eslintRules.ts  # LOC, complexity, cognitive, any
│   │   ├── suppressions.ts
│   │   ├── protectedDiff.ts
│   │   ├── typecheck.ts
│   │   ├── projectLint.ts
│   │   ├── knip.ts
│   │   ├── jscpd.ts
│   │   └── coverage/
│   │       ├── vitest.ts
│   │       └── jest.ts
│   └── eslint/harnessConfig.ts
├── templates/
│   ├── settings.json
│   └── config.json
└── test/
    ├── unit/
    ├── contract/           # pipe hook JSON into the built CLI, assert exit/stdout/stderr
    └── fixtures/           # helpers that create temp git repos
```

## 5. Core contracts

### 5.1 Check result

```ts
export type Finding = {
  checkId: string;      // "eslint", "knip", ...
  file?: string;        // repo relative POSIX path
  line?: number;
  rule: string;         // "complexity", "unused-export", ...
  message: string;
  key: string;          // stable identity for baselines, no line numbers
};

export type CheckResult =
  | { status: "pass" }
  | { status: "fail"; findings: Finding[] }
  | { status: "error"; reason: string }    // missing, crashed, timed out, unparsable output
  | { status: "skipped"; reason: string }; // not applicable (no test runner, no files)
```

**Key rule:** an adapter decides `fail` vs `error` by parsing the tool's output, not from its exit code alone. Example: tsc output with `error TS1234` lines is `fail`. A nonzero exit with no diagnostics is `error`.

### 5.2 Hook I/O and exit codes

| Situation | Exit | Output |
|---|---|---|
| Everything passes | 0 | nothing |
| Pass, with warnings (tool error under `warn`, retry cap hit, protected file changed) | 0 | stdout: `{"systemMessage": "..."}` |
| Real violations | 2 | stderr: formatted findings |
| Tool error under `block` policy | 2 | stderr: reason and how to fix the tool |
| Hook itself throws | 0 | stdout `systemMessage` with the error. Never block on harness bugs |

- Never mix exit 2 with stdout JSON. If you have violations and warnings together, put the warnings in the stderr text.
- Wrap each hook entry point in a top level try/catch that implements the last row.
- Bad or empty stdin counts as a harness error: exit 0 with a `systemMessage`.
- Fields to read from hook input: `session_id`, `cwd`, `hook_event_name`, `tool_name`, `tool_input.file_path`, `tool_input.notebook_path`, `tool_input.command`.
- Each hook requires only the fields it uses. The guard needs `tool_name` and `tool_input`. Missing required fields count as bad stdin.
- Project root is `$CLAUDE_PROJECT_DIR`, falling back to `cwd`, then `process.cwd()`.
- Invalid config: report the error in the hook output, continue with built in defaults, and include the config error in the systemMessage (or in stderr if the hook exits 2). Never disable checks because of a config error.

### 5.3 Feedback format (stderr)

```
Quality gate failed (attempt 2/3). Fix the root cause.
Do not add suppression comments, skip tests, or edit harness/lint/test configs.
If fixing this needs a decision from the user, such as code they wrote on purpose, ask them and end your turn without changes.

src/api/user.ts
  42  complexity           Function 'handle' has complexity 27 (max 21)
  88  no-explicit-any      Unexpected any
src/util/fmt.ts
  -   coverage             61.2% lines covered (min 85)

…and 7 more findings (run `npx evuality check` to see all)
```

- The third header line gives Claude a way out: when the fix needs the user's decision, it asks and ends its turn. Stop then yields on the unchanged repo (§9.3) instead of blocking again.
- Group by file, sort by line.
- Cap at `maxFeedbackLines` (default 40) to save context.

## 6. Config

Path: `.claude/evuality/config.json`. Validate with zod. Unknown keys are an error. A missing file means use defaults.

```json
{
  "baseBranch": "main",
  "toolErrorPolicy": "warn",
  "maxStopRetries": 3,
  "maxFeedbackLines": 40,
  "thresholds": {
    "maxLinesPerFile": 499,
    "maxCyclomatic": 21,
    "maxCognitive": 21,
    "minCoverage": 85,
    "duplicateMinTokens": 50
  },
  "sourceExtensions": [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"],
  "ignore": ["dist/**", "build/**", "coverage/**", "node_modules/**", "**/*.d.ts", "**/generated/**"],
  "testGlobs": ["**/*.test.*", "**/*.spec.*", "**/__tests__/**"],
  "coverageExclude": [],
  "protectedPaths": [
    ".claude/settings.json",
    ".claude/settings.local.json",
    ".claude/evuality/**",
    "**/eslint.config.*", "**/.eslintrc*",
    "**/tsconfig*.json",
    "**/vitest.config.*", "**/vite.config.*", "**/jest.config.*",
    "**/knip.json", "**/knip.config.*", "**/.jscpd.json",
    "**/package.json",
    "node_modules/**"
  ],
  "suppressionAllowlist": [],
  "commands": {
    "typecheck": null,
    "lint": null,
    "test": null
  },
  "timeoutsSec": { "eslint": 30, "typecheck": 120, "lint": 120, "knip": 120, "jscpd": 60, "tests": 300 },
  "checks": {
    "typecheck": true, "projectLint": true, "knip": true, "jscpd": true, "coverage": true
  }
}
```

- Config globs are protected at any depth (`**/`), so nested workspace configs are covered. `.claude/**` entries are root only.
- `node_modules/**` is protected: the installed harness and the tools it runs live there, and editing them switches the gate off.
- `coverageExclude`: globs left out of coverage only (generated code, for example). Every other check still applies to them.
- `package.json` is protected because Claude can loosen scripts or remove the harness there. When it legitimately needs a new dependency, it asks you.
- `commands.*`: `null` means auto detect. A string array such as `["npm", "run", "typecheck"]` overrides it.
- Use `picomatch` for globs.

## 7. Changed files (`git.ts`)

"Changed" means everything that differs from the merge base with the base branch, committed or not. Committing doesn't get code past the gate.

1. Base:
   - `git merge-base HEAD origin/<baseBranch>`
   - Fall back to `<baseBranch>`, then `master`, then `HEAD`
   - Return which one was used, for `doctor`
   - Then take the older of that base and the session's recorded start commit (`sessionHead`, §9.4): their merge-base. Commits made during the session, even directly on the base branch, stay in the diff. A recorded commit that no longer exists is ignored.
2. Tracked changes: `git diff --name-only -z --diff-filter=ACMR <base>`, which compares the working tree to base
3. Untracked: `git ls-files --others --exclude-standard -z`
4. Merge and deduplicate. Split on NUL, never on whitespace.
5. Keep paths that exist on disk, have a source extension and don't match `ignore`.
6. Split the result into `sourceFiles` and `testFiles` using `testGlobs`.
7. Not a git repo: return `null`. Every hook then exits 0 silently.
8. All git calls run with `--relative` from the project root, so a root inside a larger repo sees only its own files. A repo with no commits diffs against git's empty tree.

**Added lines** (for the suppression scan):
- Tracked files: parse one `git diff -U0 -M <base>` (no pathspec, so renames are detected and a moved file's old lines don't count as added)
- Untracked files: every line counts as added

## 8. State (`state.ts`)

- Directory: `$(git rev-parse --git-dir)/evuality/`
- Per session file: `stop-<session_id>.json`, containing `{ "failures": number, "lastPassFingerprint": string | null, "lastWarnFingerprint": string | null, "lastWarning": string | null, "lastFailFingerprint": string | null, "lastFailFindings": string[] | null, "sessionHead": string | null }`
- `integrity`: `{ "<absolute path>": "<sha256>" } | null`, recorded by SessionStart (§9.4).
- `lastFailFingerprint`: the fingerprint of the last Stop that blocked (or hit the retry cap), or of the tree it last yielded on. Any passing Stop clears it, including the shortcuts (clean tree, remembered pass or warning).
- `lastFailFindings`: the sorted identities (check, rule, file, message; no line numbers) of the last block's findings. jscpd findings use their stable key instead, since the message names the other copy's line. Any passing Stop clears it, like `lastFailFingerprint`.
- Guard markers, empty files beside the session file so the guard never rewrites the JSON Stop owns: `stop-<session_id>.guard` (the guard has run in this session; rewritten on every allowed call) and `stop-<session_id>.writes` (the guard allowed a call that may change a file since the last Stop). Stop takes `.writes` when it starts by renaming it aside (one atomic step), so a marker the guard writes while the checks run is a new file and stays for the next Stop. Stop deletes the taken file once it decides, or puts the marker back if it throws first. The checks can still read files Claude is changing mid-run; only the write signal is protected. `cleanOldState` removes old markers with the session files.
- Writes merge into the stored state, so Stop never drops `sessionHead` or `integrity`. Unsafe session ids are hashed before use as a file name.
- **Fingerprint:** SHA256 over:
  - Base SHA
  - `git diff <base>` output
  - Path and contents of each untracked changed file
  - The resolved config JSON
  - Which typecheck and lint commands would run, so installing a missing tool invalidates a remembered warning
- Write atomically: write a temp file in the same directory, then rename.
- Delete state files older than 7 days on each Stop run.

## 9. Hooks

### 9.1 `guard` (PreToolUse)

Matchers: `Edit|Write|NotebookEdit` and `Bash`.

**Edit, Write, NotebookEdit:**
- Normalize `tool_input.file_path` (falling back to `tool_input.notebook_path`) relative to the project root.
- Check every name the path goes by: as written (relative to the root, and to the root's real path), and with symlinks resolved. A `file:` install makes `node_modules/evuality` a symlink to a folder outside the project, so only the as-written name shows it's protected; a symlink *to* a protected file only shows up resolved.
- If any of them matches `protectedPaths`, exit 2 with: `Blocked: <path> is protected by the quality harness. If this change is needed, stop and ask the user.`

**Bash (best effort, documented as such):**
- Always block `--no-verify`, `git push --force` or `-f`, and `git push --force-with-lease`.
- Always block dependency changes, since they edit `package.json`: `npm i|install|uninstall|remove <pkg>` (and npm's aliases such as `add`, `rm`, `un`), `npm pkg set|delete`, `pnpm add|remove`, `yarn add|remove`. Bare `npm install`, `npm ci` and global installs (`-g`) pass.
- If the command mentions a protected path, split it on `&&`, `||`, `;` and `|`.
  - Allow it only if every segment that mentions the path starts with a read only command: `cat`, `head`, `tail`, `less`, `grep`, `rg`, `wc`, `ls`, `jq`, `git diff`, `git log`, `git show`, `git status`.
  - `git add` is also allowed: staging doesn't change the file. `git restore` and `git checkout -- <path>` stay blocked.
  - Otherwise block with the same message.
- These refinements of the two rules above are part of the guard:
  1. `git commit -n` counts as `--no-verify`, and `git push <remote> +<ref>` counts as a force push.
  2. Strings run by `sh|bash|zsh|dash -c` or `eval` are parsed and checked as commands too.
  3. If the command contains `$(…)`, backticks or `<(…)`, any mention of a protected path blocks, because the guard can't see what the substitution does.
  4. A `--output…` argument makes a segment a write, even for a read only command (`git diff --output=tsconfig.json`).
  5. A directory that contains a protected path counts as protected (`rm -rf .claude`).
  6. Output redirects are judged by their target: `cat tsconfig.json > /tmp/out` is allowed, `… > tsconfig.json` is blocked.
  7. `evuality baseline` (via `npx`, `node_modules/.bin` or `node …/evuality/dist/cli.js`) is always blocked: only the user re-baselines.
  8. Running a file isn't writing it: the command word itself (`./node_modules/.bin/vitest run`) and the script given to `node`/`sh`/`bash`/`zsh`/`dash` don't count as mentions. Their arguments still do (`node_modules/.bin/tsc --outFile tsconfig.json` is blocked).
  9. Paths in commands are checked as written and resolved, like the file tools above.
  10. The value of a tool's read-only config flag is a read, not a write: `tsc -p`/`--project`, and `-c`/`--config` for `eslint`, `vitest`, `jest`, `knip` and `jscpd`, in both `-p x` and `--project=x` forms. The tool may be invoked directly, via `npx`/`pnpm exec`/`yarn`, from `node_modules/.bin`, or as a script given to `node`. Other arguments and redirect targets still count (`tsc --outFile tsconfig.json` is blocked).
- No other checks. Section 9.3 has the backstop.
- **Records tool use for the Stop yield rule (§9.3).** When the guard allows a call, it writes the session's `.guard` marker and, if the call may change a file, its `.writes` marker (§8). Edit, Write and NotebookEdit always count. A Bash command counts unless every segment only reads (the read-only list, `pwd`, `echo`, `printf`, `cd`, `which`, `stat`, and `git diff/log/show/status/ls-files/rev-parse/blame/grep`) with no output redirect and nothing opaque. A blocked call doesn't count. The guard finds the state directory by walking up to `.git` (following a `gitdir:` file), so it still spawns nothing. Recording is best effort and never changes the guard's decision.

**Budget:** aim for under 100ms, no external processes. Tests assert that no process is spawned and that the fastest of 5 whole-process runs stays under a 250ms ceiling.

### 9.2 `post-edit` (PostToolUse)

Matcher: `Edit|Write`.

1. Get `tool_input.file_path`. Exit 0 silently if:
   - It's missing or doesn't exist
   - It has no source extension
   - It matches `ignore`
2. Run harness ESLint (section 10) on that one file.
3. Results:
   - Findings: exit 2 with formatted findings for that file only
   - ESLint throws: apply `toolErrorPolicy`
4. **Budget:** aim for under 1.5s and log a warning past 3s. Measure with `doctor --bench`.

### 9.3 `stop` (Stop)

Don't exit early on `stop_hook_active`. The retry counter handles loops. Claude Code also has its own block cap (8 by default) as a final backstop.

1. Load config, resolve changed files.
   - No git repo, or no changed source, test or protected files: exit 0. (A protected file alone still runs group A, so its warning appears.)
2. Compute the fingerprint.
   - Equal to `lastPassFingerprint`: exit 0 without running anything.
   - Equal to `lastWarnFingerprint`: exit 0 with the saved `lastWarning` as the `systemMessage`, without running anything.
3. **Group A** (cheap, run all, collect results):
   - `protectedDiff`: any protected path in the changed set is a **warning**, not a failure. You may have changed it yourself.
   - `suppressions` on added lines (section 11)
   - Harness ESLint on all changed source and test files. This catches files written through Bash.
   - `typecheck`
   - `projectLint` (only if a `lint` script exists or a command is configured)
4. **Group B** (expensive, each with its own timeout):
   - `knip`
   - `jscpd`
   - Tests and coverage
5. Group A and group B **always both run**, concurrently, and all their findings are reported together in one feedback message (still capped at `maxFeedbackLines`). A group A failure doesn't skip group B: otherwise a type error would hide missing coverage until the next attempt, and Claude would need an extra round trip per group.
6. **Outcome:**
   - All pass: reset `failures` to 0 and exit 0. With no warnings, save the fingerprint as `lastPassFingerprint`. With warnings (protected files, config error, tool errors under `warn`), save it as `lastWarnFingerprint` with the text as `lastWarning`, and add the `systemMessage`.
   - Failures:
     - **Yield** when Claude didn't act on the last block. Either the fingerprint equals `lastFailFingerprint` (nothing changed at all), or the findings' identities equal `lastFailFindings`, the guard recorded no possible write since the last Stop, and the guard has run in this session (`.guard` marker). The second case means files changed outside Claude (the user's own edits) don't re-arm the block, while any fix attempt, in the failing file or elsewhere, does. A finding that only moved to a new line is the same finding. Without the marker (no guard installed, or not yet run in this session), only the fingerprint case applies, because nothing records Claude's attempts.
     - Yield means: reset `failures` to 0 and exit 0 with `{"systemMessage": "No changes since the last block. Review manually: <short summary>"}` (or "No fix attempted since the last block." in the second case). Claude either couldn't fix it or asked the user, and blocking the same state again would only loop. It keeps yielding until something changes: a yield never clears `lastFailFingerprint`, but it does set it to the tree it yielded on, so Claude later editing back to the blocked tree still counts as a change. Only a passing Stop clears it.
     - Without the guard, "something changes" means the fingerprint changes, and the fingerprint covers the whole working tree (§8). So an edit to *any* file blocks again at `attempt 1/3` (the yield reset the counter). This is what the live run showed as block, yield, block before the guard recorded attempts.
     - Otherwise increment `failures`, record the fingerprint as `lastFailFingerprint` and the identities as `lastFailFindings`.
     - If `failures > maxStopRetries`: reset to 0 and exit 0 with `{"systemMessage": "Quality gate still failing after N retries. Review manually: <short summary>"}`, where N is `maxStopRetries`.
     - Otherwise exit 2 with feedback headed `attempt n/max`.
   - Tool errors: apply `toolErrorPolicy`. Under `block` they count as failures (and toward the retry cap). Under `warn` they go in the `systemMessage` and the pass is saved as a warning (above). The fingerprint includes the resolved commands, so the same code is checked again once a missing tool is installed. `skipped` results only appear in `doctor` and `check` output.
7. Settings `timeout` for Stop: 900 seconds. Each check also has its own timeout. A timeout counts as `error`.
8. **Integrity:** if SessionStart recorded hashes (§9.4), Stop rehashes those files and, when any changed or disappeared, adds a warning naming each one. It's attached to every outcome, including the early exits and fingerprint skips: in the `systemMessage` on exit 0, after "Also:" in stderr on exit 2. It never blocks on its own.

### 9.4 `session-start` (SessionStart)

SessionStart fires on `startup`, `resume`, `clear` and `compact`.

- If the session has no `sessionHead` yet, record `git rev-parse HEAD` in its state file. Never overwrite it, so `resume` and `compact` keep the original start.
- If the session has no `integrity` record yet, record SHA-256 hashes of the harness's own `dist/**/*.js` and of the real files behind `node_modules/.bin/{tsc,vitest,jest,knip,jscpd}` (those that exist), as `{ "<absolute path>": "<sha256>" }`. Never overwrite it either, so a later `resume` or `compact` can't launder a change.
- No git repo, or no commits yet: record nothing (the empty-tree base already covers everything).
- Always exit 0 with no output. Errors follow §5.2 (exit 0 with a `systemMessage`).
- Why: on the base branch itself, `merge-base HEAD <base>` is `HEAD`, so a commit made during the session would leave the changed set. Stop diffs against the older of the two (§7).
- `/clear` starts a new session id, so it records the `HEAD` at that point; commits made before it count as already reviewed.

## 10. Harness ESLint (`eslintRules.ts`)

- Use the `ESLint` Node API from the harness's own dependencies with:
  - `overrideConfigFile: true` and the harness flat config only (ignore the project's config here)
  - `allowInlineConfig: false`, so `eslint-disable` comments have no effect
  - `cwd` set to the project root
- Parser: `typescript-eslint` without type information, to keep it fast.
- Rules (values from config):

```js
{
  "max-lines": ["error", { max: maxLinesPerFile, skipBlankLines: false, skipComments: false }],
  "complexity": ["error", { max: maxCyclomatic }],
  "sonarjs/cognitive-complexity": ["error", maxCognitive],
  "@typescript-eslint/no-explicit-any": "error",
  "@typescript-eslint/ban-ts-comment": ["error", { "ts-expect-error": "allow-with-description", minimumDescriptionLength: 10 }]
}
```

- Parse errors (`fatal: true`) count as `fail` findings, since Claude wrote broken code.
- Exceptions from the API count as `error`.
- `key` format: `eslint|<rule>|<file>|<function name or line>`

## 11. Suppression scan (`suppressions.ts`)

Scan added lines in changed source and test files for:

| Pattern | Rule |
|---|---|
| `eslint-disable` (any form) | `no-eslint-disable` |
| `@ts-ignore`, `@ts-nocheck` | `no-ts-suppress` |
| `istanbul ignore`, `c8 ignore`, `v8 ignore` | `no-coverage-ignore` |
| `.skip(`, `.only(`, `.todo(`, `xit(`, `xdescribe(`, `test.fails(` | `no-test-skip` |

- Entries in `suppressionAllowlist` (`{ "file": glob, "rule": string }`) are exempt.
- Match with regexes and keep false positives low: only match inside comments for the comment patterns.

## 12. Project checks

### 12.1 `typecheck`
1. Command order:
   - `commands.typecheck`
   - `typecheck` script in package.json
   - `<repo>/node_modules/.bin/tsc --noEmit -p tsconfig.json` (if `tsconfig.json` exists)
   - Otherwise `skipped`
2. Parse `file(line,col): error TSxxxx: msg` lines into findings (the tsc fallback adds `--pretty false`). Indented continuation lines join the previous message; `error TSxxxx: msg` without a location becomes a finding with no file.
3. Nonzero exit with no parsed errors counts as `error`.
4. Report **all** type errors, not just those in changed files. A change can break other files.

### 12.2 `projectLint`
1. Run `commands.lint` or the `lint` script.
2. Exit 0 is `pass`.
3. Nonzero exit: `fail`, with the last 30 lines of output as one finding.
4. Spawn failure or timeout: `error`.

### 12.3 `knip` (whole repo, against a baseline)
1. Run `<repo>/node_modules/.bin/knip --reporter json --no-progress`.
2. Normalize issues to `key = knip|<issueType>|<file>|<symbol>`. The symbol is the name, `Namespace.name` for enum and namespace members, `a|b` (sorted) for duplicate-export groups, and the path itself for unused files. No positions, so moving code within a file keeps the key.
3. `fail` on findings whose key isn't in the baseline.
4. Missing binary, timeout, truncated or unparsable JSON counts as `error`.
5. Checked against knip 6.49: the JSON is `{ "issues": [{ "file", "<issueType>": [{ "name", "namespace"?, "line", "col", "pos" }] }] }`, one entry per file, every issue type an array (`duplicates` items are arrays of `{ name }`). Exit 1 when there are issues, 2 on a config error (no JSON on stdout).

### 12.4 `jscpd` (whole repo, against a baseline)
1. Run with:
   - `--min-tokens <duplicateMinTokens>`
   - `--reporters json,silent --output <tmpdir>`
   - `--pattern **/*.{<sourceExtensions>}`
   - `--ignore <glob>` once per glob, from config `ignore` plus `testGlobs` plus `**/node_modules/**`
   - `.` (the repo root)
2. Parse `<tmpdir>/jscpd-report.json`. Missing or unparsable: `error`.
3. Keep duplicate pairs where at least one side is a changed source file, and report on the changed side.
4. `key = jscpd|<fileA>|<fileB>|<hash of fragment>`, with files sorted. The hash ignores whitespace, so moving the block keeps the key. Fail on keys not in the baseline.
5. Checked against jscpd 5.4.3, a rewrite with these differences from the original plan:
   - There is no `--silent` flag; `silent` is a reporter.
   - `--ignore` may repeat, but jscpd splits every value on commas, so brace globs (`**/*.{gen,auto}.ts`) never work there. The harness re-applies the ignore globs to the report with picomatch.
   - `.gitignore` is respected by default.
   - Duplicates exit 0.
   - Report: `{ "duplicates": [{ "format", "lines", "tokens", "fragment", "kind", "isNew", "firstFile": { "name", "start", "end", "startLoc", "endLoc" }, "secondFile": {…} }], "statistics": {…} }`. Paths are relative to the scan root.

### 12.5 Tests and coverage

**Detection:** Vitest if it's in dependencies or devDependencies, else Jest, else `skipped`. The binary comes from the target repo's `node_modules/.bin` only. `commands.test` replaces the command prefix (for Vitest it must include `run`); detection still decides which result flags are appended, so a `commands.test` without a detected runner is `skipped`.

**Vitest** (flags checked against Vitest 4.1.12, `vitest --help` and real runs):
1. Run `vitest run --coverage --coverage.reporter=json-summary --coverage.reportsDirectory=<tmp>/coverage --reporter=json --outputFile=<tmp>/results.json --passWithNoTests`
2. Add `--coverage.include=<glob>` for each changed source file, so untested files report 0%. Without it, Vitest 4 reports only files that tests loaded.
3. Differences from the original plan:
   - `--coverage.reportsDirectory` added so the repo's own `./coverage` is never touched.
   - `--passWithNoTests` added. Vitest 4.1 writes results without it, but older versions exit first.
   - Vitest writes **no** coverage report when any test fails (`coverage.reportOnFailure` defaults to false), so coverage is only evaluated once tests pass.

**Jest** (flags checked against Jest 30.5.2):
1. Run `jest --ci --json --outputFile=<tmp>/results.json --coverage --coverageReporters=json-summary --coverageDirectory=<tmp>/coverage --passWithNoTests`
2. Add `--collectCoverageFrom=<glob>` for each changed source file. It replaces the config's list for this run.
3. Differences: `--coverageDirectory` added (repo's `./coverage` untouched). `--passWithNoTests` is required: without it a repo with no test files writes no results, and an untested new file would pass unnoticed.

**Passing files safely:** each glob is its own argv entry (no shell). Paths are glob-escaped (`src/(auth)/[id].ts` matches only itself). Past 64 KB of include arguments (far below macOS `ARG_MAX` of 1 MB and Linux's 128 KB per argument), the globs collapse to one `dir/*` per directory, then one `top/**` per top-level directory, then `**`. Over-including is harmless: only changed files are evaluated.

**Evaluation:**
- Results file missing or unparsable: `error` (for example a broken test config). The runner's output is not parsed, so the 10 MB output cap does not apply here; only start failures and timeouts (`timeoutsSec.tests`) are errors.
- Failing tests: `fail`, listing up to 10 failing test names with their first error line. A test file that fails to load (no assertions ran) is a `test-suite-failed` finding. Coverage is not evaluated until tests pass.
- Coverage summary missing after passing tests (for example no coverage provider installed): `error`.
- Each changed source file (excluding tests) with line coverage below `minCoverage`, or missing from the summary: `fail`. Summary keys are absolute real paths, mapped back to repo paths. A file with no executable lines reports 100% in both runners.

## 13. Baseline (`baseline.ts`)

- File: `.claude/evuality/baseline.json`, protected. Keys are sorted:

```json
{ "version": 1, "createdAt": "...", "keys": { "knip": [], "jscpd": [], "tsc": [] } }
```

- `evuality baseline` runs typecheck, knip and jscpd (every pair, not just changed files) on the whole repo and writes all current keys. It also runs the project lint command, so a broken group A tool is noticed. You run this yourself once at install, and later only on purpose. The guard blocks Claude from running it (§9.1).
- It **refuses to write** when the config is invalid or any of these tools returns `error`, so a baseline is never saved from broken output. Type errors and lint failures are not errors: they are what gets recorded.
- Type errors: `key = tsc|<code>|<file>|<message hash>`. Only type errors beyond the baseline fail.
- Keys are compared as a multiset: if the baseline has a key twice and there are now three findings with it, one is new (the last by file and line).
- A missing baseline counts as empty, so every current finding is "new". `doctor` warns about this. An unreadable or invalid baseline also counts as empty, and Stop, `check` and `doctor` say so.
- The baseline file is part of Stop's fingerprint, so re-baselining (or deleting a gitignored baseline) reruns the checks.
- `doctor` shows whether it exists, `createdAt`, and the key count per kind.

## 14. CLI commands

| Command | Purpose |
|---|---|
| `evuality hook guard\|post-edit\|stop\|session-start` | Hook entry points, read stdin |
| `evuality check [--all] [--files a b]` | Run Stop checks manually and print everything. Exit 1 on failures. For you and later CI |

`check` runs the same group A and group B logic as Stop, without hook I/O, state, the fingerprint or the retry counter. It prints one status line per check (including `skipped`), every finding with no `maxFeedbackLines` cap, and the warnings. `--all` checks every tracked and untracked source file; `--files` checks only the named ones. In both, every line counts as added for the suppression scan.
| `evuality baseline` | Write the baseline |
| `evuality doctor [--bench]` | Show base branch, resolved tools and versions, config validity, baseline presence. `--bench` times post-edit and each Stop check |
| `evuality install` | Create `.claude/evuality/config.json` from the template if missing. Merge the hook entries into `.claude/settings.json` |

`install` rules:
- Parse existing JSON and merge without dropping keys.
- Skip a hook entry if an identical command is already there.
- Print a diff and require `--yes` to write.
- Never touch other files.

## 15. Hook registration (`templates/settings.json`)

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Edit|Write|NotebookEdit|Bash",
        "hooks": [{ "type": "command", "command": "node \"$CLAUDE_PROJECT_DIR\"/node_modules/evuality/dist/cli.js hook guard", "timeout": 10 }]
      }
    ],
    "PostToolUse": [
      {
        "matcher": "Edit|Write",
        "hooks": [{ "type": "command", "command": "node \"$CLAUDE_PROJECT_DIR\"/node_modules/evuality/dist/cli.js hook post-edit", "timeout": 60 }]
      }
    ],
    "Stop": [
      {
        "hooks": [{ "type": "command", "command": "node \"$CLAUDE_PROJECT_DIR\"/node_modules/evuality/dist/cli.js hook stop", "timeout": 900 }]
      }
    ],
    "SessionStart": [
      {
        "hooks": [{ "type": "command", "command": "node \"$CLAUDE_PROJECT_DIR\"/node_modules/evuality/dist/cli.js hook session-start", "timeout": 10 }]
      }
    ]
  }
}
```

If `node_modules` is missing, the command fails with a non blocking error, which Claude Code shows as a hook error notice. That's acceptable.

## 16. Phases and acceptance criteria

### Phase 0: Scaffold
**Build:**
- Package, strict tsconfig, Vitest for the harness's own tests
- `exec.ts` (timeout, kills the process group, captures stdout and stderr, returns `{code, stdout, stderr, timedOut, spawnError}`)
- `config.ts`, `report.ts`, `hookIO.ts`, CLI routing
- `doctor` without `--bench`
- `npm run check` (tsc, tests)

**Accept:**
- Config: defaults apply, unknown keys are rejected, bad JSON gives a clear error.
- exec: a missing binary returns `spawnError`, a sleep past the timeout returns `timedOut` and the process is gone.
- report: output caps at `maxFeedbackLines`.
- hookIO: bad stdin gives exit 0 and a `systemMessage`.

### Phase 1: Guard
**Build:** `guard.ts`, as in section 9.1.

**Accept (contract tests):**
- Writes to `.claude/settings.json`, `tsconfig.json` and `.claude/evuality/config.json`: exit 2.
- A write to `src/a.ts`: exit 0.
- Bash:
  - `cat tsconfig.json`: exit 0
  - `sed -i s/x/y/ tsconfig.json`: exit 2
  - `echo {} > tsconfig.json`: exit 2
  - `git commit --no-verify -m x`: exit 2
  - `npm test`: exit 0
- Nested configs such as `packages/a/tsconfig.json`: exit 2. `.claude/` files outside the root: exit 0.
- `git add` on a protected path: exit 0. `git restore <path>` and `git checkout -- <path>`: exit 2.
- Dependency changes (`npm i <pkg>`, `npm uninstall <pkg>`, `npm pkg set`, `pnpm add|remove`, `yarn add|remove`): exit 2. Bare `npm install` and `npm ci`: exit 0.
- No external process is spawned (asserted with a `child_process` spy), and the whole hook process finishes under 250ms.
- With invalid config, a write to `tsconfig.json` still exits 2, and the output mentions the config error.
- NotebookEdit on a protected path (`notebook_path`): exit 2.
- Guard input with no `session_id` still blocks a protected write.

### Phase 2: Post-edit
**Build:** `eslint/harnessConfig.ts`, `eslintRules.ts`, `postEdit.ts`, and the post-edit timing in `doctor --bench` (the Stop check timings come in Phase 6).

**Accept (fixtures):**
- Clean file: exit 0.
- 500 line file: exit 2 with `max-lines`.
- Complexity 22 function: exit 2. Complexity 21: exit 0.
- Cognitive 22: exit 2.
- `any`: exit 2. `unknown`: exit 0.
- `// eslint-disable-next-line` above an `any`: still exit 2.
- `README.md` and paths in `dist/`: exit 0 with no output.
- Syntax error: exit 2.
- With ESLint import mocked to throw:
  - `warn`: exit 0 with a `systemMessage`
  - `block`: exit 2

### Phase 3: Git, state and Stop (group A)
**Build:** `git.ts`, `state.ts`, `suppressions.ts`, `protectedDiff.ts`, `typecheck.ts`, `projectLint.ts`, `stop.ts` (group A only).
- `exec` caps each output stream at 10 MB and sets `truncated: true`. Adapters treat truncated output as `error`.
- `resolve.ts` detects a bad working directory, so it isn't reported as a missing binary.

**Accept (temp git repos with a `main` branch):**
- Changed file detection includes:
  - A committed change on a feature branch
  - An unstaged edit
  - An untracked file in a new folder
  - A file with spaces in its name
  - A renamed file
- Deleted files are excluded.
- No git repo: exit 0. No changes: exit 0 without spawning anything (assert with a spy).
- A type error gives exit 2, three times. The fourth run gives exit 0 with a `systemMessage`. After a fix, the counter resets.
- Same fingerprint after a pass: no checks run.
- An added `@ts-ignore`: exit 2. The same line in the baseline commit is not flagged.
- `.skip(` in a test: exit 2.
- A changed protected file: exit 0 with a warning.
- A missing `tsc` under `warn`: exit 0 with a `systemMessage` naming `typecheck`.
- With invalid config and valid Stop input that includes `cwd` and `hook_event_name`, a type error still exits 2, and the feedback mentions the config error.

**Phase 3 follow-ups** (`session-start`, `lastWarnFingerprint`):
- On `main` with no remote, a type error committed during the session still fails Stop.
- A commit made before a `compact` SessionStart is still checked. `resume` and `compact` never overwrite the recorded `HEAD`.
- An unchanged repo with a missing `tsc` under `warn` spawns only `git` on the second Stop and repeats the warning. Installing `tsc` reruns the checks.
- The retry cap message says "still failing after N retries" with N = `maxStopRetries`.
- A second failing Stop with no change exits 0 with "No changes since the last block. Review manually: …" and resets the retry counter. A failing Stop after a change still exits 2. A passing Stop clears the stored fingerprint.
- With the guard running: after a block, an outside edit with the same findings yields ("No fix attempted…"). A guarded Edit/Write, or a Bash command that may write, before the next Stop counts a retry, even in another file. Read-only Bash doesn't. A new finding blocks. A finding that only moved line yields. Writes in another session and blocked calls don't count, and the guard running in another session doesn't enable the rule for this one. A passing Stop clears the stored findings, including a clean-tree or remembered pass. After a yield on an outside edit (A → B), Claude editing back to A blocks. Moving the other copy of a jscpd duplicate keeps its identity. A guarded edit recorded while Stop runs its checks is seen by the next Stop, and so is one taken by a Stop that then throws. The guard stays under the 250ms ceiling for an allowed edit that writes its markers.
- Three Stops in a row on an unchanged failing repo give block, yield, yield. An unrelated file changed between Stops (the live-run cause) blocks again at `attempt 1/3`; rewriting a file with identical content still yields.
- With a type error in one file and a new untested file, a single Stop reports both the type error and the 0% coverage.

**Phase 5 follow-up** (protect `node_modules`):
- In a repo where `node_modules/evuality` is a symlink to a folder outside the project, an Edit to `node_modules/evuality/dist/cli.js` exits 2 (relative, absolute and real-path forms). Running `./node_modules/.bin/vitest run` or `node node_modules/evuality/dist/cli.js hook stop` exits 0.
- Overwriting the file behind `.bin/knip` after session start gives a warning naming it. A file that disappears is named too, and a later SessionStart doesn't re-record. Tampering with the harness's own `dist` is reported alongside a blocking failure.
- Every test that writes a fake binary writes a temp copy (its own temp dir, linked from `.bin`), and every fixture write refuses a target whose real path is inside the harness checkout.

### Phase 4: Tests and coverage
**Build:** `coverage/vitest.ts`, `coverage/jest.ts`, wiring into Stop group B, and the `check` command (§14).

**Accept (one fixture per runner):**
- A failing test: exit 2 naming the test.
- A changed file at 50% coverage: exit 2. At 90%: pass.
- A new source file with no tests: exit 2 (0%).
- A broken test config: `error` path, not `fail`.
- A runner timeout: `error`.

### Phase 5: knip, jscpd and baseline
**Build:** `knip.ts`, `jscpd.ts`, `baseline.ts`, the `baseline` command.
- Typecheck findings join the baseline with key `tsc|<code>|<file>|<message hash>`, and only new type errors fail.

**Accept:**
- An unused export that existed before baselining: pass.
- A new unused export: exit 2.
- A new duplicate block in a changed file: exit 2.
- An old duplicate between unchanged files: pass, with or without a baseline.
- Unparsable tool output: `error`.
- A type error that existed before baselining: pass. A new type error: exit 2.
- Baseline keys stay the same when code moves within a file, for knip, jscpd and tsc.
- `baseline` refuses (exit 1, nothing written) when a tool errors or the config is invalid.
- `doctor` shows whether a baseline exists, when it was made, and its key counts.
- A file matching `coverageExclude` at 0% coverage passes, and the same file still fails lint rules.

### Phase 6: Install, bench and trial
**Build:** the `install` command, `doctor --bench`, README (setup, config, limitations).
- `install` runs group A once and warns about existing failures, so the first Stop doesn't surprise anyone.
- `install` warns if `coverage/` isn't in `.gitignore` (a test runner's own coverage output would otherwise show up as changed files).
- The README suggests a CLAUDE.md line asking Claude to make file changes with Edit or Write, not Bash, so post-edit and the guard see them.

**Accept:**
- `install` on a repo with existing hooks keeps them and adds ours once. A second run changes nothing.
- `--bench` prints timings.
- Then install it on one real TS repo, use it for a week and log every false positive and every miss.

## 17. Known limitations (put these in the README)

- The Bash guard is best effort. A determined agent can still change protected files through scripts. The Stop warning on protected diffs is the backstop, and you should review those diffs.
- The baseline only freezes knip, jscpd and type-error findings. Complexity and LOC apply to every changed file, including old code you touch.
- Coverage only measures lines executed, not test quality. Mutation testing comes later.
- Coverage is in-process: code that tests only reach by spawning a subprocess (a CLI entry point, for example) reports 0%.
- Hooks enforce rules, not good design. Plan review and reading diffs still matter.

## 18. Later (do not build in v1)

1. `evuality mutate`: Stryker on changed files, run manually
2. CI workflow template running `evuality check`
3. Halstead and CRAP, if the trial shows a need
4. Python adapters (`ruff`, `mypy`, `complexipy`, `vulture`, `pytest-cov`)
5. Global install mode
