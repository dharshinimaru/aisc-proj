#!/usr/bin/env bash
# Stop: don't let the agent call it done while typecheck or tests fail.
# Blocks once (exit 2 → agent keeps working); if it stops again, allow it (stop_hook_active) to avoid loops.
input="$(cat)"
active="$(printf '%s' "$input" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(String(JSON.parse(s).stop_hook_active===true))}catch{process.stdout.write("false")}})')"
[ "$active" = "true" ] && exit 0
cd "${CLAUDE_PROJECT_DIR:-.}" || exit 0
[ -d node_modules ] || exit 0

if ! out="$(npm run typecheck --silent 2>&1 && npm test --silent 2>&1)"; then
  echo "Typecheck or tests are failing. Fix them before stopping:" >&2
  printf '%s\n' "$out" | tail -40 >&2
  exit 2
fi
exit 0
