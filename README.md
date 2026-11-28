# Evuality

## Limitations

### The Bash guard is best effort

The PreToolUse guard parses Bash commands itself, without running them. A determined agent can still change protected files. The Stop hook's warning on protected diffs is the backstop, so review those diffs.

Known misses (allowed, but they can write protected files):

- **Shell globs:** `rm tsconfig*` names no protected path until the shell expands it.
- **Changing directory first:** `cd .claude && rm settings.json`. Paths are resolved from the project root, not from the directory after `cd`.
- **Interpreters and indirection:** `node -e "fs.writeFileSync('tsconfig.json', …)"`, `python -c …`, `perl -i …` inside a string, `find … -exec`, `xargs`.
- **Read only commands with write flags:** `less -o <file>`, `rg --pre <cmd>`.
- **Other package managers or forms:** `bun add`, `npm --prefix x install <pkg>` and `pnpm --filter x add <pkg>`. Only the forms listed in PLAN §9.1 are detected.
- **Running a script that writes:** executing a file isn't a mention (`node node_modules/x/cli.js`), so a script that edits protected files from inside isn't seen. SessionStart's integrity hashes and Stop's protected-diff warning are the backstop.
- **Other git escapes:** `git -c core.hooksPath=/dev/null commit` skips hooks without `--no-verify`.

Known false positives (blocked, though harmless):

- Any command that contains `$(…)`, backticks or `<(…)` and also mentions a protected path, e.g. `echo "$(date)" && cat tsconfig.json`.
- A flag value read as a package name: `npm install --registry https://… ` looks like `npm install <pkg>`.
- Any unlisted command that only reads a protected path, e.g. `diff tsconfig.json other.json`, `cp tsconfig.json /tmp/` or `tsc -p tsconfig.json`.
- `rm -rf node_modules` (for example before a reinstall): `node_modules/**` is protected. Bare `npm install` and `npm ci` still pass.
