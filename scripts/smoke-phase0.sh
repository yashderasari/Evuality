#!/usr/bin/env bash
set -u
CLI="node $(pwd)/dist/cli.js"
T=$(mktemp -d); cd "$T"; git init -q
cfg=.claude/evuality/config.json; mkdir -p .claude/evuality

echo "== 1. no config"; $CLI doctor; echo "exit $?"

echo '{ bad json' > $cfg
echo "== 2. bad JSON"; $CLI doctor; echo "exit $?"

echo '{"typo":1}' > $cfg
echo "== 3. unknown top level key"; $CLI doctor; echo "exit $?"

echo '{"thresholds":{"maxCyclomatic":21,"maxCyclo":5}}' > $cfg
echo "== 4. unknown nested key"; $CLI doctor; echo "exit $?"

echo '{"thresholds":{"maxCyclomatic":15}}' > $cfg
echo "== 5. partial config"; $CLI doctor; echo "exit $?"

echo "== 6. hook stdin cases"
rm $cfg
for input in '' 'garbage' '{}' "{\"session_id\":\"s\",\"cwd\":\"$T\",\"hook_event_name\":\"Stop\"}"; do
  out=$(printf '%s' "$input" | CLAUDE_PROJECT_DIR="$T" $CLI hook stop 2>"$T/err"); code=$?
  echo "input=[$input] exit=$code"
  [ -n "$out" ] && { echo "$out" | jq -e . >/dev/null && echo "  stdout is valid JSON: $out" || echo "  BAD stdout: $out"; }
  [ -s "$T/err" ] && echo "  stderr: $(cat "$T/err")"
done

echo "== 7. bad config + hook"
echo '{ bad' > $cfg
out=$(echo '{"session_id":"s"}' | CLAUDE_PROJECT_DIR="$T" $CLI hook stop); echo "exit=$? stdout=$out"
