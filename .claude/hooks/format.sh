#!/usr/bin/env bash
# PostToolUse (Write|Edit): format the edited file with prettier if it's installed. Never fails.
input="$(cat)"
file="$(printf '%s' "$input" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);process.stdout.write(j.tool_input?.file_path??"")}catch{}})')"
case "$file" in
  *.ts|*.tsx|*.js|*.json|*.md) npx --no-install prettier --write "$file" >/dev/null 2>&1 || true ;;
esac
exit 0
